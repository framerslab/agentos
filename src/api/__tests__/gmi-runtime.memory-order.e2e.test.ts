/**
 * `memory.recall.order` on agent({ runtime: 'gmi' }), over a durable store and across a restart: one agent files thirty
 * lines a user said today and, last, a fact the user said thirty days ago (a turn sent with `at`), and closes; a second
 * agent built on the same store answers a question nearest the fact. Under `'relevance'` the fact's line leads the
 * memory block the provider receives; under `'cognitive'`, and with no order, the thirty newer lines hold the recall's
 * twenty places and the fact is cut, and the two blocks are the same byte for byte. Construction refuses `order` where
 * no cognitive recall runs, and a value other than the two.
 *
 * The real provider manager, completion gateway, GMI, prompt engine, memory bridge, cognitive memory manager and Brain
 * run; only the provider class is stubbed (helpers/stubProviders.ts), and the OpenAI stub embeds with a deterministic
 * word hash: the question shares five of its six words with the fact (a cosine of 0.83) and three with each line
 * (0.39), and none with a reply. Each case runs on a SQLite file and, where `AGENTOS_TEST_POSTGRES_URL` is set (CI's
 * `Test & Lint` job), on Postgres. The wall clock is faked: it stands still but for the millisecond each trace id
 * minted moves it on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({ OpenAIProvider: (await import('./helpers/stubProviders')).stubProviderClass('openai') }));
// Trace ids from a counter each ask starts again: the block prints the ids of the memories in focus, so two stores fed
// the same statements send the same block only when their ids match. Under the faked clock each id minted also moves
// the clock on one millisecond, so every memory has a filing time of its own.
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
import { agent, type AgentOptions } from '../agent';
import type { MemoryConfig } from '../types';
import type { MemoryRecallConfig } from '../../cognition/memory';
import { LEARNING_TABLES } from '../../cognition/learning/store/schema';
import { resetRecallLogOnce } from '../../cognition/memory/retrieval/recall/log';
import { CONVERSATION_SCOPE_TABLES, PORTABLE_TABLES } from '../../cognition/memory/retrieval/store/portable-tables';
import { resetLoggerFactory, setLogger } from '../../core/logging/loggerFactory';
import type { ChatMessage } from '../../core/llm/providers/IProvider';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry';
import { reply, script, type ProviderScript } from './helpers/stubProviders';

/** The recall setting with the order under test. */
type OrderedRecall = MemoryRecallConfig & { order?: 'cognitive' | 'relevance' };

const POSTGRES_URL = process.env.AGENTOS_TEST_POSTGRES_URL;

let n = 0;
const key = () => `k-memory-order-e2e-${++n}`;

const DAY = 86_400_000;
/** The instant each ask starts at. */
const FILING_STARTS_AT = Date.UTC(2026, 10, 10, 12, 0, 0);

type DurableStore = NonNullable<MemoryConfig['store']>;
/** One durable store of a case: `store()` is the `memory.store` of one agent built on it. */
interface OpenStore {
  store: () => Promise<DurableStore>;
  /** The learning namespace of the agents built on the store, where the engine is shared between stores. */
  namespace?: string;
  close: () => Promise<void>;
}
type Engine = { name: 'sqlite' | 'postgres'; open: () => Promise<OpenStore> };

const sqlite: Engine = {
  name: 'sqlite',
  open: async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'order-e2e-'));
    return { store: async () => ({ path: path.join(dir, 'brain.sqlite') }), close: async () => fs.rmSync(dir, { recursive: true, force: true }) };
  },
};

