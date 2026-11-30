/**
 * A session turn's own time (`at` on `send()` and `stream()`) on agent({ runtime: 'gmi' }), over a durable store and
 * across a restart: one agent files what a user said at a past time and closes, and a second agent built on the same
 * store answers a question asked at a later past time. The real provider manager, completion gateway, GMI, prompt
 * engine, memory bridge, cognitive memory manager and Brain run; only the provider classes are stubbed
 * (helpers/stubProviders.ts), and the OpenAI stub embeds with a deterministic word hash. The second agent has no
 * history of the first, so what its block holds reached the prompt through recall from the store.
 *
 * Each case runs on a SQLite file and, where `AGENTOS_TEST_POSTGRES_URL` is set (CI's `Test & Lint` job), on
 * Postgres, each agent over an adapter of its own, and each through `send()` and again through `stream()`. The wall
 * clock is faked: it stands at 10 November 2026, far from the times the turns name, and moves on a millisecond with
 * each trace id minted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({ OpenAIProvider: (await import('./helpers/stubProviders')).stubProviderClass('openai') }));
vi.mock('../../core/llm/providers/implementations/AnthropicProvider', async () => ({ AnthropicProvider: (await import('./helpers/stubProviders')).stubProviderClass('anthropic') }));
// Trace ids from a counter each run starts again; under the faked clock each id minted also moves the clock on one
// millisecond, so every memory has a filing time of its own, as the memories of real turns have.
const ids = vi.hoisted(() => ({ next: 0 }));
vi.mock('../../cognition/memory/core/util/crossPlatformCrypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cognition/memory/core/util/crossPlatformCrypto')>();
  return {
    ...actual,
    uuid: () => {
      if (vi.isFakeTimers()) vi.setSystemTime(Date.now() + 1);
      return `trace-${String(++ids.next).padStart(4, '0')}`;
    },
  };
});
import { createPostgresAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { agent, type AgentOptions, type AgentSession, type SessionSendOptions } from '../agent';
import type { MemoryConfig } from '../types';
import type { MemoryRecallCapture } from '../../cognition/memory/retrieval/recall/capture';
import type { MemoryTrace } from '../../cognition/memory/core/types';
import { LEARNING_TABLES } from '../../cognition/learning/store/schema';
import { Brain } from '../../cognition/memory/retrieval/store/Brain';
import { MemoryStore } from '../../cognition/memory/retrieval/store/MemoryStore';
import { resetRecallLogOnce } from '../../cognition/memory/retrieval/recall/log';
import { CONVERSATION_SCOPE_TABLES, PORTABLE_TABLES } from '../../cognition/memory/retrieval/store/portable-tables';
import { resetLoggerFactory, setLogger } from '../../core/logging/loggerFactory';
import type { ChatMessage } from '../../core/llm/providers/IProvider';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry';
import { reply, script, type ProviderScript } from './helpers/stubProviders';

/** A send's options, with the turn's time. */
type SendOptions = SessionSendOptions & { at?: number };
/** A stream's options, with the turn's time. */
type StreamOptions = NonNullable<Parameters<AgentSession['stream']>[1]> & { at?: number };

const POSTGRES_URL = process.env.AGENTOS_TEST_POSTGRES_URL;
/** The key of every agent built here, and the brain id of a SQLite store. */
const AGENT_KEY = 'event-time-e2e';

let n = 0;
const key = () => `k-memory-event-time-e2e-${++n}`;

const DAY = 86_400_000;
/** The faked wall clock at the start of every run. */
const FILING_STARTS_AT = Date.UTC(2026, 10, 10, 12, 0, 0);
/** The times the turns name, each at 10:00 UTC. */
const MAY_20 = Date.UTC(2023, 4, 20, 10, 0, 0);
const MAY_25 = Date.UTC(2023, 4, 25, 10, 0, 0);
const MAY_30 = Date.UTC(2023, 4, 30, 10, 0, 0);

type DurableStore = NonNullable<MemoryConfig['store']>;
/** A live trace row of a store's brain, as the Brain wrote it. */
interface TraceRow {
  id: string;
  content: string;
  created_at: number | string;
  last_accessed: number | string | null;
  metadata: unknown;
}
/** One durable store of a case: `store()` is the `memory.store` of one agent built on it. */
interface OpenStore {
  store: () => Promise<DurableStore>;
  /** The learning namespace of the agents built on the store, where the engine is shared between stores. */
  namespace?: string;
  /** Every live trace row of the store's brain. */
  rows: () => Promise<TraceRow[]>;
  close: () => Promise<void>;
}
type Engine = { name: 'sqlite' | 'postgres'; open: () => Promise<OpenStore> };

