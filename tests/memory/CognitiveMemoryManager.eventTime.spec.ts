/**
 * @fileoverview The memory manager files and recalls at a time the caller gives (`at`, Unix ms): a trace filed at `at`
 * carries it as its `createdAt`, `provenance.sourceTimestamp` and first `lastAccessedAt`, with `updatedAt` on the wall
 * clock; a recall at `at` scores, checks trust policies, records its accesses and dates the block's lines from it,
 * whatever the wall clock says; an access at a time before a trace's last access leaves that access where it is; and a
 * call with no `at` is the call of today, byte for byte. A real manager over a Brain, with an embedder that fixes
 * each text's cosine to the question, under a faked clock. SQLite on every run, Postgres where the `test` job's
 * service is set.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentCognitiveMemory } from '../../src/api/runtime/agentCognitiveMemory';
import type { PADState } from '../../src/cognition/memory/core/config';
import type { MemoryTrace } from '../../src/cognition/memory/core/types';
import { resetRecallLogOnce } from '../../src/cognition/memory/retrieval/recall/log';
import { ENGINES, FixedVectorEmbedder, QUESTION_VECTOR, U1, storeOver, vectorAtCosine, type OpenedBrain } from './helpers/recallFixtures';
import { memoryWith, plant } from './helpers/recallMemory';

const NEUTRAL: PADState = { valence: 0, arousal: 0, dominance: 0 };
/** The faked wall clock at the start of each case: 10 November 2026, noon UTC. */
const WALL = Date.UTC(2026, 10, 10, 12);
const HOUR = 3_600_000;
const DAY = 86_400_000;
const YEAR = 365 * DAY;

const MAY_1 = Date.UTC(2023, 4, 1);
const MAY_20 = Date.UTC(2023, 4, 20);
const MAY_25 = Date.UTC(2023, 4, 25);
const MAY_29 = Date.UTC(2023, 4, 29);
const MAY_30 = Date.UTC(2023, 4, 30);

const QUESTION = 'Where is the locker key?';
/** Two memories of equal cosine to the question, each holding the question's words once and of the same length. */
const LATE = 'Locker key: Mara keeps it inside the green tin on the pantry shelf.';
const EARLY = 'Locker key: Theo hid it under the porch mat beside the old bicycle.';
const FERRY = 'The ferry to the island leaves from pier 3 at dawn.';
const GUESS = 'The guest likely prefers window seats on long trains.';
/** A candidate the caller supplies to a recall, stored nowhere. */
const SUPPLIED = 'Mara moved the tin to the top shelf.';
const NOTES = [
  'The garden hose hangs on the hook by the shed door.',
  'The spare fuses sit in the drawer under the stove.',
  'The bike pump lives behind the hall cupboard.',
  'The paint tins are stacked on the cellar shelf.',
];

/** Each text's vector: the two locker memories at one cosine, the rest at cosines of their own. */
const embedder = () =>
  new FixedVectorEmbedder({
    [QUESTION]: QUESTION_VECTOR,
    [LATE]: vectorAtCosine(0.8, 1),
    [EARLY]: vectorAtCosine(0.8, 2),
    [FERRY]: vectorAtCosine(0.9, 3),
    [GUESS]: vectorAtCosine(0.9, 4),
    ...Object.fromEntries(NOTES.map((note, i) => [note, vectorAtCosine(0.9 - 0.2 * i, 5 + i)])),
  });

/** The times of a planted trace stored at `t`. */
const stamped = (t: number): Partial<MemoryTrace> => ({
  createdAt: t,
  updatedAt: t,
  lastAccessedAt: t,
  provenance: { sourceType: 'user_statement', sourceTimestamp: t, confidence: 1, verificationCount: 0 },
});

/** The block's line that holds `text`. */
function lineOf(block: string, text: string): string {
  const line = block.split('\n').find((l) => l.includes(text));
  expect(line, `no line of the block holds "${text}"`).toBeDefined();
  return line!;
}