/** Postgres at `url`: each store is a brain id and a learning namespace of its own, wiped when the case ends. */
const postgres = (url: string): Engine => ({
  name: 'postgres',
  open: async () => {
    const run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    const brainId = `order-e2e-${run}`;
    const adapters: StorageAdapter[] = [];
    return {
      store: async () => {
        // BIGINT as numbers, as the store asks of a PostgreSQL adapter.
        const adapter = createPostgresAdapter({ connectionString: url, typeParsers: { int8: 'number' } });
        await adapter.open();
        adapters.push(adapter);
        return { adapter, brainId };
      },
      namespace: run,
      close: async () => {
        const cleaner = adapters[0];
        if (cleaner) {
          // A table the run never made is passed over; any other failure is written out, so rows left behind in a
          // shared database are never silent.
          const wipe = async (table: string, column: 'brain_id' | 'namespace', value: string): Promise<void> => {
            try {
              await cleaner.run(`DELETE FROM ${table} WHERE ${column} = ?`, [value]);
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              if (!/does not exist|no such table/i.test(message)) process.stderr.write(`[memory-order e2e cleanup] ${table}: ${message}\n`);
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
  const holders = request.messages.flatMap(textPartsOf).filter((text) => text.includes(PREAMBLE_HEADING));
  expect(holders, 'text parts that carry the memory block').toHaveLength(1);
  return holders[0].slice(holders[0].indexOf(PREAMBLE_HEADING));
}

const logged: Record<string, unknown>[] = [];
/** The lines written with the event `name`. */
const events = (name: string) => logged.filter((line) => line.event === name);

beforeEach(() => {
  globalLLMProviderHealth.reset();
  resetRecallLogOnce();
  logged.length = 0;
  setLogger(pino({ level: 'debug', base: undefined }, { write(line: string) { logged.push(JSON.parse(line)); } }));
  // The learning layer prints its manifest at an agent's first session.
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  resetLoggerFactory();
  resetRecallLogOnce();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const QUESTION = 'Where is my spare boat key?';
/** Said thirty days before the question: five of the question's six words. */
const FACT = 'My spare boat key is upstairs.';
/** Said today: three of the question's words each, and the words that draw encoding's attention, as chat lines carry. */
const PLACES = ['market', 'harbour', 'library', 'bakery', 'station', 'garden', 'museum', 'cinema', 'stadium', 'theatre', 'gallery', 'beach', 'plaza', 'bridge', 'forest', 'valley', 'castle', 'temple', 'school', 'office', 'clinic', 'airport', 'pier', 'island', 'meadow', 'canyon', 'village', 'lake', 'river', 'orchard'];
const LINES = PLACES.map((place) => `My friend is happy the new ${place} boat sailed together.`);

/**
 * Files the thirty lines through one agent's session at the wall clock, then the fact with `at` thirty days back,
 * closes that agent, and asks the question in the same session id of a second agent built on the same store, with
 * `recall` as its memory's recall setting. The fact is filed last so that no filing turn's recall reaches it: a recall
 * records an access on its five best memories, and in a store that held the fact and little else that access would
 * make it as fresh as the lines. Returns the question's memory block as the provider received it.
 */
async function askAfterRestart(db: OpenStore, recall: OrderedRecall | undefined): Promise<string> {
  ids.next = 0;
  vi.setSystemTime(FILING_STARTS_AT);
  const k = key();
  const emb = key();
  // One script for both agents: the provider's requests are counted on from the first agent's.
  const s = script('openai', k, { replies: [...LINES.map(() => reply.text('Noted.')), reply.text('Noted.'), reply.text('Upstairs.')] });
  script('openai', emb, { replies: [] });
  vi.stubEnv('OPENAI_API_KEY', emb);
  const build = async (setting?: OrderedRecall) => {
    const memory: MemoryConfig = { embedding: { provider: 'openai' }, store: await db.store(), ...(setting ? { recall: setting } : {}) };
    return agent({
      runtime: 'gmi',
      name: 'Keeper',
      provider: 'openai',
      model: 'stub-model',
      apiKey: k,
      fallbackProviders: [],
      cognition: { memory, mechanisms: false },
      learning: { agentKey: 'order-e2e', mode: 'off', ...(db.namespace ? { namespace: db.namespace } : {}) },
    } as unknown as AgentOptions);
  };

  const writer = await build();
  try {
    const filing = writer.session('user-1');
    for (const line of LINES) await filing.send(line);
    await filing.send(FACT, { at: FILING_STARTS_AT - 30 * DAY });
  } finally {
    await writer.close();
  }

  const reader = await build(recall);
  try {
    const result = await reader.session('user-1').send(QUESTION);
    expect(result.text).toBe('Upstairs.');
    return memoryBlockOf(s, LINES.length + 1);
  } finally {
    await reader.close();
  }
}

/** The first line of `block` that holds a statement the user made. */
const firstStatementLine = (block: string): string | undefined => block.split('\n').find((line) => [FACT, ...LINES].some((text) => line.includes(text)));

describe.each(ENGINES)("agent({ runtime: 'gmi' }) memory.recall.order over a durable store on $name", ({ open }) => {
  it("'relevance' leads the block with the old fact nearest the question", async () => {
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: false });
    const db = await open();
    try {
      const block = await askAfterRestart(db, { budget: { totalTokens: 1600 }, order: 'relevance' });
      expect(firstStatementLine(block)).toContain(FACT);
      expect(events('memory.recall.option_rejected')).toEqual([]);
    } finally {
      await db.close();
    }
  });

  it("'cognitive' cuts the fact behind the thirty newer lines, and no order sends that block byte for byte", async () => {
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: false });
    const a = await open();
    const b = await open();
    try {
      const cognitive = await askAfterRestart(a, { budget: { totalTokens: 1600 }, order: 'cognitive' });
      const unset = await askAfterRestart(b, { budget: { totalTokens: 1600 } });
      expect(cognitive).not.toContain(FACT);
      expect(firstStatementLine(cognitive)).toBeDefined();
      expect(unset).toBe(cognitive);
      expect(events('memory.recall.option_rejected')).toEqual([]);
    } finally {
      await a.close();
      await b.close();
    }
  });
});

describe('memory.recall.order at construction', () => {
  it.each(['cognitive', 'relevance'])("order %j on the default runtime is refused: no cognitive recall runs to order", (order) => {
    expect(() => agent({ provider: 'openai', model: 'stub-model', apiKey: key(), memory: { recall: { order } } } as unknown as AgentOptions)).toThrow(
      /memory\.recall\.order.*runtime: 'gmi'/s,
    );
    expect(events('memory.recall.option_rejected')).toEqual([expect.objectContaining({ option: 'order', reason: 'unsupported_runtime' })]);
  });

  it("order on a GMI agent with memory off is refused, naming the field", () => {
    expect(() =>
      agent({
        runtime: 'gmi', provider: 'openai', model: 'stub-model', apiKey: key(), fallbackProviders: [],
        memory: { recall: { order: 'relevance' } }, cognition: { memory: false },
      } as unknown as AgentOptions),
    ).toThrow(/memory\.recall\.order.*runtime: 'gmi'/s);
    expect(events('memory.recall.option_rejected')).toEqual([expect.objectContaining({ option: 'order', reason: 'unsupported_runtime' })]);
  });

  it.each([['newest'], ['Relevance'], [1], [{ by: 'relevance' }]])('order %j is refused, naming the field', (order) => {
    expect(() =>
      agent({
        runtime: 'gmi', provider: 'openai', model: 'stub-model', apiKey: key(),
        cognition: { memory: { embedding: { provider: 'openai' }, recall: { order } }, mechanisms: false },
      } as unknown as AgentOptions),
    ).toThrow('memory.recall.order');
    expect(events('memory.recall.option_rejected')).toEqual([expect.objectContaining({ option: 'order', reason: 'invalid_value' })]);
  });
});