const ROWS_SQL = 'SELECT id, content, created_at, last_accessed, metadata FROM memory_traces WHERE brain_id = ? AND deleted = 0';

const sqlite: Engine = {
  name: 'sqlite',
  open: async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'event-time-e2e-'));
    const file = path.join(dir, 'brain.sqlite');
    return {
      store: async () => ({ path: file }),
      rows: async () => {
        const brain = await Brain.openSqlite(file, { brainId: AGENT_KEY });
        try {
          return await brain.all<TraceRow>(ROWS_SQL, [AGENT_KEY]);
        } finally {
          await brain.close();
        }
      },
      close: async () => fs.rmSync(dir, { recursive: true, force: true }),
    };
  },
};

/** Postgres at `url`: each store is a brain id and a learning namespace of its own, wiped when the case ends. */
const postgres = (url: string): Engine => ({
  name: 'postgres',
  open: async () => {
    const run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    const brainId = `event-time-e2e-${run}`;
    const adapters: StorageAdapter[] = [];
    // BIGINT as numbers, as the store asks of a PostgreSQL adapter.
    const opened = async (): Promise<StorageAdapter> => {
      const adapter = createPostgresAdapter({ connectionString: url, typeParsers: { int8: 'number' } });
      await adapter.open();
      adapters.push(adapter);
      return adapter;
    };
    return {
      store: async () => ({ adapter: await opened(), brainId }),
      namespace: run,
      rows: async () => (await opened()).all<TraceRow>(ROWS_SQL, [brainId]),
      close: async () => {
        const cleaner = adapters[0];
        if (cleaner) {
          // A table the run never made is passed over. Any other failure is written out, so rows left behind in a
          // shared database are never silent; it does not fail the case, whose assertions have run.
          const wipe = async (table: string, column: 'brain_id' | 'namespace', value: string): Promise<void> => {
            try {
              await cleaner.run(`DELETE FROM ${table} WHERE ${column} = ?`, [value]);
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              if (!/does not exist|no such table/i.test(message)) process.stderr.write(`[event-time e2e cleanup] ${table}: ${message}\n`);
            }
          };
          // Children before parents.
          for (const table of [...CONVERSATION_SCOPE_TABLES, ...[...PORTABLE_TABLES].reverse()]) await wipe(table, 'brain_id', brainId);
          for (const table of LEARNING_TABLES) await wipe(table, 'namespace', run);
        }
        for (const adapter of adapters) await adapter.close().catch(() => undefined);
      },
    };
  },
});

const ENGINES: Engine[] = [sqlite, ...(POSTGRES_URL ? [postgres(POSTGRES_URL)] : [])];

/** The texts of a message: its one string, or the text of each of its text parts. */
function textPartsOf(message: ChatMessage): string[] {
  const content = message.content as unknown;
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? [(part as { text: string }).text] : []));
}

/** Starts every memory block (the assembler's preamble). */
const PREAMBLE_HEADING = '## How To Use Your Memories';

/** The memory block of the provider request `call`: the text from the preamble heading to the end of the text part that carries it. */
function memoryBlockOf(s: ProviderScript, call: number): string {
  const request = s.seen[call];
  expect(request, `model call ${call}`).toBeDefined();
  const holders = request.messages.flatMap(textPartsOf).filter((part) => part.includes(PREAMBLE_HEADING));
  expect(holders, 'text parts that carry the memory block').toHaveLength(1);
  return holders[0].slice(holders[0].indexOf(PREAMBLE_HEADING));
}

/** The lines of a memory block that hold `text`. */
const linesWith = (block: string, text: string): string[] => block.split('\n').filter((line) => line.includes(text));

/** A row's metadata, read as the store wrote it. */
const metadataOf = (row: TraceRow): Record<string, unknown> =>
  (typeof row.metadata === 'string' ? JSON.parse(row.metadata || '{}') : row.metadata ?? {}) as Record<string, unknown>;
/** The source time a row's provenance holds. */
const sourceTimestampOf = (row: TraceRow): unknown => (metadataOf(row).provenance as { sourceTimestamp?: unknown } | undefined)?.sourceTimestamp;
/** The live row whose text is `text`. */
function rowOf(rows: TraceRow[], text: string): TraceRow {
  const found = rows.filter((row) => row.content === text);
  expect(found, `the rows that hold ${JSON.stringify(text)}`).toHaveLength(1);
  return found[0];
}