/** What `promise` rejected with, or `null` when it resolved. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error,
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(WALL);
  resetRecallLogOnce();
});
afterEach(() => {
  vi.useRealTimers();
  resetRecallLogOnce();
});

describe.each(ENGINES)('a memory manager filing and recalling at a given time, on %s', (_engine, open) => {
  const opened: Array<{ mem: AgentCognitiveMemory; db: OpenedBrain }> = [];
  afterEach(async () => {
    for (const { mem, db } of opened.splice(0)) {
      await mem.close().catch(() => undefined);
      await db.close();
    }
  });

  /** A real memory on a Brain of its own, with `memory.recall` set to `recall`. */
  async function memory(recall?: Record<string, unknown>): Promise<{ mem: AgentCognitiveMemory; db: OpenedBrain }> {
    const db = await open();
    const mem = await memoryWith(recall, embedder(), db.brain);
    opened.push({ mem, db });
    return { mem, db };
  }

  /** Files `text` as a memory of user `u1`, at `at` when it is given. */
  function file(mem: AgentCognitiveMemory, text: string, options: { at?: number; sourceType?: MemoryTrace['provenance']['sourceType'] } = {}): Promise<MemoryTrace> {
    return mem.manager.encode(text, NEUTRAL, 'neutral', { scope: 'user', scopeId: 'u1', ...options });
  }

  /** The trace `id` as a store opened afresh over the same database reads it from its row. */
  async function readBack(db: OpenedBrain, id: string): Promise<MemoryTrace> {
    const reader = await storeOver(await db.reopen(), embedder());
    try {
      const { traces } = await reader.loadTracesForRecall([id]);
      const trace = traces.get(id);
      expect(trace, `the row of ${id}`).toBeDefined();
      return trace!;
    } finally {
      reader.dispose();
    }
  }

  /**
   * The two locker memories, filed with `at` 29 May first and then, an hour later by the wall clock, with `at` 1 May:
   * by the wall clock alone the second is the newer.
   */
  async function lockerPair(recall?: Record<string, unknown>) {
    const { mem, db } = await memory(recall);
    const late = await file(mem, LATE, { at: MAY_29 });
    vi.setSystemTime(Date.now() + HOUR);
    const early = await file(mem, EARLY, { at: MAY_1 });
    return { mem, db, late, early };
  }

  it('a: a trace filed at `at` carries it as createdAt, sourceTimestamp and first lastAccessedAt; updatedAt is the wall clock', async () => {
    const { mem, db } = await memory();
    const filed = await file(mem, FERRY, { at: MAY_20 });
    expect(filed.createdAt).toBe(MAY_20);
    expect(filed.provenance.sourceTimestamp).toBe(MAY_20);
    expect(filed.lastAccessedAt).toBe(MAY_20);
    expect(filed.updatedAt).toBe(WALL);
    expect(mem.manager.getStore().getTrace(filed.id)?.updatedAt).toBe(WALL);

    const back = await readBack(db, filed.id);
    expect(back.content).toBe(FERRY);
    expect(back.createdAt).toBe(MAY_20);
    expect(back.provenance.sourceTimestamp).toBe(MAY_20);
    expect(back.lastAccessedAt).toBe(MAY_20);
  });

  describe.each([
    ['dense', undefined],
    ['hybrid', { retrieval: 'hybrid' }],
  ] as const)('b, c: ranking reads the call’s clock, under %s', (retrieval, recall) => {
    it('a recall at 30 May ranks the memory of 29 May before the one of 1 May filed after it, with the same order and scores when the wall clock reads a year on', async () => {
      const first = await lockerPair(recall);
      const now = await first.mem.manager.retrieve(QUESTION, NEUTRAL, { scopes: U1, at: MAY_30 });
      expect(now.retrieved.map((t) => t.content).slice(0, 2)).toEqual([LATE, EARLY]);

      // A second memory filed the same way, asked a year on by the wall clock: a retrieve records an access on its five
      // best traces, so the first memory, asked again, would compare two traces last accessed at the same time.
      vi.setSystemTime(WALL);
      const second = await lockerPair(recall);
      vi.setSystemTime(Date.now() + YEAR);
      const later = await second.mem.manager.retrieve(QUESTION, NEUTRAL, { scopes: U1, at: MAY_30 });
      expect(later.retrieved.map((t) => t.content).slice(0, 2)).toEqual([LATE, EARLY]);

      if (retrieval === 'dense') {
        // Each memory scores the same at 30 May whatever the wall clock reads.
        const scoreOf = (result: typeof now, content: string) => result.retrieved.find((t) => t.content === content)!.retrievalScore;
        expect(scoreOf(later, LATE)).toBeCloseTo(scoreOf(now, LATE), 12);
        expect(scoreOf(later, EARLY)).toBeCloseTo(scoreOf(now, EARLY), 12);
      } else {
        // The exact-words leg found both, so the dense and recency legs' order decided.
        const ranked = (now.diagnostics.recall as unknown as { ranked: Array<{ id: string; ranks: Record<string, number> }> }).ranked;
        for (const id of [first.late.id, first.early.id]) {
          expect(ranked.find((c) => c.id === id)?.ranks.exact_words).toEqual(expect.any(Number));
        }
      }
    });
  });

  it('d: a replay at an earlier time leaves lastAccessedAt at the later access and dates the line from the call', async () => {
    const { mem, db } = await memory();
    const filed = await file(mem, FERRY, { at: MAY_20 });
    await mem.manager.retrieve(QUESTION, NEUTRAL, { scopes: U1, at: MAY_30 });
    expect(mem.manager.getStore().getTrace(filed.id)?.lastAccessedAt).toBe(MAY_30);

    vi.setSystemTime(WALL + DAY);
    const block = await mem.manager.assembleForPrompt(QUESTION, 1600, NEUTRAL, { scopes: U1, at: MAY_25 });
    expect(lineOf(block.contextText, FERRY)).toContain('5d ago, 2023-05-20');

    const held = mem.manager.getStore().getTrace(filed.id)!;
    expect(held.lastAccessedAt).toBe(MAY_30);
    expect(held.nextReinforcementAt).toBe(held.lastAccessedAt + held.reinforcementInterval);
    expect(held.updatedAt).toBe(WALL + DAY);
    expect((await readBack(db, filed.id)).lastAccessedAt).toBe(MAY_30);
  });

  it("e: the trust policy's reverification window is read at the call's time", async () => {
    const { mem } = await memory();
    // An agent's inference asks to be verified again an hour after its source time.
    const filed = await file(mem, GUESS, { at: Date.UTC(2023, 4, 20, 10), sourceType: 'agent_inference' });
    const within = await mem.manager.retrieve(QUESTION, NEUTRAL, { scopes: U1, usableFor: 'personalization', at: Date.UTC(2023, 4, 20, 10, 30) });
    expect(within.retrieved.map((t) => t.id)).toContain(filed.id);

    const wall = await mem.manager.retrieve(QUESTION, NEUTRAL, { scopes: U1, usableFor: 'personalization' });
    expect(wall.retrieved.map((t) => t.id)).not.toContain(filed.id);
  });

  it('f: a block assembled with no `at` is the block assembled at the wall clock’s time, byte for byte', async () => {
    // Two memories holding the same four traces, days apart, under the same ids (the block's working-memory lines name
    // a trace by its id): a recall records its accesses, so a second block on one memory would read the first's.
    async function planted() {
      const { mem } = await memory();
      for (const [i, note] of NOTES.entries()) await plant(mem, `note-${i}`, note, stamped(WALL - (i * 7 + 1) * DAY));
      return mem;
    }
    const unset = await (await planted()).manager.assembleForPrompt(QUESTION, 1600, NEUTRAL, { scopes: U1 });
    const atWall = await (await planted()).manager.assembleForPrompt(QUESTION, 1600, NEUTRAL, { scopes: U1, at: Date.now() });
    for (const note of NOTES) expect(unset.contextText).toContain(note);
    expect(atWall.contextText).toBe(unset.contextText);
  });

  it('g: an `at` that is not a finite number is refused by encode, retrieve and assembleForPrompt, naming it', async () => {
    const { mem } = await memory();
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '2023-05-20', null]) {
      for (const call of [
        () => file(mem, FERRY, { at: bad as unknown as number }),
        () => mem.manager.retrieve(QUESTION, NEUTRAL, { scopes: U1, at: bad as unknown as number }),
        () => mem.manager.assembleForPrompt(QUESTION, 1600, NEUTRAL, { scopes: U1, at: bad as unknown as number }),
      ]) {
        const error = await rejectionOf(call());
        expect(error, `at: ${String(bad)}`).toBeInstanceOf(TypeError);
        expect((error as Error).message).toContain('`at`');
      }
    }
    // Nothing was filed.
    expect((await mem.manager.retrieve(QUESTION, NEUTRAL, { scopes: U1 })).retrieved).toEqual([]);
  });

  it('i: an `at` no memory can hold (at or before the epoch, more than a day after the wall clock, or not a whole millisecond) is refused by all three calls, naming it', async () => {
    const { mem } = await memory();
    const refused = [
      0,
      -1,
      Date.UTC(1969, 6, 20),
      // Ahead of the wall clock by more than a day: microseconds passed for milliseconds, a far future, the last
      // instant a Date holds and past it.
      WALL + DAY + 1,
      Date.now() * 1000,
      8.64e15,
      8.64e15 + 1,
      1e16,
      // Not a whole millisecond: float seconds times 1000, a high-resolution clock.
      1684540800123.5,
      MAY_20 + 0.25,
    ];
    for (const bad of refused) {
      for (const call of [
        () => file(mem, FERRY, { at: bad }),
        () => mem.manager.retrieve(QUESTION, NEUTRAL, { scopes: U1, at: bad }),
        () => mem.manager.assembleForPrompt(QUESTION, 1600, NEUTRAL, { scopes: U1, at: bad }),
      ]) {
        const error = await rejectionOf(call());
        expect(error, `at: ${bad}`).toBeInstanceOf(RangeError);
        expect((error as Error).message).toContain('`at`');
      }
    }
    expect((await mem.manager.retrieve(QUESTION, NEUTRAL, { scopes: U1 })).retrieved).toEqual([]);
    // A day after the wall clock, the allowance for a host whose clock runs ahead, is still a time a memory holds.
    const ahead = await file(mem, FERRY, { at: WALL + DAY });
    expect(ahead.createdAt).toBe(WALL + DAY);
    const block = await mem.manager.assembleForPrompt(QUESTION, 1600, NEUTRAL, { scopes: U1, at: WALL + DAY });
    expect(lineOf(block.contextText, FERRY)).toContain('just now, 2026-11-11');
  });

  it('j: a recall at a time before a memory was filed says how far ahead the memory lies, never "just now"', async () => {
    const { mem } = await memory();
    await file(mem, FERRY, { at: MAY_30 });
    const block = await mem.manager.assembleForPrompt(QUESTION, 1600, NEUTRAL, { scopes: U1, at: MAY_25 });
    expect(lineOf(block.contextText, FERRY)).toContain('in 5d, 2023-05-30');
  });

  it('h: a block rendered again for a smaller budget shows the ages of its first rendering', async () => {
    const { mem } = await memory();
    await file(mem, FERRY, { at: MAY_20 });
    const first = await mem.manager.assembleForPrompt(QUESTION, 1600, NEUTRAL, { scopes: U1, at: MAY_30 });
    expect(lineOf(first.contextText, FERRY)).toContain('10 days ago, 2023-05-20');

    vi.setSystemTime(WALL + DAY);
    const smaller = await mem.manager.reassembleForBudget!(first, 600);
    expect(smaller.contextText.length).toBeLessThanOrEqual(first.contextText.length);
    expect(lineOf(smaller.contextText, FERRY)).toContain('10 days ago, 2023-05-20');
  });

  it("k: under hybrid recall, a supplied candidate with no createdAt is dated at the call's time", async () => {
    const { mem } = await memory({ retrieval: 'hybrid' });
    await file(mem, FERRY, { at: MAY_20 });
    const block = await mem.manager.assembleForPrompt(QUESTION, 1600, NEUTRAL, {
      scopes: U1,
      at: MAY_30,
      supplied: [{ id: 's1', text: SUPPLIED, scope: U1[0] }],
    });
    expect(lineOf(block.contextText, FERRY)).toContain('10 days ago, 2023-05-20');
    expect(lineOf(block.contextText, SUPPLIED)).toContain('just now, 2023-05-30');
  });
});