const logged: Record<string, unknown>[] = [];
/** Every trace a memory store was handed to store, as it was handed over. */
let stored: MemoryTrace[] = [];

beforeEach(() => {
  globalLLMProviderHealth.reset();
  resetRecallLogOnce();
  logged.length = 0;
  setLogger(pino({ level: 'debug', base: undefined }, { write(line: string) { logged.push(JSON.parse(line)); } }));
  // The learning layer prints its manifest at an agent's first session.
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  stored = [];
  const store = MemoryStore.prototype.store;
  vi.spyOn(MemoryStore.prototype, 'store').mockImplementation(function (this: MemoryStore, trace: MemoryTrace) {
    // A copy: an access later changes the cached trace in place.
    stored.push({ ...trace, provenance: { ...trace.provenance } });
    return store.call(this, trace);
  });
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: false });
  vi.setSystemTime(FILING_STARTS_AT);
});
afterEach(() => {
  resetLoggerFactory();
  resetRecallLogOnce();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const STATEMENT = 'The bike shed code is XQ7Z, set in March.';
const QUESTION = 'What is the bike shed code?';
const SECOND_QUESTION = 'Which code opens the bike shed again?';
const REPLY = 'Noted.';
/** Notes of about 50 tokens each, enough that the default block over all of them is larger than a 3,000-token model's share. */
const HARBOR_NOTES = Array.from(
  { length: 12 },
  (_, i) =>
    `Harbor ferry note ${i}: the island ferry leaves pier ${i + 3} at ${6 + i}:15 and the ticket desk for that pier opens forty minutes before, beside the blue kiosk with the tide table.`,
);
const HARBOR_QUESTION = 'Which pier does the island harbor ferry leave from?';

type Via = 'send' | 'stream';
/** One turn a session sends: its text, and the time it names (none when unset). */
interface Turn {
  text: string;
  at?: number;
}

/** Sends one turn through `via`; returns the reply's text and the turn's recall record. */
async function turnOf(session: AgentSession, turn: Turn, via: Via): Promise<{ text: string; memoryRecall: MemoryRecallCapture | undefined }> {
  if (via === 'send') {
    const options: SendOptions = turn.at === undefined ? {} : { at: turn.at };
    const result = await session.send(turn.text, options);
    return { text: result.text, memoryRecall: result.memoryRecall };
  }
  const options: StreamOptions = turn.at === undefined ? {} : { at: turn.at };
  const result = session.stream(turn.text, options);
  for await (const _part of result.textStream) { /* drain */ }
  return { text: await result.text, memoryRecall: await result.memoryRecall };
}

/** An agent on `db` that plays the stubbed provider `apiKey`; `fallback` adds the Anthropic stub as its fallback. */
async function build(db: OpenStore, apiKey: string, fallback = false) {
  const memory: MemoryConfig = { embedding: { provider: 'openai' }, store: await db.store() };
  return agent({
    runtime: 'gmi',
    name: 'Keeper',
    provider: 'openai',
    model: 'stub-model',
    apiKey,
    fallbackProviders: fallback ? [{ provider: 'anthropic', model: 'claude-x' }] : [],
    cognition: { memory, mechanisms: false },
    learning: { agentKey: AGENT_KEY, mode: 'off', ...(db.namespace ? { namespace: db.namespace } : {}) },
  } as unknown as AgentOptions);
}

const overloaded = () => Object.assign(new Error('overloaded'), { httpStatus: 529 });

interface Run {
  /** The turns the first agent files in one session; the agent then closes. */
  filed: Turn[];
  /** The turns a second agent on the same store sends after the restart, in the same session id. */
  asked: Turn[];
  via: Via;
  /** Runs once the first agent has closed, before the second is built: a case moves the wall clock here. */
  between?: () => void;
  /** The first asked turn's primary hop fails before any output, and a fallback model of this context size serves it. */
  fallbackWindow?: number;
}

/**
 * Files `filed` through one agent's session, closes the agent, and sends `asked` in the same session id of a second
 * agent built on the same store. Returns both scripts, the store's rows after the filing and after the asking, and
 * each asked turn's reply and recall record.
 */
async function run(db: OpenStore, o: Run) {
  ids.next = 0;
  vi.setSystemTime(FILING_STARTS_AT);
  const k = key();
  const fb = key();
  const emb = key();
  const failsOver = o.fallbackWindow !== undefined;
  // One script for both agents: the provider's requests are counted on from the first agent's.
  const primary = script('openai', k, {
    replies: [...o.filed.map(() => reply.text(REPLY)), ...o.asked.map((_, i) => (failsOver && i === 0 ? overloaded() : reply.text(`Answer ${i}.`)))],
  });
  const fallback = failsOver ? script('anthropic', fb, { window: o.fallbackWindow, replies: o.asked.map((_, i) => reply.text(`Answer ${i}.`)) }) : undefined;
  script('openai', emb, { replies: [] });
  vi.stubEnv('OPENAI_API_KEY', emb);
  if (failsOver) vi.stubEnv('ANTHROPIC_API_KEY', fb);

  const writer = await build(db, k, failsOver);
  try {
    const session = writer.session('user-1');
    for (const turn of o.filed) await turnOf(session, turn, o.via);
  } finally {
    await writer.close();
  }
  const filedRows = await db.rows();
  o.between?.();

  const reader = await build(db, k, failsOver);
  const answered: Array<Awaited<ReturnType<typeof turnOf>>> = [];
  try {
    const session = reader.session('user-1');
    for (const turn of o.asked) answered.push(await turnOf(session, turn, o.via));
  } finally {
    await reader.close();
  }
  // The primary's request of the first asked turn: each filed turn made one model call before it.
  return { primary, fallback, filedRows, askedRows: await db.rows(), answered, questionCall: o.filed.length };
}

/** The statement's retrieval score in the first asked turn's recall record (its dense score under dense retrieval). */
function statementScore(r: Awaited<ReturnType<typeof run>>): number {
  const id = rowOf(r.filedRows, STATEMENT).id;
  const record = r.answered[0].memoryRecall;
  expect(record, 'the recall record').toBeDefined();
  expect(record!.retrieval).toBe('dense');
  const candidate = record!.candidates.find((c) => c.id === id);
  expect(candidate, "the statement's candidate").toBeDefined();
  expect(typeof candidate!.fusedScore).toBe('number');
  return candidate!.fusedScore!;
}

describe.each(ENGINES)("a session turn's own time on agent({ runtime: 'gmi' }), over a durable store on $name", ({ open }) => {
  describe.each(['send', 'stream'] as const)('through %s', (via) => {
    it("files both sides of the turn at its time and dates the statement's line from the question's time", async () => {
      const db = await open();
      try {
        const r = await run(db, { filed: [{ text: STATEMENT, at: MAY_20 }], asked: [{ text: QUESTION, at: MAY_30 }], via });

        // Both traces the first turn filed, the person's words and the reply, carry the turn's time as their creation
        // time, their source time and their first access.
        for (const text of [STATEMENT, REPLY]) {
          const row = rowOf(r.filedRows, text);
          expect(Number(row.created_at), `${text}: created_at`).toBe(MAY_20);
          expect(sourceTimestampOf(row), `${text}: provenance.sourceTimestamp`).toBe(MAY_20);
          expect(Number(row.last_accessed), `${text}: last_accessed`).toBe(MAY_20);
          // When the process wrote it stays the wall clock.
          const handed = stored.filter((trace) => trace.content === text);
          expect(handed, `${text}: the traces handed to a store`).toHaveLength(1);
          expect(handed[0]).toMatchObject({ createdAt: MAY_20, lastAccessedAt: MAY_20, provenance: { sourceTimestamp: MAY_20 } });
          expect(handed[0].updatedAt).toBeGreaterThanOrEqual(FILING_STARTS_AT);
          expect(handed[0].updatedAt).toBeLessThan(FILING_STARTS_AT + 60_000);
        }

        // The question's request holds the statement's line, ten days old against the question's own day.
        const lines = linesWith(memoryBlockOf(r.primary, r.questionCall), STATEMENT);
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) expect(line).toContain('(10 days ago, 2023-05-20 |');
      } finally {
        await db.close();
      }
    });

    it("ranks by the turn's clock: ten days of age lower the statement's score, and a wall clock a year on changes nothing", async () => {
      const stores = [await open(), await open(), await open()];
      try {
        // One statement a store, so no filing turn's recall reads it before the question.
        const aged = await run(stores[0], { filed: [{ text: STATEMENT, at: MAY_20 }], asked: [{ text: QUESTION, at: MAY_30 }], via });
        const fresh = await run(stores[1], { filed: [{ text: STATEMENT, at: MAY_30 }], asked: [{ text: QUESTION, at: MAY_30 }], via });
        const yearOn = await run(stores[2], {
          filed: [{ text: STATEMENT, at: MAY_20 }],
          asked: [{ text: QUESTION, at: MAY_30 }],
          via,
          between: () => vi.setSystemTime(Date.now() + 365 * DAY),
        });
        expect(statementScore(aged)).toBeLessThan(statementScore(fresh));
        expect(statementScore(yearOn)).toBe(statementScore(aged));
      } finally {
        for (const db of stores) await db.close();
      }
    });

    it("a replayed question earlier than the last access leaves the access where it is, and dates the line from its own time", async () => {
      const db = await open();
      try {
        const r = await run(db, {
          filed: [{ text: STATEMENT, at: MAY_20 }],
          asked: [
            { text: QUESTION, at: MAY_30 },
            { text: SECOND_QUESTION, at: MAY_25 },
          ],
          via,
        });
        expect(Number(rowOf(r.askedRows, STATEMENT).last_accessed)).toBe(MAY_30);
        const lines = linesWith(memoryBlockOf(r.primary, r.questionCall + 1), STATEMENT);
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) expect(line).toContain('(5d ago, 2023-05-20 |');
      } finally {
        await db.close();
      }
    });

    it('a turn that names no time files at the wall clock and dates its line from it', async () => {
      const db = await open();
      try {
        const r = await run(db, {
          filed: [{ text: STATEMENT }],
          asked: [{ text: QUESTION }],
          via,
          between: () => vi.setSystemTime(Date.now() + 10 * DAY),
        });
        const row = rowOf(r.filedRows, STATEMENT);
        const filedAt = Number(row.created_at);
        expect(filedAt).toBeGreaterThanOrEqual(FILING_STARTS_AT);
        expect(filedAt).toBeLessThan(FILING_STARTS_AT + 60_000);
        expect(sourceTimestampOf(row)).toBe(filedAt);
        const lines = linesWith(memoryBlockOf(r.primary, r.questionCall), STATEMENT);
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) expect(line).toContain('(10 days ago, 2026-11-10 |');
      } finally {
        await db.close();
      }
    });

    it("a fallback hop to a model with a smaller context renders the block again, and its lines keep the turn's dates", async () => {
      const db = await open();
      try {
        const r = await run(db, {
          filed: HARBOR_NOTES.map((text) => ({ text, at: MAY_20 })),
          asked: [{ text: HARBOR_QUESTION, at: MAY_30 }],
          via,
          fallbackWindow: 3_000,
        });
        expect(r.answered[0].text).toBe('Answer 0.');
        expect(r.answered[0].memoryRecall?.budget).toMatchObject({ hop: 1, reassembled: true });
        // The failed primary hop was sent the first rendering; the fallback, the block rendered again for its share.
        const first = memoryBlockOf(r.primary, r.primary.seen.length - 1);
        const again = memoryBlockOf(r.fallback!, 0);
        for (const block of [first, again]) {
          const dated = block.split('\n').filter((line) => /\d{4}-\d{2}-\d{2}/.test(line));
          expect(dated.length).toBeGreaterThan(0);
          for (const line of dated) expect(line).toContain('10 days ago, 2023-05-20');
        }
        expect(again.length).toBeLessThan(first.length);
      } finally {
        await db.close();
      }
    });

    it('a time that is not a finite number is refused before the turn starts, naming at: no model call, nothing kept or filed', async () => {
      const db = await open();
      try {
        const k = key();
        const emb = key();
        const s = script('openai', k, { replies: [reply.text('Never sent.')] });
        script('openai', emb, { replies: [] });
        vi.stubEnv('OPENAI_API_KEY', emb);
        const a = await build(db, k);
        try {
          const session = a.session('user-1');
          for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '2023-05-20']) {
            if (via === 'send') {
              await expect(session.send(STATEMENT, { at: value } as unknown as SendOptions)).rejects.toThrow(/`at`/);
            } else {
              expect(() => session.stream(STATEMENT, { at: value } as unknown as StreamOptions)).toThrow(/`at`/);
            }
          }
          expect(s.seen).toEqual([]);
          expect(session.messages()).toEqual([]);
        } finally {
          await a.close();
        }
        // No memory was filed.
        expect(stored).toEqual([]);
      } finally {
        await db.close();
      }
    });
  });
});
