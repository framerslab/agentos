/**
 * A souled agent's memory of one person, deleted and kept deleted, end to end over the real agent, GMI, generateText,
 * provider manager, Memory store and wiki; only the OpenAI provider class is stubbed (helpers/stubProviders.ts), at
 * its module boundary.
 *
 * - The store opens with its forgotten-user ledger and keeps the ledger's second copy beside it, with `secure_delete`
 *   on.
 * - A forgotten user's writes are refused, or taken back when they land after the tombstone; recall and
 *   `read_memory_page` answer nothing for them, and a compile writes no page for them. A host's own memory provider
 *   is guarded the same way by `guardMemoryProvider`.
 * - `forgetUser` deletes one user for good (traces, soft-deleted rows, document chunks, pages, the registry row, the
 *   bytes in the store's files, and another user's page built from what they said there, which the next compile
 *   builds again without it) and leaves everyone else; it waits for the user's writes in flight, goes on past its
 *   deadline and says so, and its report names every store it did not reach and never the user.
 * - Every open applies the tombstones again from a copy a restore does not replace: a store put back from before a
 *   deletion forgets again, a page a deletion could not delete goes at the next open, and a store whose copy or key
 *   is missing does not open.
 * - A store more than one user or session shares needs a retention choice; the sweep deletes expired traces and the
 *   pages they fed (whole, or rebuilt from the traces that survive), on its own period for anonymous sessions, and
 *   leaves operator pages and older memory.
 * - A person's memory is exported as JSON from their own scope alone, and corrected: the wrong traces are deleted for
 *   good, the correction is filed, and the pages built from them are rebuilt by the next compile; a correction that
 *   names a trace that is not the person's own changes nothing.
 * - On one person's own machine, `legacyMemory` attributes memory stored before per-user scope to its one user, who
 *   recalls, reads, lists, exports and deletes it; nobody else does. The store refuses the attribution when it
 *   records anyone else, never moves it, and never attributes a page it cannot read.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({ OpenAIProvider: (await import('./helpers/stubProviders')).stubProviderClass('openai') }));
import { createHmac } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import pino from 'pino';
import { souledAgent, type SouledAgent, type SouledAgentOptions } from '../souledAgent';
import { Brain } from '../../cognition/memory/retrieval/store/Brain';
import { Memory } from '../../cognition/memory/io/facade/Memory';
import { registerLiveMemoryManager } from '../../cognition/memory/io/liveMemoryManagers';
import { SqlStorageMemoryArchive } from '../../cognition/memory/archive/SqlStorageMemoryArchive';
import { ForgottenLedger } from '../../cognition/memory/suppression/ForgottenLedger';
import { canonicalJson } from '../../cognition/learning/ledger/canonical';
import { tombstoneHash } from '../../cognition/learning/ledger/Ledger';
import { UserWikiStore } from '../../cognition/substrate/memory/wiki/UserWikiStore';
import { GMI } from '../../cognition/substrate/GMI';
import type { AgentMemoryProvider, MemoryHookContext } from '../agent';
import { reply, script, type ProviderScript } from './helpers/stubProviders';
import { resetLoggerFactory, setLogger } from '../../core/logging/loggerFactory';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry';
import { conversationScopeKey } from '../../cognition/memory/retrieval/store/conversationScopeKey';
import { guardMemoryProvider } from '../../cognition/memory/suppression/guardMemoryProvider';
import { guardedWrite } from '../../cognition/memory/suppression/guardedWrite';
import { LEARNING_SCHEMA_DDL } from '../../cognition/learning/store/schema';

/**
 * The runtimes every case runs on, each as the options that select it: `runtime: 'legacy'`, and no `runtime` at
 * all, which is souledAgent()'s default. A case that names a runtime of its own runs on that one under both.
 */
const RUNTIMES = [
  ["runtime: 'legacy'", { runtime: 'legacy' }],
  ['no runtime set', {}],
] as const;
/** The runtime options of the suite that is running: each suite of the runtimes sets them before its cases. */
let RUNTIME: (typeof RUNTIMES)[number][1] = RUNTIMES[0][1];

let n = 0;
let dir: string;
const opened: SouledAgent[] = [];
/** Every line the library logged in the test, parsed. */
let events: Array<Record<string, unknown>>;
beforeEach(() => {
  today = new Date().toISOString().slice(0, 10);
  globalLLMProviderHealth.reset();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'souled-deletion-e2e-'));
  fs.writeFileSync(path.join(dir, 'SOUL.md'), '---\nname: Aria\nagentId: aria-1\n---\nYou are Aria.');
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
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (opened.length) await opened.pop()!.close().catch(() => undefined);
  resetLoggerFactory();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The logged lines of one event. */
const lines = (event: string) => events.filter((line) => line.event === event);

const storeFile = () => path.join(dir, 'memory', '.store', 'memory.sqlite');
const copyFile = () => path.join(dir, 'memory', '.store', 'forgotten.sqlite');
const keyOf = (subject: { kind: 'user' | 'session'; id: string }) => conversationScopeKey('aria-1', subject);
const alice = { kind: 'user' as const, id: 'alice' };
const bob = { kind: 'user' as const, id: 'bob' };

let replyNo = 0;
/** Replies to spare, each with words of its own: the store keeps one trace for a text a subject's memory already holds. */
const spare = (): ProviderScript['replies'] => Array.from({ length: 60 }, () => reply.text(`Noted ${++replyNo}.`));

/** The key the suite's stores key their tombstones with, unless a case names its own or none. */
const SUITE_KEY = 'k-souled-deletion-tombstones';

/**
 * A souled agent on the stubbed provider. The model answers `first`, then replies to spare; `retention` and
 * `tombstoneKey` are set so two users may share the store. A case that passes `tombstoneKey` (undefined included)
 * gets that instead.
 */
async function open(
  extra: Partial<SouledAgentOptions> = {},
  first: ProviderScript['replies'] = [],
): Promise<{ a: SouledAgent; s: ProviderScript }> {
  const apiKey = `k-souled-deletion-${++n}`;
  const s = script('openai', apiKey, { whole: true, replies: [...first, ...spare()] });
  const a = await souledAgent({
    ...RUNTIME,
    provider: 'openai',
    model: 'stub-model',
    apiKey,
    fallbackProviders: [],
    soul: dir,
    retention: { traces: 'until-deletion' },
    ...('tombstoneKey' in extra ? {} : { tombstoneKey: SUITE_KEY }),
    ...extra,
  } as unknown as SouledAgentOptions);
  opened.push(a);
  return { a, s };
}

/** Rows of a SQLite file, read by a connection of the test's own. */
function rows<T>(file: string, sql: string, params: unknown[] = []): T[] {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}
const tracesOf = (key: string) =>
  rows<{ id: string; content: string; deleted: number; tags: string }>(
    storeFile(),
    "SELECT id, content, deleted, tags FROM memory_traces WHERE scope = 'conversation' AND scope_id = ? ORDER BY created_at, id",
    [key],
  );
/** What a subject and the agent said to each other, as the store holds it: the subject's traces without its pages' chunks. */
const saidOf = (key: string) => tracesOf(key).filter((trace) => !(JSON.parse(trace.tags) as string[]).includes('wiki'));
/** The page rows and the registry row the store holds under one key. */
const pagesOf = (key: string) => rows<{ page_id: string }>(storeFile(), 'SELECT page_id FROM memory_pages WHERE scope_id = ?', [key]);
const registryOf = (key: string) => rows<{ scope_id: string }>(storeFile(), 'SELECT scope_id FROM memory_scopes WHERE scope_id = ?', [key]);

/** The Brain behind a souled agent's store, for the rows a case plants. */
const brainOf = (a: SouledAgent): Brain => (a.memory as unknown as { _brain: Brain })._brain;

/** Files one document with one chunk on a trace, by SQL: `Memory.ingest()` files its traces under no scope id. */
async function plantDocument(a: SouledAgent, traceId: string): Promise<void> {
  const brain = brainOf(a);
  await brain.run(
    'INSERT INTO documents (brain_id, id, path, format, content_hash, chunk_count, ingested_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [brain.brainId, 'doc_1', 'handbook.md', 'md', 'h', 1, Date.now()],
  );
  await brain.run(
    'INSERT INTO document_chunks (brain_id, id, document_id, trace_id, content, chunk_index) VALUES (?, ?, ?, ?, ?, ?)',
    [brain.brainId, 'chunk_0', 'doc_1', traceId, 'the handbook she uploaded', 0],
  );
}

/** One turn of a user, and a wait until both of its traces (the user's text and the reply) are stored. */
async function turn(a: SouledAgent, sessionId: string, userId: string | undefined, text: string): Promise<void> {
  const key = keyOf(userId ? { kind: 'user', id: userId } : { kind: 'session', id: sessionId });
  const before = tracesOf(key).length;
  await a.session(sessionId, userId ? { userId } : undefined).send(text);
  await vi.waitFor(() => expect(tracesOf(key).length).toBeGreaterThanOrEqual(before + 2), { timeout: 4_000 });
}

/** Makes every write to the agent's store wait `ms` first. */
function slowWrites(memory: NonNullable<SouledAgent['memory']>, ms: number): void {
  const remember = memory.remember.bind(memory);
  vi.spyOn(memory, 'remember').mockImplementation(async (...args: Parameters<typeof remember>) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return remember(...args);
  });
}

/** The recall block one model call was sent: the user-role message that opens with `<memory_recall>`; none when the turn recalled nothing. */
const recallBlockIn = (call: ProviderScript['seen'][number]): string | undefined => {
  const block = call.messages.find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('<memory_recall>'));
  return block ? (block.content as unknown as string) : undefined;
};

/** The text of every tool message one model call was sent, joined. */
const toolAnswerIn = (call: ProviderScript['seen'][number]): string =>
  call.messages
    .filter((m) => m.role === 'tool')
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
    .join('\n');

/** The UTC day a case began on, read before it stores anything: the day of the page its turns compile into. */
let today = '';
const dailyPage = () => 'log/' + today;

describe.each(RUNTIMES)('with %s', (_name, runtime) => {
  beforeAll(() => {
    RUNTIME = runtime;
  });

  describe('a forgotten subject', () => {
    it('keeps a tombstone copy beside the store', async () => {
      const { a } = await open();
      expect(fs.existsSync(copyFile())).toBe(true);
      const brain = (a.memory as never as { _brain: { get(sql: string): Promise<Record<string, number> | null> } })._brain;
      expect(Number(Object.values((await brain.get('PRAGMA secure_delete'))!)[0])).toBe(1);
    });

    it('files nothing for a forgotten user and says so once per refused write', async () => {
      const { a } = await open({}, [reply.text('Tea it is.'), reply.text('A fine canary.')]);
      await turn(a, 's1', 'bob', 'I like tea.');
      await a.memory!.markForgotten(alice);
      const answer = await a.session('s2', { userId: 'alice' }).send('My canary is LARK-7.');
      expect(answer.text).toBe('A fine canary.');
      await a.close();

      expect(tracesOf(keyOf(alice))).toEqual([]);
      expect(rows(storeFile(), "SELECT id FROM memory_traces WHERE content LIKE '%LARK-7%'")).toEqual([]);
      const refused = lines('memory.write_refused');
      expect(refused).toHaveLength(2);
      for (const line of refused) expect(line).toMatchObject({ reason: 'forgotten' });
      expect(saidOf(keyOf(bob))).toHaveLength(2);
    });

    it('takes back a write that passed its first check before the tombstone', async () => {
      const { a } = await open();
      slowWrites(a.memory!, 300);
      await a.session('s1', { userId: 'alice' }).send('My canary is LARK-7.');
      await a.memory!.markForgotten(alice);
      await a.close();

      expect(tracesOf(keyOf(alice))).toEqual([]);
      expect(rows(storeFile(), "SELECT id FROM memory_traces WHERE content LIKE '%LARK-7%'")).toEqual([]);
      expect(lines('memory.write_refused')).toHaveLength(2);
      for (const line of lines('memory.write_refused')) expect(line).toMatchObject({ reason: 'forgotten' });
    });

    it('recalls nothing for a forgotten user', async () => {
      const { a, s } = await open();
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await turn(a, 's2', 'bob', 'My canary is WREN-2.');
      await a.memory!.markForgotten(alice);

      await a.session('s3', { userId: 'alice' }).send('What is my canary?');
      expect(recallBlockIn(s.seen.at(-1)!)).toBeUndefined();
      expect(JSON.stringify(s.seen.at(-1)!.messages)).not.toContain('LARK-7');

      await a.session('s4', { userId: 'bob' }).send('What is my canary?');
      expect(recallBlockIn(s.seen.at(-1)!)).toContain('WREN-2');
    });

    it('answers the page tool as not found for a forgotten asker', async () => {
      const { a, s } = await open({}, [
        reply.text('Noted.'),
        reply.text('The user keeps a canary.'),
        reply.tools([{ id: 'c1', name: 'read_memory_page', args: { id: dailyPage() } }]),
        reply.text('Done.'),
      ]);
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await a.memory!.compileWiki();
      expect(rows(storeFile(), 'SELECT page_id FROM memory_pages WHERE scope_id = ?', [keyOf(alice)])).toEqual([
        { page_id: dailyPage() },
      ]);
      await a.memory!.markForgotten(alice);

      await a.session('s5', { userId: 'alice' }).send('Read my notes.');
      const answered = toolAnswerIn(s.seen.at(-1)!);
      expect(answered).toContain('No memory page found with id');
      expect(answered).toContain(dailyPage());
      expect(answered).not.toContain('canary');
      const refused = lines('memory.page_read_refused');
      expect(refused).toHaveLength(1);
      expect(refused[0]).toMatchObject({ reason: 'forgotten' });
    });

    it('writes no page for a subject forgotten before the compile reaches it', async () => {
      const { a } = await open();
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await a.memory!.markForgotten(alice);
      await a.memory!.compileWiki();

      expect(rows(storeFile(), 'SELECT page_id FROM memory_pages WHERE scope_id = ?', [keyOf(alice)])).toEqual([]);
      expect(lines('memory.compile_skipped').map((line) => line.reason)).toContain('forgotten');
    });

    it('guards a provider a host wires itself', async () => {
      const { a } = await open();
      const calls: unknown[][] = [];
      const provider: AgentMemoryProvider = {
        observe: async (...args) => {
          calls.push(args);
        },
        getContext: async () => ({ contextText: 'x' }),
      };
      const guarded = guardMemoryProvider(provider, a.memory!.forgotten!);
      await a.memory!.markForgotten(alice);

      const forAlice: MemoryHookContext = { sessionId: 's', userId: 'alice', subject: alice, call: 'session' };
      await guarded.observe!('user', 'hello', forAlice);
      expect(calls).toEqual([]);
      expect(await guarded.getContext!('q', { context: forAlice })).toBeNull();
      expect(lines('memory.write_refused')).toHaveLength(1);
      expect(lines('memory.write_refused')[0]).toMatchObject({ reason: 'forgotten' });

      const forBob: MemoryHookContext = { sessionId: 's', userId: 'bob', subject: bob, call: 'session' };
      await guarded.observe!('user', 'hello', forBob);
      expect(calls).toEqual([['user', 'hello', forBob]]);
      expect(await guarded.getContext!('q', { context: forBob })).toEqual({ contextText: 'x' });
    });
  });

  describe('forgetUser', () => {
    it("refuses a direct write on agent.memory filed under a forgotten person or their linked session, and writes another person's", async () => {
      const { a } = await open({ compile: false });
      const memory = a.memory!;
      const scopeId = keyOf(alice);
      const trace = await memory.remember('Snapshot before erasure', { scope: 'conversation', scopeId });
      const snapshot = (await memory.readTrace(trace.id))!;
      const session = { kind: 'session' as const, id: 'linked' };
      await a.forgetUser!('alice', { linkedSessions: [session.id] });

      const page = { pageId: 'entities/canary', content: 'Refused canary page', contentHash: 'canary' };
      const writes = [
        () => memory.remember('Refused canary trace', { scope: 'conversation', scopeId, entities: ['Canary'] }),
        () => memory.writePageRow(scopeId, page),
        () => memory.reindexPageRow(keyOf(session), page.pageId, () => []),
        () => memory.restoreTrace(trace.id, snapshot),
      ];
      const refusals = lines('memory.write_refused').length;
      for (const write of writes) await expect(write()).rejects.toThrow(/forgotten/i);
      // One line a refused write, and nothing of any of them is kept.
      expect(lines('memory.write_refused').slice(refusals)).toMatchObject(writes.map(() => ({ reason: 'forgotten' })));
      expect(tracesOf(scopeId)).toEqual([]);
      expect(pagesOf(scopeId)).toEqual([]);
      expect(registryOf(scopeId)).toEqual([]);
      await expect(memory.remember('Other person', { scope: 'conversation', scopeId: keyOf(bob) })).resolves.toBeDefined();
    });

    it('refuses every direct write through a handle that lacks a tombstone key another handle wrote with, and its reapply needs the key', async () => {
      const { a: stale } = await open({ compile: false });
      await turn(stale, 'bob-session', bob.id, 'BOB-HISTORY-CANARY');
      const { a: rotated } = await open({
        compile: false,
        tombstoneKey: { current: 'k-new', previous: [SUITE_KEY] },
      });
      await rotated.forgetUser!(alice.id);
      const before = saidOf(keyOf(bob));
      expect(before).toHaveLength(2);

      // The stale handle cannot tell whom the new key's tombstones cover: it writes for nobody.
      for (const who of [alice, bob, { kind: 'session' as const, id: 'unrelated-session' }]) {
        await expect(
          stale.memory!.remember('Refused after rotation', { scope: 'conversation', scopeId: keyOf(who) }),
        ).rejects.toThrow(/forgotten/i);
      }
      // Its reapply names the missing key and deletes nothing of anyone.
      await expect(stale.applyTombstones!()).rejects.toMatchObject({ code: 'KEY_REQUIRED' });
      expect(saidOf(keyOf(bob))).toEqual(before);
      // The handle that holds both keys still writes for another person.
      await expect(
        rotated.memory!.remember('Allowed after rotation', { scope: 'conversation', scopeId: keyOf(bob) }),
      ).resolves.toBeDefined();
    });

    it("empties a handle's open session of a person another handle forgot at its next applyTombstones, though no row of theirs is left", async () => {
      const { a: kept, s } = await open({ compile: false });
      await turn(kept, 'alice-session', alice.id, 'My canary is HERON-HISTORY-9.');
      const { a: other } = await open({ compile: false });
      await other.forgetUser!(alice.id);
      expect(saidOf(keyOf(alice))).toEqual([]);

      // The store holds nothing of hers: the re-application deletes her again for the session the handle holds open.
      const reports = await kept.applyTombstones!();
      expect(reports).toHaveLength(1);
      expect(reports[0].parts[3]).toEqual({ part: 'sessions', reached: true, deleted: 1 });
      // Her next turn sends nothing of what she said before the deletion.
      const seen = s.seen.length;
      await kept.session('alice-session', { userId: alice.id }).send('Anything else?');
      expect(s.seen.length).toBeGreaterThan(seen);
      for (const call of s.seen.slice(seen)) expect(JSON.stringify(call.messages)).not.toContain('HERON-HISTORY-9');
      expect(saidOf(keyOf(alice))).toEqual([]);
      // The emptied session is left as it is from then on: a further re-application deletes nobody again.
      expect(await kept.applyTombstones!()).toEqual([]);
    });

    for (const how of ['send', 'stream'] as const) {
      it(`empties a handle's open session of a person another handle forgot before that session's next model call (${how}), with no applyTombstones`, async () => {
        const { a: kept, s } = await open({ compile: false });
        await turn(kept, 'alice-session', alice.id, 'My canary is HERON-TURN-5.');
        const { a: other } = await open({ compile: false });
        await other.forgetUser!(alice.id);

        // Her next turn on the handle that did not make the deletion sends nothing she said before it.
        const seen = s.seen.length;
        const session = kept.session('alice-session', { userId: alice.id });
        if (how === 'send') {
          await session.send('Anything else?');
        } else {
          const streamed = session.stream('Anything else?');
          const reader = streamed.textStream[Symbol.asyncIterator]();
          while (!(await reader.next()).done) {
            // Read to its end.
          }
          await streamed.text;
        }
        expect(s.seen.length).toBeGreaterThan(seen);
        for (const call of s.seen.slice(seen)) expect(JSON.stringify(call.messages)).not.toContain('HERON-TURN-5');
        // Nothing of hers is filed, and the session counts as emptied: a re-application deletes nobody again.
        expect(saidOf(keyOf(alice))).toEqual([]);
        expect(await kept.applyTombstones!()).toEqual([]);
        // Her turns after that keep the session's history from then on, the turn the check emptied it for included.
        const next = s.seen.length;
        await session.send('Still there?');
        expect(s.seen.length).toBeGreaterThan(next);
        for (const call of s.seen.slice(next)) expect(JSON.stringify(call.messages)).not.toContain('HERON-TURN-5');
        expect(s.seen.slice(next).some((call) => JSON.stringify(call.messages).includes('Anything else?'))).toBe(true);
      });
    }

    it('checks a session opened again under its id after close, whatever history the host gives it', async () => {
      const { a: kept, s } = await open({ compile: false });
      const first = kept.session('alice-session', { userId: alice.id });
      await turn(kept, 'alice-session', alice.id, 'My canary is HERON-REOPEN-7.');
      const saved = first.messages();
      const { a: other } = await open({ compile: false });
      await other.forgetUser!(alice.id);
      // Her next turn empties the session, which then counts as emptied.
      await first.send('Anything else?');
      await first.close();

      // The host opens the id again and restores what it saved before the deletion: the new opening is checked at its
      // first turn, and sends none of it.
      const again = kept.session('alice-session', { userId: alice.id });
      again.reseed(saved);
      const seen = s.seen.length;
      await again.send('Still there?');
      expect(s.seen.length).toBeGreaterThan(seen);
      for (const call of s.seen.slice(seen)) expect(JSON.stringify(call.messages)).not.toContain('HERON-REOPEN-7');
    });

    // The GMI runtime waits for a session's running turn before it empties the session.
    if (!('runtime' in runtime)) {
      it('checks a session opened again under its id after a close that came while a deletion waited for its turn', async () => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const { a, s } = await open({ compile: false }, [reply.text('A heron, lovely.'), reply.hold([], gate, reply.text('Noted, still.'))]);
        await turn(a, 'alice-session', alice.id, 'My canary is HERON-CLOSED-8.');
        const first = a.session('alice-session', { userId: alice.id });
        const saved = first.messages();
        // A turn of hers waits for the model while the same handle deletes her: the deletion empties the session's
        // messages at once, and waits for the turn before its GMI forgets her.
        const calls = s.seen.length;
        const running = first.send('And another thing.').catch(() => undefined);
        await vi.waitFor(() => expect(s.seen).toHaveLength(calls + 1));
        const forgetting = a.forgetUser!(alice.id);
        await vi.waitFor(() => expect(first.messages()).toEqual([]), { timeout: 4_000 });
        // The host closes the session meanwhile: the close stops the turn, and the deletion's emptying ends after it.
        const closing = first.close();
        release();
        await running;
        await closing;
        await forgetting;

        // The host opens the id again and restores what it saved before the deletion: the new opening is checked at
        // its first turn, and sends none of it.
        const again = a.session('alice-session', { userId: alice.id });
        again.reseed(saved);
        const seen = s.seen.length;
        await again.send('Still there?');
        expect(s.seen.length).toBeGreaterThan(seen);
        for (const call of s.seen.slice(seen)) expect(JSON.stringify(call.messages)).not.toContain('HERON-CLOSED-8');
      });
    }

    it('checks a session opened again with no user after an older handle of its id outlived the close', async () => {
      const { a: kept, s } = await open({ compile: false });
      const first = kept.session('visitor-9', { userId: alice.id });
      // A second handle of the same opening, which the host never closes.
      const older = kept.session('visitor-9', { userId: alice.id });
      await first.send('My canary is HERON-STALE-6.');
      const saved = first.messages();
      await first.close();
      // The host opens the id again with no user, gives it what it saved, and another handle forgets the session.
      const again = kept.session('visitor-9');
      again.reseed(saved);
      const { a: other } = await open({ compile: false });
      await other.forgetUser!('bob', { linkedSessions: ['visitor-9'] });

      const seen = s.seen.length;
      await again.send('Still there?');
      expect(s.seen.length).toBeGreaterThan(seen);
      for (const call of s.seen.slice(seen)) expect(JSON.stringify(call.messages)).not.toContain('HERON-STALE-6');
      expect(older.id).toBe('visitor-9');
    });

    // The legacy runtime hands out a handle of its own for each session(id) call over one opening's history.
    if ('runtime' in runtime) {
      it("empties a surviving handle's history of a closed opening at its turn, once its person is forgotten", async () => {
        const { a: kept, s } = await open({ compile: false });
        const first = kept.session('shared-1', { userId: alice.id });
        const surviving = kept.session('shared-1', { userId: alice.id });
        await first.send('Hello.');
        await first.close();
        // The surviving handle goes on over the closed opening's history after the close.
        await surviving.send('My canary is HERON-AFTER-7.');
        const { a: other } = await open({ compile: false });
        await other.forgetUser!(alice.id);

        const seen = s.seen.length;
        await surviving.send('Anything else?');
        expect(s.seen.length).toBeGreaterThan(seen);
        for (const call of s.seen.slice(seen)) expect(JSON.stringify(call.messages)).not.toContain('HERON-AFTER-7');
        // Emptied once: its next turn keeps the turn that found the deletion.
        const next = s.seen.length;
        await surviving.send('Still there?');
        expect(s.seen.slice(next).some((call) => JSON.stringify(call.messages).includes('Anything else?'))).toBe(true);
      });

      it("leaves a newer opening of a session id as it is when a surviving handle of a closed opening finds its person forgotten", async () => {
        const { a: kept, s } = await open({ compile: false });
        const first = kept.session('shared-2', { userId: alice.id });
        const surviving = kept.session('shared-2', { userId: alice.id });
        await first.send('My canary is HERON-OLD-2.');
        await first.close();
        // The id is opened again for another person, with history of his own.
        const his = kept.session('shared-2', { userId: bob.id });
        await his.send('My canary is WREN-NEW-3.');
        const { a: other } = await open({ compile: false });
        await other.forgetUser!(alice.id);

        // Her surviving handle's turn finds her forgotten: his opening keeps its history.
        await surviving.send('Anything else?');
        const seen = s.seen.length;
        await his.send('Still there?');
        expect(s.seen.slice(seen).some((call) => JSON.stringify(call.messages).includes('WREN-NEW-3'))).toBe(true);
      });
    }

    it("keeps a session's history, and files nothing of its turn, when the ledger holds a tombstone key the handle was not given", async () => {
      const { a: stale, s } = await open({ compile: false });
      await turn(stale, 'bob-session', bob.id, 'My canary is KITE-KEPT-3.');
      const filed = saidOf(keyOf(bob));
      const { a: rotated } = await open({
        compile: false,
        tombstoneKey: { current: 'k-new', previous: [SUITE_KEY] },
      });
      await rotated.forgetUser!(alice.id);

      // The stale handle cannot tell whom the new key's tombstones cover: Bob's session is not cleared, and nothing of
      // the turn is filed.
      const seen = s.seen.length;
      await stale.session('bob-session', { userId: bob.id }).send('What was my canary?');
      expect(s.seen.length).toBeGreaterThan(seen);
      expect(s.seen.slice(seen).some((call) => JSON.stringify(call.messages).includes('KITE-KEPT-3'))).toBe(true);
      expect(saidOf(keyOf(bob))).toEqual(filed);
      expect(lines('memory.write_refused')).toContainEqual(expect.objectContaining({ reason: 'forgotten' }));
    });

    it("leaves a session a deletion emptied as it is at the next applyTombstones, and empties the person's session opened after it", async () => {
      const { a: kept, s } = await open({ compile: false });
      await turn(kept, 'alice-first', alice.id, 'My canary is HERON-FIRST-9.');
      const { a: other } = await open({ compile: false });
      await other.forgetUser!(alice.id);
      // The re-application empties her first session.
      const first = await kept.applyTombstones!();
      expect(first).toHaveLength(1);
      expect(first[0].parts[3]).toEqual({ part: 'sessions', reached: true, deleted: 1 });
      // She goes on in that session after the deletion, and a second session of hers is opened and has no turn yet
      // (a turn would find her forgotten and empty it at once).
      await kept.session('alice-first', { userId: alice.id }).send('Now it is KESTREL-AFTER-2.');
      kept.session('alice-second', { userId: alice.id });

      // The second session makes her live again: the re-application empties it, and it alone.
      const again = await kept.applyTombstones!();
      expect(again).toHaveLength(1);
      expect(again[0].parts[3]).toEqual({ part: 'sessions', reached: true, deleted: 1 });
      const seen = s.seen.length;
      await kept.session('alice-first', { userId: alice.id }).send('Anything else?');
      const firstSent = JSON.stringify(s.seen.slice(seen).map((call) => call.messages));
      expect(firstSent).toContain('KESTREL-AFTER-2');
      expect(firstSent).not.toContain('HERON-FIRST-9');
    });

    // The GMI runtime (no runtime set) empties a session through its GMI.
    if (!('runtime' in runtime)) {
      it("marks a session a deletion emptied when another session of the person could not be emptied, so the next applyTombstones empties only that one", async () => {
        const { a } = await open({ compile: false });
        await turn(a, 'alice-one', alice.id, 'My canary is ONE-1.');
        await turn(a, 'alice-two', alice.id, 'My canary is TWO-2.');
        // One of her two sessions cannot be emptied by the deletion.
        const failing = vi.spyOn(GMI.prototype, 'forgetPerson').mockRejectedValueOnce(new Error('the session could not be emptied'));
        const report = await a.forgetUser!(alice.id);
        failing.mockRestore();
        expect(report.parts[3]).toMatchObject({ part: 'sessions', reached: false });
        // With no turn meanwhile (a turn would empty its own session first), the re-application empties the session
        // the deletion could not, and leaves the one it emptied.
        const again = await a.applyTombstones!();
        expect(again).toHaveLength(1);
        expect(again[0].parts[3]).toEqual({ part: 'sessions', reached: true, deleted: 1 });
      });
    }

    it('keeps the trace a key already held when a direct write of the same words cannot read the ledger after it', async () => {
      const { a } = await open({ compile: false });
      const memory = a.memory!;
      const scopeId = keyOf(alice);
      const first = await memory.remember('Kept words', { scope: 'conversation', scopeId });
      const ledger = memory.forgotten!;
      const read = ledger.isForgotten.bind(ledger);
      let reads = 0;
      // The read before the write answers; the read after it fails.
      vi.spyOn(ledger, 'isForgotten').mockImplementation(async (who) => {
        reads += 1;
        if (reads === 2) throw new Error('the ledger went away');
        return read(who);
      });
      await expect(memory.remember('Kept words', { scope: 'conversation', scopeId })).rejects.toThrow('the ledger went away');
      // The write stored nothing new, so nothing is taken back: the trace the key held is still there.
      expect(saidOf(scopeId).map((trace) => trace.id)).toEqual([first.id]);
      expect(registryOf(scopeId)).toHaveLength(1);
    });

    it("takes back only the new trace when a direct write cannot read the ledger after it, and keeps the key's earlier traces", async () => {
      const { a } = await open({ compile: false });
      const memory = a.memory!;
      const scopeId = keyOf(alice);
      const earlier = await memory.remember('Earlier words', { scope: 'conversation', scopeId });
      const ledger = memory.forgotten!;
      const read = ledger.isForgotten.bind(ledger);
      let reads = 0;
      // The read before the write answers; the read after it fails.
      vi.spyOn(ledger, 'isForgotten').mockImplementation(async (who) => {
        reads += 1;
        if (reads === 2) throw new Error('the ledger went away');
        return read(who);
      });
      await expect(memory.remember('New words', { scope: 'conversation', scopeId })).rejects.toThrow('the ledger went away');
      // The new trace is taken back; the trace the key held before it, and the key's registry row, stay.
      expect(saidOf(scopeId).map((trace) => trace.id)).toEqual([earlier.id]);
      expect(registryOf(scopeId)).toHaveLength(1);
    });

    it('checks a direct write that work started inside a guarded write makes after that write has settled', async () => {
      const { a } = await open({ compile: false });
      const memory = a.memory!;
      const scopeId = keyOf(alice);
      let resume: () => void = () => undefined;
      const resumed = new Promise<void>((resolve) => {
        resume = resolve;
      });
      let late: Promise<unknown> = Promise.resolve();
      const first = await guardedWrite(
        memory.forgotten!,
        alice,
        async () => {
          // Work the write starts and does not wait for: it writes again once the person has been forgotten.
          late = (async () => {
            await resumed;
            return memory.remember('Written after the deletion', { scope: 'conversation', scopeId });
          })();
          return memory.remember('Written before the deletion', { scope: 'conversation', scopeId });
        },
        async (trace) => {
          await memory.deleteTraces([trace.id]);
        },
      );
      expect(first.status).toBe('written');
      await a.forgetUser!('alice');
      resume();
      await expect(late).rejects.toThrow(/forgotten/i);
      expect(saidOf(scopeId)).toEqual([]);
    });

    it("checks a direct write made inside a guarded write of the same person against another ledger with its own ledger", async () => {
      const { a } = await open({ compile: false });
      const memory = a.memory!;
      const scopeId = keyOf(alice);
      await a.forgetUser!('alice');
      // A guarded write of hers checked against a ledger that holds no tombstone of hers: another agent's, say.
      const elsewhere = { isForgotten: async () => false };
      const written = guardedWrite(
        elsewhere,
        alice,
        () => memory.remember('Written through another ledger', { scope: 'conversation', scopeId }),
        async () => undefined,
      );
      // This agent's ledger holds her tombstone: its guard checks the write and refuses it.
      await expect(written).rejects.toThrow(/forgotten/i);
      expect(tracesOf(scopeId)).toEqual([]);
    });

    it('deletes one user for good and leaves the other', async () => {
      // Unkeyed tombstones: a ledger that already holds one lets a second user in with no key.
      const { a } = await open({ tombstoneKey: undefined });
      expect((await a.forgetUser!('nobody-yet')).complete).toBe(true);
      events.length = 0;
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await turn(a, 's2', 'bob', 'My canary is WREN-2.');
      const said = tracesOf(keyOf(alice)).find((trace) => trace.content === 'My canary is LARK-7.')!;
      const replied = tracesOf(keyOf(alice)).find((trace) => trace.id !== said.id)!;
      await plantDocument(a, said.id);
      await brainOf(a).run('UPDATE memory_traces SET deleted = 1 WHERE id = ?', [replied.id]);
      await a.memory!.compileWiki();
      expect(pagesOf(keyOf(alice))).toHaveLength(1);
      expect(pagesOf(keyOf(bob))).toHaveLength(1);
      const ofBob = tracesOf(keyOf(bob));

      const report = await a.forgetUser!('alice');

      // The bytes of what she said are in neither file of the store, with the store still open.
      expect(fs.readFileSync(storeFile()).includes('LARK-7')).toBe(false);
      const log = `${storeFile()}-wal`;
      expect(fs.existsSync(log) && fs.readFileSync(log).includes('LARK-7')).toBe(false);

      expect(tracesOf(keyOf(alice))).toEqual([]);
      expect(rows(storeFile(), "SELECT id FROM memory_traces WHERE content LIKE '%LARK-7%'")).toEqual([]);
      expect(rows(storeFile(), 'SELECT id FROM document_chunks')).toEqual([]);
      expect(rows(storeFile(), 'SELECT id FROM documents')).toEqual([]);
      expect(pagesOf(keyOf(alice))).toEqual([]);
      expect(registryOf(keyOf(alice))).toEqual([]);
      expect(await a.memory!.recall('canary', { scope: 'conversation', scopeId: keyOf(alice) })).toEqual([]);

      expect(tracesOf(keyOf(bob))).toEqual(ofBob);
      expect(pagesOf(keyOf(bob))).toHaveLength(1);
      const recalled = await a.memory!.recall('canary', { scope: 'conversation', scopeId: keyOf(bob) });
      expect(recalled.some(({ trace }) => trace.content.includes('WREN-2'))).toBe(true);

      expect(report.tombstone).toEqual({ form: 'unkeyed', written: true });
      expect(report.pages).toEqual({ deleted: 1, failed: [] });
      const store = (name: string) => report.stores.find((entry) => entry.store === name);
      expect(store('conversation memory')).toMatchObject({ reached: true });
      expect((store('conversation memory') as { deleted: number }).deleted).toBeGreaterThanOrEqual(2);
      expect(store('traces that name the user under other scopes')).toMatchObject({ reached: true });
      expect(store('vector index')).toMatchObject({ reached: true });
      expect(store('write-ahead log')).toMatchObject({ reached: true });
      expect(store('learning store')).toMatchObject({ reached: false });
      expect(store("a conversation's own history")).toMatchObject({ reached: false });
      expect(store('session history in this process')).toEqual({ store: 'session history in this process', reached: true, deleted: 1 });
      expect(a.session('s1', { userId: 'alice' }).messages()).toEqual([]);
      expect(a.session('s2', { userId: 'bob' }).messages().length).toBeGreaterThanOrEqual(2);
      expect(report.pendingAtDeadline).toBe(0);
      expect(report.complete).toBe(true);
      expect(JSON.stringify(report)).not.toContain('alice');
      expect(JSON.stringify(report)).not.toContain('LARK-7');

      const done = lines('memory.forget_done');
      expect(done).toHaveLength(1);
      expect(done[0]).toMatchObject({ complete: 'yes', pages: 1, pagesFailed: 0, pendingAtDeadline: 0 });
      expect(JSON.stringify(events)).not.toContain('alice');
      expect(JSON.stringify(events)).not.toContain('LARK-7');
    });

    it('keeps the user deleted, and writes no second tombstone', async () => {
      const { a } = await open();
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      expect((await a.forgetUser!('alice')).complete).toBe(true);
      await a.session('s3', { userId: 'alice' }).send('I am back.');
      await a.close();
      expect(tracesOf(keyOf(alice))).toEqual([]);
      expect(rows(storeFile(), "SELECT id FROM memory_traces WHERE content LIKE '%I am back%'")).toEqual([]);

      const { a: again } = await open();
      const report = await again.forgetUser!('alice');
      expect(report.tombstone.written).toBe(false);
      expect(report.complete).toBe(true);
    });

    it('waits for the writes in flight', async () => {
      const { a } = await open();
      slowWrites(a.memory!, 100);
      await a.session('s1', { userId: 'alice' }).send('My canary is LARK-7.');
      const report = await a.forgetUser!('alice');
      expect(report.drained).toBeGreaterThanOrEqual(1);
      expect(report.pendingAtDeadline).toBe(0);
      expect(report.complete).toBe(true);
      await a.close();
      expect(tracesOf(keyOf(alice))).toEqual([]);
      expect(registryOf(keyOf(alice))).toEqual([]);
    });

    it('goes on past the deadline, says so, and the late write is taken back', async () => {
      const { a } = await open({ pendingWritesTimeoutMs: 50 });
      slowWrites(a.memory!, 400);
      await a.session('s1', { userId: 'alice' }).send('My canary is LARK-7.');
      const report = await a.forgetUser!('alice');
      expect(report.pendingAtDeadline).toBeGreaterThanOrEqual(1);
      expect(report.complete).toBe(false);
      expect(lines('memory.forget_done')[0]).toMatchObject({ complete: 'no' });

      // The write that was running lands after the tombstone and is taken back; the reply's write is refused.
      await vi.waitFor(() => expect(lines('memory.write_refused')).toHaveLength(2), { timeout: 4_000 });
      for (const line of lines('memory.write_refused')) expect(line).toMatchObject({ reason: 'forgotten' });
      expect(tracesOf(keyOf(alice))).toEqual([]);
      expect(registryOf(keyOf(alice))).toEqual([]);
    });

    it('reports a vector index it could not rewrite', async () => {
      const { a } = await open();
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      vi.spyOn(a.memory!, 'rebuildVectorIndex').mockRejectedValueOnce(new Error('disk full'));
      const report = await a.forgetUser!('alice');
      expect(report.stores).toContainEqual({ store: 'vector index', reached: false, reason: 'disk full' });
      expect(report.complete).toBe(false);
      expect(tracesOf(keyOf(alice))).toEqual([]);
    });

    it('reports a full-text index it could not rebuild, and rebuilds it at the next applyTombstones()', async () => {
      const { a } = await open();
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      // The index's own rows, read without the traces: a word stays in them until the index is rebuilt.
      const indexed = () =>
        rows<{ rowid: number }>(storeFile(), "SELECT rowid FROM memory_traces_fts WHERE memory_traces_fts MATCH 'lark'").length;
      expect(indexed()).toBeGreaterThan(0);
      const rebuild = vi.spyOn(brainOf(a), 'fullTextRebuild').mockImplementation(() => {
        throw new Error('disk full');
      });
      const report = await a.forgetUser!('alice');
      expect(report.stores).toContainEqual({ store: 'full-text index', reached: false, reason: 'disk full' });
      expect(report.complete).toBe(false);
      expect(tracesOf(keyOf(alice))).toEqual([]);
      expect(indexed()).toBeGreaterThan(0);

      rebuild.mockRestore();
      await a.applyTombstones!();
      expect(indexed()).toBe(0);
    });

    it('rewrites at the next applyTombstones() the vector index a deletion could not', async () => {
      const { a } = await open();
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      const rewrite = vi.spyOn(a.memory!, 'rebuildVectorIndex').mockRejectedValueOnce(new Error('disk full'));
      expect((await a.forgetUser!('alice')).complete).toBe(false);

      // The store holds nothing of her to delete again; the rewrite her deletion left is still run.
      expect(await a.applyTombstones!()).toEqual([]);
      expect(rewrite).toHaveBeenCalledTimes(2);
    });

    it('keeps a user and an anonymous session of one id apart, and deletes the sessions the host links', async () => {
      const { a } = await open();
      const sessionBob = { kind: 'session' as const, id: 'bob' };
      const visitor = { kind: 'session' as const, id: 's1' };
      await turn(a, 's-user', 'bob', 'user words');
      await turn(a, 'bob', undefined, 'session words');
      await turn(a, 's1', undefined, 'visitor words');

      await a.forgetUser!('bob');
      expect(tracesOf(keyOf(bob))).toEqual([]);
      expect(tracesOf(keyOf(sessionBob))).toHaveLength(2);
      expect(tracesOf(keyOf(visitor))).toHaveLength(2);

      const report = await a.forgetUser!('bob', { linkedSessions: ['s1'] });
      expect(tracesOf(keyOf(visitor))).toEqual([]);
      expect(tracesOf(keyOf(sessionBob))).toHaveLength(2);
      expect(await a.memory!.isForgotten(visitor)).toBe(true);
      expect(await a.memory!.isForgotten(sessionBob)).toBe(false);
      expect(report.stores).toContainEqual(expect.objectContaining({ store: 'conversation memory (linked session)', reached: true }));
      expect(report.complete).toBe(true);
      expect(lines('memory.forget_done')).toHaveLength(3);
    });

    /** Makes the ledger table of `file` refuse a row of `hash`, until the returned function lifts it. */
    const refuseRow = (file: string, hash: string): (() => void) => {
      const db = new Database(file);
      try {
        db.exec(
          `CREATE TRIGGER refuse_row BEFORE INSERT ON agentos_learning_forgotten WHEN NEW.hash = '${hash}' BEGIN SELECT RAISE(ABORT, 'refused'); END`,
        );
      } finally {
        db.close();
      }
      return () => {
        const again = new Database(file);
        try {
          again.exec('DROP TRIGGER refuse_row');
        } finally {
          again.close();
        }
      };
    };

    it("writes a person's tombstone and her linked session's in one write to the copy: a copy that refuses one leaves neither, and deletes nothing", async () => {
      const { a } = await open({ compile: false });
      const visitor = { kind: 'session' as const, id: 'visitor-1' };
      await turn(a, 'alice-session', alice.id, 'My canary is LARK-LINK-1.');
      await turn(a, 'visitor-1', undefined, 'My canary is WREN-LINK-2.');
      const herWords = saidOf(keyOf(alice));
      const visitorWords = saidOf(keyOf(visitor));
      // The copy refuses the session's tombstone.
      const lift = refuseRow(copyFile(), await ForgottenLedger.hash('', visitor, SUITE_KEY));

      await expect(a.forgetUser!(alice.id, { linkedSessions: ['visitor-1'] })).rejects.toThrow();
      // The copy took neither tombstone, so the deletion deleted nothing of either of them.
      expect(await a.memory!.isForgotten(alice)).toBe(false);
      expect(await a.memory!.isForgotten(visitor)).toBe(false);
      expect(saidOf(keyOf(alice))).toEqual(herWords);
      expect(saidOf(keyOf(visitor))).toEqual(visitorWords);

      // Made again once the copy takes it, the deletion deletes both.
      lift();
      const report = await a.forgetUser!(alice.id, { linkedSessions: ['visitor-1'] });
      expect(report.tombstone).toEqual({ form: 'keyed', written: true });
      expect(saidOf(keyOf(alice))).toEqual([]);
      expect(saidOf(keyOf(visitor))).toEqual([]);
    });

    it('leaves a person and her linked session both forgotten when the store refuses their tombstones after the copy took them, and the next applyTombstones deletes both with no link kept', async () => {
      const { a } = await open({ compile: false });
      const visitor = { kind: 'session' as const, id: 'visitor-2' };
      await turn(a, 'alice-session', alice.id, 'My canary is LARK-LINK-3.');
      await turn(a, 'visitor-2', undefined, 'My canary is WREN-LINK-4.');
      // The store refuses the session's tombstone once the copy has committed both.
      const lift = refuseRow(storeFile(), await ForgottenLedger.hash('', visitor, SUITE_KEY));

      await expect(a.forgetUser!(alice.id, { linkedSessions: ['visitor-2'] })).rejects.toThrow();
      // The copy holds both: each is forgotten, and none of their writes is filed from now on.
      expect(await a.memory!.isForgotten(alice)).toBe(true);
      expect(await a.memory!.isForgotten(visitor)).toBe(true);

      // The re-application brings the store up to date from the copy and deletes what each still holds, found by the
      // subject alone: the call that named the link is gone.
      lift();
      const reports = await a.applyTombstones!();
      expect(reports.length).toBeGreaterThanOrEqual(2);
      expect(saidOf(keyOf(alice))).toEqual([]);
      expect(saidOf(keyOf(visitor))).toEqual([]);
    });

    it("drops a person's correction the copy keeps under another agent's key in the tombstones' own write", async () => {
      const { a } = await open({ compile: false });
      await turn(a, 'alice-session', alice.id, 'My canary is LARK-KEPT-1.');
      const ledger = a.memory!.forgotten!;
      const otherKey = conversationScopeKey('other-agent', alice);
      await ledger.keepCorrection({ traceId: 'trace-other-1', scopeId: otherKey, text: 'A correction kept elsewhere.', createdAt: Date.now() });
      // A read of the kept corrections made before the tombstones' write does not see it, as when it is filed meanwhile.
      const scan = vi.spyOn(ledger, 'keptCorrections').mockResolvedValue([]);
      await a.forgetUser!(alice.id);
      scan.mockRestore();
      expect((await ledger.keptCorrections()).map((row) => row.scopeId)).not.toContain(otherKey);
    });

    it('refuses a blank user id before it forgets any linked session, when the agent runs a learning layer', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { a } = await open({ runtime: 'gmi', learning: true });
      const visitor = { kind: 'session' as const, id: 'visitor-blank' };
      await expect(a.forgetUser!('   ', { linkedSessions: ['visitor-blank'] })).rejects.toThrow('non-blank');
      expect(await a.memory!.isForgotten(visitor)).toBe(false);
    });

    it("opens a second person's session on the same handle after an unkeyed deletion the store refused once the copy took it", async () => {
      const { a } = await open({ compile: false, tombstoneKey: undefined });
      const visitor = { kind: 'session' as const, id: 'visitor-unkeyed' };
      await turn(a, 'alice-session', alice.id, 'My canary is LARK-UNKEYED-1.');
      const lift = refuseRow(storeFile(), await ForgottenLedger.hash('', visitor));
      await expect(a.forgetUser!(alice.id, { linkedSessions: ['visitor-unkeyed'] })).rejects.toThrow();
      lift();
      // The copy holds unkeyed tombstones now: a second person needs no tombstone key on this handle.
      expect(() => a.session('bob-session', { userId: bob.id })).not.toThrow();
    });

    if ('runtime' in runtime) {
      it("does not wait past the deadline for a linked session's write that started after the set's wait", async () => {
        const { a } = await open({ compile: false });
        const ledger = a.memory!.forgotten!;
        const visitorKey = keyOf({ kind: 'session', id: 'visitor-late' });
        // The visitor's writes wait for the gate; every other write runs.
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let held = 0;
        const remember = a.memory!.remember.bind(a.memory!);
        vi.spyOn(a.memory!, 'remember').mockImplementation(async (...args: Parameters<typeof remember>) => {
          if (args[1]?.scopeId === visitorKey) {
            held += 1;
            await gate;
          }
          return remember(...args);
        });
        // The visitor's turn starts once the set has waited, before its tombstones are written, and its write is held.
        const together = ledger.markForgottenTogether.bind(ledger);
        let visitorTurn: Promise<unknown> | undefined;
        vi.spyOn(ledger, 'markForgottenTogether').mockImplementation(async (...args: Parameters<typeof together>) => {
          visitorTurn = a.session('visitor-late').send('My canary is WREN-LATE-9.').catch(() => undefined);
          await vi.waitFor(() => expect(held).toBeGreaterThan(0), { timeout: 4_000 });
          return together(...args);
        });

        const report = await a.forgetUser!(alice.id, { linkedSessions: ['visitor-late'] });
        // The deletion did not wait for the held write: it says a write was still running.
        expect(report.pendingAtDeadline).toBeGreaterThanOrEqual(1);
        expect(report.complete).toBe(false);
        // The write lands after the tombstone, and is taken back.
        release();
        await visitorTurn;
        await vi.waitFor(() => expect(saidOf(visitorKey)).toEqual([]), { timeout: 4_000 });
      });
    }

    it('a compile and a deletion started together leave no page', async () => {
      const { a } = await open();
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await Promise.all([a.memory!.compileWiki(), a.forgetUser!('alice')]);
      expect(pagesOf(keyOf(alice))).toEqual([]);
      expect(tracesOf(keyOf(alice))).toEqual([]);
    });

    it('refuses an empty user id and deletes nothing', async () => {
      const { a } = await open();
      await turn(a, 's1', 'bob', 'I like tea.');
      await expect(a.forgetUser!('')).rejects.toThrow(TypeError);
      await expect(a.forgetUser!('bob', { linkedSessions: [''] })).rejects.toThrow(TypeError);
      expect(tracesOf(keyOf(bob))).toHaveLength(2);
      expect(await a.memory!.isForgotten(bob)).toBe(false);
    });

    it('shares one ledger with the learning layer', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { a } = await open({ runtime: 'gmi', learning: true });
      await a.learning!.forgetUser!('alice');
      await a.session('s1', { userId: 'alice' }).send('My canary is LARK-7.');
      await a.close();
      expect(tracesOf(keyOf(alice))).toEqual([]);
      expect(lines('memory.write_refused').some((line) => line.reason === 'forgotten')).toBe(true);

      const { a: again } = await open({ runtime: 'gmi', learning: true });
      await turn(again, 's2', 'bob', 'My canary is WREN-2.');
      const report = await again.forgetUser!('bob');
      expect(report.stores).toContainEqual(expect.objectContaining({ store: 'learning store', reached: true }));
      // The session the handle holds open for him is emptied.
      expect(report.stores).toContainEqual({ store: 'session history in this process', reached: true, deleted: 1 });
      expect(report.parts[3]).toEqual({ part: 'sessions', reached: true, deleted: 1 });
      expect(tracesOf(keyOf(bob))).toEqual([]);
    });

    it('keeps the session history when the tombstone cannot be written, and clears it on the retry', async () => {
      const { a } = await open();
      const session = a.session('s1', { userId: 'alice' });
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      const held = session.messages().length;
      expect(held).toBeGreaterThan(0);
      vi.spyOn(a.memory!.forgotten!, 'markForgottenTogether').mockRejectedValueOnce(new Error('the copy cannot be written'));

      await expect(a.forgetUser!('alice')).rejects.toThrow('the copy cannot be written');

      // Nothing is deleted without the tombstone, the history this process holds included.
      expect(session.messages()).toHaveLength(held);
      expect((await a.forgetUser!('alice')).complete).toBe(true);
      expect(session.messages()).toEqual([]);
    });

    it("deletes again a forgotten learner's rows that no session or head row names", async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { a } = await open({ runtime: 'gmi', learning: true });
      expect((await a.forgetUser!('alice')).stores).toContainEqual(expect.objectContaining({ store: 'learning store', reached: true }));
      // A restore put back a trait row of hers, and no other row of her learning.
      const db = new Database(storeFile());
      try {
        db.exec(LEARNING_SCHEMA_DDL);
        db.prepare(
          'INSERT INTO agentos_learning_traits (namespace, agent_key, user_id, persona_id, state, version, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run('', 'aria-1', 'alice', 'p', '{}', 1, new Date().toISOString());
      } finally {
        db.close();
      }

      const reports = await a.applyTombstones!();

      // The one row led back to her: her deletion ran again, the learning layer's own with it. The row sits in the soul's
      // file, outside the layer's own store, so it is not the layer's to delete.
      expect(reports).toHaveLength(1);
      expect(reports[0]!.stores).toContainEqual(expect.objectContaining({ store: 'learning store', reached: true }));
    });

    it('refuses an id no key can be built from before it deletes anything', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { a } = await open({ runtime: 'gmi', learning: true });

      await expect(a.forgetUser!('a\u0000b')).rejects.toThrow(TypeError);
      await expect(a.forgetUser!('alice', { linkedSessions: ['s\uD800'] })).rejects.toThrow(TypeError);
      await expect(a.learning!.forgetUser!('a\u0000b')).rejects.toThrow(TypeError);

      // Neither the learning layer nor the store was reached, and no tombstone was written: the layer writes its
      // tombstone to the store's ledger.
      expect(lines('memory.forget_done')).toEqual([]);
      expect(await a.memory!.isForgotten(alice)).toBe(false);
    });

    it('names legacy memory it did not reach until the host deletes it', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const oldFile = path.join(dir, 'memory', 'concepts', 'old.md');
      const old = '---\nid: concepts/old\ntype: concept\nsummary: Old notes.\nsources:\n  - t-old\n---\nThe heron lives by the weir.\n';
      fs.mkdirSync(path.dirname(oldFile), { recursive: true });
      fs.writeFileSync(oldFile, old);
      const { a } = await open();
      await a.memory!.remember('old shared words', { type: 'episodic', scope: 'persona', scopeId: 'aria-1' });
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');

      const report = await a.forgetUser!('alice');
      expect(report.stores).toContainEqual({ store: 'legacy memory under the agent scope', reached: false, reason: 'unattributed' });
      expect(report.complete).toBe(false);
      expect(rows(storeFile(), "SELECT content FROM memory_traces WHERE scope = 'persona'")).toEqual([{ content: 'old shared words' }]);
      expect(fs.readFileSync(oldFile, 'utf8')).toBe(old);

      await a.memory!.deleteScope('persona', 'aria-1');
      fs.rmSync(oldFile);
      const again = await a.forgetUser!('alice');
      expect(again.complete).toBe(true);
      expect(again.stores.some((entry) => entry.store.startsWith('legacy memory'))).toBe(false);
    });

    /** What bob said on alice's conversation, filed by the host under her key and naming him. */
    const fileBobOnAlice = (a: SouledAgent) =>
      a.memory!.remember('Bob says his canary is WREN-2.', {
        type: 'episodic',
        scope: 'conversation',
        scopeId: keyOf(alice),
        metadata: { turnUserId: 'bob' },
      });

    it("deletes another user's page built from what the user said there, and the next compile builds it again without it", async () => {
      const { a, s } = await open({}, [
        reply.text('A canary, lovely.'),
        reply.text('Alice keeps a canary named LARK-7; Bob keeps one named WREN-2.'),
        reply.text('Alice keeps a canary named LARK-7.'),
      ]);
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      const said = await fileBobOnAlice(a);
      const ofAlice = saidOf(keyOf(alice))
        .filter((trace) => trace.id !== said.id)
        .map((trace) => trace.id);
      await a.memory!.compileWiki();
      expect(pagesOf(keyOf(alice))).toHaveLength(1);

      const report = await a.forgetUser!('bob');

      // Neither what bob said nor the page that says it again is left: not the page's row, not its chunks.
      expect(rows(storeFile(), "SELECT id FROM memory_traces WHERE content LIKE '%WREN-2%'")).toEqual([]);
      expect(rows(storeFile(), "SELECT page_id FROM memory_pages WHERE content LIKE '%WREN-2%'")).toEqual([]);
      expect(pagesOf(keyOf(alice))).toEqual([]);
      expect(saidOf(keyOf(alice)).map((trace) => trace.id)).toEqual(ofAlice);
      expect(report.pages).toEqual({ deleted: 1, failed: [] });
      expect(report.complete).toBe(true);
      expect(JSON.stringify(report)).not.toContain('alice');

      // The next compile builds her page again from her own traces alone.
      const calls = s.seen.length;
      await a.memory!.compileWiki();
      expect(s.seen).toHaveLength(calls + 1);
      const merge = JSON.stringify(s.seen.at(-1)!.messages);
      expect(merge).toContain('LARK-7');
      expect(merge).not.toContain('WREN-2');
      expect(pagesOf(keyOf(alice))).toHaveLength(1);
    });

    it("keeps what the user said on another user's session while a page built from it is left, and the deletion made again takes both", async () => {
      const { a } = await open({}, [reply.text('A canary, lovely.'), reply.text('Bob keeps a canary named WREN-2.')]);
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await fileBobOnAlice(a);
      await a.memory!.compileWiki();
      vi.spyOn(UserWikiStore.prototype, 'deletePage').mockRejectedValueOnce(new Error('disk I/O error'));

      const first = await a.forgetUser!('bob');
      expect(first.pages.failed).toEqual([{ id: dailyPage(), reason: expect.any(String) }]);
      expect(first.complete).toBe(false);
      // What he said stays while the page is left, so the deletion made again finds the page by it.
      expect(rows(storeFile(), "SELECT id FROM memory_traces WHERE content = 'Bob says his canary is WREN-2.'")).toHaveLength(1);

      const again = await a.forgetUser!('bob');
      expect(again.pages).toEqual({ deleted: 1, failed: [] });
      expect(again.complete).toBe(true);
      expect(rows(storeFile(), "SELECT id FROM memory_traces WHERE content LIKE '%WREN-2%'")).toEqual([]);
      expect(pagesOf(keyOf(alice))).toEqual([]);
    });

    it("leaves no page another user's compile makes from what the user said while the deletion runs", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { a, s } = await open({}, [
        reply.text('A canary, lovely.'),
        reply.hold([], gate, reply.text('Alice keeps a canary named LARK-7; Bob keeps one named WREN-2.')),
      ]);
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await fileBobOnAlice(a);
      const calls = s.seen.length;
      const compiling = a.memory!.compileWiki();
      // Her compile has read what he said and waits for the model.
      await vi.waitFor(() => expect(s.seen).toHaveLength(calls + 1));

      const forgetting = a.forgetUser!('bob');
      // The deletion lists her pages and deletes what he said before her compile writes its page: the model answers
      // once his trace is gone from the store.
      await vi.waitFor(() => expect(rows(storeFile(), "SELECT id FROM memory_traces WHERE content LIKE '%WREN-2%'")).toEqual([]), {
        timeout: 10_000,
      });
      release();
      await compiling;
      const report = await forgetting;

      expect(rows(storeFile(), "SELECT page_id FROM memory_pages WHERE content LIKE '%WREN-2%'")).toEqual([]);
      expect(rows(storeFile(), "SELECT id FROM memory_traces WHERE content LIKE '%WREN-2%'")).toEqual([]);
      // Her compile's page lists what he said, which the deletion removed while the model ran: the page is not written,
      // so the deletion has no page of hers to delete.
      expect(lines('memory.compile_skipped')).toContainEqual(expect.objectContaining({ reason: 'sources_gone' }));
      expect(report.pages).toEqual({ deleted: 0, failed: [] });
      expect(report.complete).toBe(true);
    });
  });

  describe('tombstones after a restore', () => {
    /** Puts a copy of the store's file back in its place, as a restore does; every agent on the folder is closed first. */
    function swapStore(from: string): void {
      fs.copyFileSync(from, storeFile());
      for (const suffix of ['-wal', '-shm']) fs.rmSync(`${storeFile()}${suffix}`, { force: true });
    }
    const ledgerRows = () => rows<{ hash: string }>(storeFile(), 'SELECT hash FROM agentos_learning_forgotten').map((row) => row.hash);
    /** The state mark a ledger file holds, as the number it is. */
    const stateIn = (file: string): bigint =>
      BigInt(`0x${rows<{ forgotten_at: string }>(file, "SELECT forgotten_at FROM agentos_learning_forgotten WHERE hash = 's1:state'")[0]?.forgotten_at ?? ''}`);

    if (!('runtime' in runtime)) {
      it('reapplies a learning namespace tombstone after reopening without learning', async () => {
        const { a } = await open({ learning: { agentKey: 'aria-1', namespace: 'fixture-team' } });
        await turn(a, 's1', 'ana', 'I keep a garden.');
        const subject = { kind: 'user', id: 'ana' } as const;
        expect(saidOf(keyOf(subject))).toHaveLength(2);
        await a.close();

        const hash = await tombstoneHash('fixture-team', subject.id);
        const db = new Database(storeFile(), { fileMustExist: true });
        try {
          db.prepare('INSERT INTO agentos_learning_forgotten (hash, namespace, forgotten_at) VALUES (?, ?, ?)')
            .run(hash, 'fixture-team', new Date().toISOString());
        } finally {
          db.close();
        }
        expect(ledgerRows()).not.toContain(await ForgottenLedger.hash('', subject, SUITE_KEY));

        events.length = 0;
        const { a: reopened } = await open();
        expect(await reopened.memory!.forgotten!.isForgotten(subject)).toBe(true);
        expect(tracesOf(keyOf(subject))).toEqual([]);
        expect(lines('memory.tombstone_reapplied')).toHaveLength(1);
      });

      it("writes a learner's tombstone to the ledger once a deletion, and a re-application after a restore writes it no more", async () => {
        const learning = { learning: { agentKey: 'aria-1' } };
        const { a } = await open(learning);
        await turn(a, 's1', 'alice', 'My canary is LARK-7.');
        await a.close();
        const backup = path.join(dir, 'backup.sqlite');
        fs.copyFileSync(storeFile(), backup);

        // The deletion writes the person and the linked session in one write, and the learning layer's part writes
        // no second tombstone: each write advances the ledger's state mark.
        const { a: second } = await open(learning);
        const ledger = second.memory!.forgotten!;
        const single = vi.spyOn(ledger, 'markForgotten');
        const together = vi.spyOn(ledger, 'markForgottenTogether');
        const before = stateIn(copyFile());
        const report = await second.forgetUser!('alice', { linkedSessions: ['s1'] });
        expect(report.tombstone.written).toBe(true);
        expect(report.stores).toContainEqual(expect.objectContaining({ store: 'learning store', reached: true }));
        expect(together).toHaveBeenCalledTimes(1);
        expect(together.mock.calls[0]![0]).toEqual([alice, { kind: 'session', id: 's1' }]);
        expect(single).not.toHaveBeenCalled();
        const forgotten = stateIn(copyFile());
        expect(forgotten > before).toBe(true);
        expect(stateIn(storeFile())).toBe(forgotten);
        expect(saidOf(keyOf(alice))).toEqual([]);
        await second.close();

        // Put back from before the deletion, the store holds alice's rows and the learning tables that name her
        // again. The open applies her tombstone again and deletes them, through the learning layer too, and the
        // ledger's state stays where the deletion left it.
        swapStore(backup);
        expect(saidOf(keyOf(alice))).toHaveLength(2);
        events.length = 0;
        const { a: third } = await open(learning);
        expect(lines('memory.tombstone_reapplied')).toHaveLength(1);
        expect(lines('memory.tombstone_reapplied')[0]).toMatchObject({ subjects: 1 });
        expect(saidOf(keyOf(alice))).toEqual([]);
        expect(await third.memory!.forgotten!.isForgotten(alice)).toBe(true);
        expect(stateIn(copyFile())).toBe(forgotten);
        expect(stateIn(storeFile())).toBe(forgotten);
      });
    }

    it('cleans a store put back from before the deletion, at the next open', async () => {
      // Unkeyed tombstones: a ledger that already holds one lets a second user in with no key.
      const { a } = await open({ tombstoneKey: undefined });
      expect((await a.forgetUser!('nobody-yet')).complete).toBe(true);
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await turn(a, 's2', 'bob', 'My canary is WREN-2.');
      await a.memory!.compileWiki();
      await a.close();
      const backup = path.join(dir, 'backup.sqlite');
      fs.copyFileSync(storeFile(), backup);

      const { a: second } = await open({ tombstoneKey: undefined });
      expect((await second.forgetUser!('alice')).complete).toBe(true);
      await second.close();
      swapStore(backup);
      expect(saidOf(keyOf(alice))).toHaveLength(2);
      expect(ledgerRows()).not.toContain(await ForgottenLedger.hash('', alice));

      events.length = 0;
      await open({ tombstoneKey: undefined });
      expect(tracesOf(keyOf(alice))).toEqual([]);
      expect(pagesOf(keyOf(alice))).toEqual([]);
      expect(registryOf(keyOf(alice))).toEqual([]);
      expect(saidOf(keyOf(bob))).toHaveLength(2);
      expect(pagesOf(keyOf(bob))).toHaveLength(1);
      expect(ledgerRows()).toContain(await ForgottenLedger.hash('', alice));
      expect(lines('memory.tombstone_reapplied')).toHaveLength(1);
      expect(lines('memory.tombstone_reapplied')[0]).toMatchObject({ subjects: 1, reconciled: 1 });
      expect(stateIn(storeFile())).toBe(stateIn(copyFile()));
      expect(stateIn(storeFile()) > stateIn(backup)).toBe(true);
    });

    it("deletes a person's learner scopes and a linked session's scopes, read back from their ids, and again after a restore", async () => {
      const { a } = await open();
      await turn(a, 's1', 'bob', 'I like tea.');
      // The encoded scope-id form, as a learning layer's open leaves a Brain.
      await a.memory!.ensureEncodedScopeIds();
      const brain = brainOf(a);
      const plantIn = (into: Brain, id: string, scope: string, scopeId: string, content: string, metadata = '{}') =>
        into.run(
          `INSERT INTO memory_traces
           (brain_id, id, type, scope, content, embedding, strength, created_at,
            last_accessed, retrieval_count, tags, emotions, metadata, deleted, scope_id)
         VALUES (?, ?, 'episodic', ?, ?, NULL, 1.0, ?, NULL, 0, '[]', '{}', ?, 0, ?)`,
          [into.brainId, id, scope, content, Date.now(), metadata, scopeId],
        );
      const plant = (id: string, scope: string, scopeId: string, content: string) => plantIn(brain, id, scope, scopeId, content);
      // alice's learner scopes, and session s9's scopes as a turn with no learner files them: no conversation key names
      // either. What stays: bob's, session s8's, an alice of a learning namespace this store's ledger does not read, and
      // the agent's own persona memory.
      await plant('alice-user', 'user', 'alice', 'Sentinel-L1 alice keeps bees.');
      await plant('alice-persona', 'persona', 'alice::aria', 'Sentinel-L2 alice to aria.');
      await plant('s9-user', 'user', '/s9', 'Sentinel-L3 said on s9.');
      await plant('s9-persona', 'persona', '/s9::aria', 'Sentinel-L4 said to aria on s9.');
      await plant('agent-persona', 'persona', 'aria-1', 'Sentinel-K4 the agent of its own.');
      await plant('bob-user', 'user', 'bob', 'Sentinel-K1 bob keeps goats.');
      await plant('s8-user', 'user', '/s8', 'Sentinel-K2 said on s8.');
      await plant('other-alice', 'user', 'other/alice', 'Sentinel-K3 an alice of another namespace.');
      await a.close();
      const backup = path.join(dir, 'backup.sqlite');
      fs.copyFileSync(storeFile(), backup);
      const left = () =>
        rows<{ id: string }>(storeFile(), "SELECT id FROM memory_traces WHERE scope IN ('user', 'persona', 'thread') ORDER BY id").map((row) => row.id);
      const kept = ['agent-persona', 'bob-user', 'other-alice', 's8-user'];

      const { a: second } = await open();
      // A row an older writer files while the store is open: its scope id is in its metadata alone.
      await plantIn(brainOf(second), 'alice-older', 'user', '', 'Sentinel-L6 filed by an older writer.', JSON.stringify({ scopeId: 'alice' }));
      const report = await second.forgetUser!('alice', { linkedSessions: ['s9'] });
      expect(report.stores).toContainEqual(expect.objectContaining({ store: 'learner and session scopes', reached: true }));
      expect(report.stores).toContainEqual(expect.objectContaining({ store: 'learner and session scopes (linked session)', reached: true }));
      expect(left()).toEqual(kept);
      await second.close();

      // Put back from before the deletion: the open finds alice and s9 by those scope ids alone, and deletes them again.
      swapStore(backup);
      expect(left()).toHaveLength(8);
      events.length = 0;
      const { a: third } = await open();
      expect(left()).toEqual(kept);
      expect(lines('memory.tombstone_reapplied')).toHaveLength(1);
      expect(lines('memory.tombstone_reapplied')[0]).toMatchObject({ subjects: 2 });
      expect(lines('memory.deletion_step_skipped')).toEqual([]);
      // A session form is never read as a user's id.
      expect(await third.memory!.forgotten!.isForgotten({ kind: 'user', id: 's9' })).toBe(false);
      // Nothing is left to apply again: the alice of a namespace the ledger does not read names no subject of it.
      expect(await third.applyTombstones!()).toEqual([]);
    });

    it('erases the person from every other Brain on the store, through a memory open over one in this process, names a Brain it could not erase, and erases them again after a restore', async () => {
      const { a } = await open();
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await a.close();
      // Other Brains on the store's file: another agent's, this agent's old one, one whose deletes fail, and one a
      // memory of this process holds open. Each holds alice; the other agent's holds bob too.
      const plant = async (brainId: string, agent: string, userId: string, text: string): Promise<string> => {
        const other = await Memory.createSqlite(storeFile(), { brainId });
        try {
          return (await other.remember(text, { type: 'episodic', scope: 'conversation', scopeId: conversationScopeKey(agent, { kind: 'user', id: userId }) })).id;
        } finally {
          await other.close();
        }
      };
      const bees = await plant('other-agent-brain', 'other-agent', 'alice', 'Sentinel-D2 alice keeps bees.');
      await plant('other-agent-brain', 'other-agent', 'bob', 'Sentinel-K1 bob keeps goats.');
      await plant('aria-old-brain', 'aria-1', 'alice', 'Sentinel-D3 alice drinks tea.');
      await plant('broken-brain', 'aria-9', 'alice', 'Sentinel-D4 alice makes jam.');
      await plant('live-brain', 'other-agent', 'alice', 'Sentinel-D5 alice in a live memory.');
      // The archived original of alice's trace in the other agent's Brain, as that agent's cognitive memory keeps one.
      const archived = await Brain.openSqlite(storeFile(), { brainId: 'other-agent-brain' });
      try {
        await new SqlStorageMemoryArchive(archived.adapter, archived.features, 'other-agent-brain', { tablePrefix: archived.tablePrefix }).initialize();
        await archived.run(
          `INSERT INTO archived_traces (brain_id, trace_id, agent_id, verbatim_content, content_hash, trace_type, created_at, archived_at, archive_reason)
           VALUES (?, ?, 'other-agent', ?, 'h', 'episodic', ?, ?, 'decay')`,
          ['other-agent-brain', bees, 'Sentinel-D6 the archived words.', Date.now(), Date.now()],
        );
      } finally {
        await archived.close();
      }
      const originals = () => rows<{ trace_id: string }>(storeFile(), 'SELECT trace_id FROM archived_traces').map((row) => row.trace_id);
      expect(originals()).toEqual([bees]);
      const backup = path.join(dir, 'backup.sqlite');
      fs.copyFileSync(storeFile(), backup);
      const holding = (text: string) =>
        rows<{ brain_id: string }>(storeFile(), 'SELECT brain_id FROM memory_traces WHERE content = ?', [text]).map((row) => row.brain_id);
      const alices = ['Sentinel-D2 alice keeps bees.', 'Sentinel-D3 alice drinks tea.', 'Sentinel-D4 alice makes jam.', 'Sentinel-D5 alice in a live memory.'];

      const { a: second } = await open();
      // A cognitive memory open over live-brain in this process: the deletion deletes alice's key through it first.
      const live = await Brain.openSqlite(storeFile(), { brainId: 'live-brain' });
      const asked: string[] = [];
      const unlist = registerLiveMemoryManager(
        {
          deleteScope: async (scope: string, scopeId: string) => {
            asked.push(`${scope} ${scopeId}`);
            return { deleted: 0 };
          },
          deleteTraces: async () => ({ deleted: 0 }),
        } as never,
        live.coordinationToken,
      );
      // broken-brain refuses its deletes in storage.
      const db = new Database(storeFile(), { fileMustExist: true });
      try {
        db.exec("CREATE TRIGGER refuse_broken BEFORE DELETE ON memory_traces WHEN OLD.brain_id = 'broken-brain' BEGIN SELECT RAISE(ABORT, 'refused'); END");
      } finally {
        db.close();
      }
      try {
        const report = await second.forgetUser!('alice');
        expect(holding('Sentinel-D2 alice keeps bees.')).toEqual([]);
        expect(holding('Sentinel-D3 alice drinks tea.')).toEqual([]);
        expect(holding('Sentinel-D5 alice in a live memory.')).toEqual([]);
        expect(holding('Sentinel-D4 alice makes jam.')).toEqual(['broken-brain']);
        expect(holding('Sentinel-K1 bob keeps goats.')).toEqual(['other-agent-brain']);
        // No memory holds the other agent's Brain open: its archived original goes by the trace's id.
        expect(originals()).toEqual([]);
        expect(asked).toContain(`conversation ${conversationScopeKey('other-agent', alice)}`);
        expect(report.stores).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ store: 'Brain aria-old-brain', reached: true }),
            expect.objectContaining({ store: 'Brain broken-brain', reached: false }),
            expect.objectContaining({ store: 'Brain live-brain', reached: true }),
            expect.objectContaining({ store: 'Brain other-agent-brain', reached: true }),
          ]),
        );
        expect(report.parts.find(({ part }) => part === 'store')?.reached).toBe(false);
        expect(report.complete).toBe(false);
      } finally {
        unlist();
        await live.close();
      }
      await second.close();

      // Put back from before the deletion, without the failing deletes: the open erases alice from every Brain again.
      swapStore(backup);
      for (const text of alices) expect(holding(text)).toHaveLength(1);
      expect(originals()).toEqual([bees]);
      await open();
      for (const text of alices) expect(holding(text)).toEqual([]);
      expect(holding('Sentinel-K1 bob keeps goats.')).toEqual(['other-agent-brain']);
      expect(originals()).toEqual([]);
    });

    it("removes another Brain's index files and counts a log checkpoint a reader held in its re-application as not done, and the agent's next re-application makes it", async () => {
      const { a } = await open();
      await a.close();
      // Another agent's Brain on the store's file, holding a trace the ledger is about to record as deleted.
      const other = await Memory.createSqlite(storeFile(), { brainId: 'other-agent-brain' });
      let wasps: string;
      try {
        wasps = (await other.remember('Sentinel-W1 bob keeps wasps.', { type: 'episodic', scope: 'conversation', scopeId: conversationScopeKey('other-agent', bob) })).id;
      } finally {
        await other.close();
      }
      const { a: second } = await open();
      await second.memory!.forgotten!.markTracesDeleted([wasps]);
      const adapter = brainOf(second).adapter;
      expect((await adapter.get<{ journal_mode: string }>('PRAGMA journal_mode'))?.journal_mode).toBe('wal');
      // The checkpoint answers busy at once rather than waiting for the reader.
      await adapter.exec('PRAGMA busy_timeout = 0');
      /** Whether the store's file, or its log, still holds the words. */
      const inFile = () =>
        [storeFile(), `${storeFile()}-wal`].some((file) => fs.existsSync(file) && fs.readFileSync(file).includes('Sentinel-W1'));
      expect(inFile()).toBe(true);
      // The other Brain's vector index files beside the store's file, as its own open leaves them: they hold the trace's
      // vector and id, so they go with the trace.
      const { hnswIndexPath } = await import('../../cognition/memory/retrieval/store/HnswSidecar');
      const indexFile = hnswIndexPath({ sqlitePath: storeFile(), brainId: 'other-agent-brain', tablePrefix: '' });
      fs.writeFileSync(indexFile, 'a stale index');
      fs.writeFileSync(`${indexFile}.map.json`, '{}');
      // A reader of another connection holds the log from before the delete.
      const reader = new Database(storeFile(), { fileMustExist: true });
      try {
        reader.exec('BEGIN');
        reader.prepare('SELECT count(*) AS n FROM memory_traces').get();
        events.length = 0;
        await second.applyTombstones!();
        expect(rows(storeFile(), 'SELECT id FROM memory_traces WHERE id = ?', [wasps])).toEqual([]);
        expect(fs.existsSync(indexFile)).toBe(false);
        expect(fs.existsSync(`${indexFile}.map.json`)).toBe(false);
        // The row is gone and its pages are still in the file: the Brain's step is counted as not done.
        expect(lines('memory.deletion_step_skipped')).toContainEqual(expect.objectContaining({ step: 'store', code: 'BRAIN_UNREACHED' }));
        expect(inFile()).toBe(true);
      } finally {
        reader.exec('ROLLBACK');
        reader.close();
      }
      // The view that deleted the row is gone; the agent's own memory keeps the checkpoint owed and makes it.
      await second.applyTombstones!();
      expect(inFile()).toBe(false);
    });

    it("refuses to open while another Brain on the store's file keeps a forgotten person's trace its database skipped deleting", async () => {
      const { a } = await open();
      await a.close();
      const other = await Memory.createSqlite(storeFile(), { brainId: 'other-agent-brain' });
      try {
        await other.remember('Sentinel-S1 alice keeps snails.', { type: 'episodic', scope: 'conversation', scopeId: conversationScopeKey('other-agent', alice) });
      } finally {
        await other.close();
      }
      const { a: second } = await open();
      // The other Brain's deletes are skipped by the database without an error, so its erase reports them done.
      const db = new Database(storeFile(), { fileMustExist: true });
      try {
        db.exec("CREATE TRIGGER skip_other BEFORE DELETE ON memory_traces WHEN OLD.brain_id = 'other-agent-brain' BEGIN SELECT RAISE(IGNORE); END");
      } finally {
        db.close();
      }
      await second.forgetUser!('alice');
      await second.close();
      expect(rows<{ id: string }>(storeFile(), "SELECT id FROM memory_traces WHERE brain_id = 'other-agent-brain'")).toHaveLength(1);

      events.length = 0;
      await expect(open()).rejects.toMatchObject({ name: 'MemoryLedgerError', code: 'LEDGER_REAPPLY_FAILED' });
      expect(lines('memory.ledger_refused')).toEqual([expect.objectContaining({ type: 'MemoryLedgerError', code: 'LEDGER_REAPPLY_FAILED' })]);
    });

    it('raises the mark on forgetUser and leaves it on a re-apply', async () => {
      const { a } = await open();
      const start = stateIn(storeFile());

      expect((await a.forgetUser!('alice')).tombstone.written).toBe(true);
      const forgotten = stateIn(storeFile());
      expect(forgotten > start).toBe(true);

      // A re-apply on a clean store writes no tombstone and leaves the mark.
      expect(await a.applyTombstones!()).toEqual([]);
      expect(stateIn(storeFile())).toBe(forgotten);

      // A second deletion of the same person writes no row and still raises the mark.
      expect((await a.forgetUser!('alice')).tombstone.written).toBe(false);
      expect(stateIn(storeFile()) > forgotten).toBe(true);
      expect(stateIn(copyFile())).toBe(stateIn(storeFile()));
    });

    it('applies tombstones on demand, and does nothing on a clean store', async () => {
      const { a } = await open();
      await turn(a, 's1', 'bob', 'I like tea.');
      expect(await a.applyTombstones!()).toEqual([]);
      expect(lines('memory.tombstone_reapplied')).toEqual([]);

      await a.memory!.markForgotten(alice);
      // A trace another process stored after the tombstone.
      const brain = brainOf(a);
      await brain.run(
        `INSERT INTO memory_traces
         (brain_id, id, type, scope, content, embedding, strength, created_at,
          last_accessed, retrieval_count, tags, emotions, metadata, deleted, scope_id)
       VALUES (?, ?, 'episodic', 'conversation', ?, NULL, 1.0, ?, NULL, 0, '[]', '{}', '{}', 0, ?)`,
        [brain.brainId, 'late-1', 'late words', Date.now(), keyOf(alice)],
      );
      expect(tracesOf(keyOf(alice))).toHaveLength(1);

      const reports = await a.applyTombstones!();
      expect(reports).toHaveLength(1);
      expect(reports[0].tombstone.written).toBe(false);
      expect(tracesOf(keyOf(alice))).toEqual([]);
      expect(saidOf(keyOf(bob))).toHaveLength(2);
      expect(lines('memory.tombstone_reapplied')).toHaveLength(1);
      expect(lines('memory.tombstone_reapplied')[0]).toMatchObject({ subjects: 1, reconciled: 0 });
    });

    it('does not open without its tombstone copy', async () => {
      const { a } = await open();
      await a.close();
      fs.rmSync(copyFile());
      await expect(open()).rejects.toMatchObject({ name: 'ForgottenLedgerError', code: 'COPY_UNAVAILABLE' });
      expect(fs.existsSync(copyFile())).toBe(false);

      fs.writeFileSync(copyFile(), 'not a database');
      await expect(open()).rejects.toMatchObject({ name: 'ForgottenLedgerError', code: 'COPY_UNAVAILABLE' });
    });

    it("refuses another store's tombstone copy before it serves anyone", async () => {
      const { a } = await open();
      await turn(a, 's1', 'bob', 'I like tea.');
      await a.close();
      const other = fs.mkdtempSync(path.join(os.tmpdir(), 'souled-deletion-other-'));
      try {
        fs.writeFileSync(path.join(other, 'SOUL.md'), '---\nname: Aria\nagentId: aria-1\n---\nYou are Aria.');
        const { a: elsewhere } = await open({ soul: other });
        await elsewhere.close();
        fs.copyFileSync(path.join(other, 'memory', '.store', 'forgotten.sqlite'), copyFile());
      } finally {
        fs.rmSync(other, { recursive: true, force: true });
      }
      const ledgerOf = (file: string) => rows(file, 'SELECT hash, namespace, forgotten_at FROM agentos_learning_forgotten ORDER BY hash');
      const before = { store: ledgerOf(storeFile()), copy: ledgerOf(copyFile()), said: saidOf(keyOf(bob)) };

      events.length = 0;
      await expect(open()).rejects.toMatchObject({ name: 'ForgottenLedgerError', code: 'LEDGER_IDENTITY_MISMATCH' });

      expect(lines('memory.ledger_refused')).toEqual([expect.objectContaining({ type: 'ForgottenLedgerError', code: 'LEDGER_IDENTITY_MISMATCH' })]);
      // The refused open left no handle on the store's file and changed nothing in it or in the copy.
      const db = new Database(storeFile());
      try {
        db.exec('BEGIN IMMEDIATE');
        db.exec('ROLLBACK');
      } finally {
        db.close();
      }
      expect({ store: ledgerOf(storeFile()), copy: ledgerOf(copyFile()), said: saidOf(keyOf(bob)) }).toEqual(before);
      expect(before.said).toHaveLength(2);
    });

    it("keeps a copy file that received the ledger when the store's open then fails", async () => {
      // The store's file exists before the first open, and its ledger table refuses the identity row.
      fs.mkdirSync(path.dirname(storeFile()), { recursive: true });
      const handwritten = new Database(storeFile());
      try {
        handwritten.exec(`CREATE TABLE IF NOT EXISTS agentos_learning_forgotten (
        hash TEXT PRIMARY KEY,
        namespace TEXT NOT NULL DEFAULT '',
        forgotten_at TEXT NOT NULL
      );
      CREATE TRIGGER refuse_identity BEFORE INSERT ON agentos_learning_forgotten WHEN NEW.hash = 'i1:identity'
      BEGIN SELECT RAISE(ABORT, 'refused'); END;`);
      } finally {
        handwritten.close();
      }

      await expect(open()).rejects.toThrow();
      expect(fs.existsSync(copyFile())).toBe(true);
      const copied = rows<{ forgotten_at: string }>(copyFile(), "SELECT forgotten_at FROM agentos_learning_forgotten WHERE hash = 'i1:identity'");
      expect(copied).toEqual([{ forgotten_at: expect.stringMatching(/^[0-9a-f]{32}$/) }]);

      const store = new Database(storeFile());
      try {
        store.exec('DROP TRIGGER refuse_identity');
      } finally {
        store.close();
      }
      await open();
      expect(rows(storeFile(), "SELECT forgotten_at FROM agentos_learning_forgotten WHERE hash = 'i1:identity'")).toEqual(copied);
    });

    it('keys the tombstones, keeps the old ones in force, and stays closed without the key', async () => {
      const users = ['alice', 'bob', 'carol'];
      const first = await open({ tombstoneKey: undefined });
      await first.a.forgetUser!('bob');
      await first.a.close();

      const { a } = await open({ tombstoneKey: 'k-one' });
      await a.forgetUser!('alice');
      // A tombstone in the learning layer's own form, as a release before the shared ledger wrote it.
      await brainOf(a).run('INSERT INTO agentos_learning_forgotten (hash, namespace, forgotten_at) VALUES (?, ?, ?)', [
        await tombstoneHash('', 'carol'),
        '',
        new Date().toISOString(),
      ]);
      const stored = ledgerRows();
      expect(stored).toContain(createHmac('sha256', 'k-one').update(canonicalJson(['', 'user', 'alice'])).digest('hex'));
      expect(stored.filter((hash) => hash.startsWith('k1:'))).toHaveLength(1);
      for (const user of users) await a.session(`s-${user}`, { userId: user }).send(`I am ${user}.`);
      await a.close();
      for (const user of users) expect(tracesOf(keyOf({ kind: 'user', id: user }))).toEqual([]);

      await expect(open({ tombstoneKey: undefined })).rejects.toMatchObject({
        name: 'ForgottenLedgerError',
        code: 'KEY_REQUIRED',
        message: expect.stringMatching(/tombstoneKey/),
      });

      const { a: rotated } = await open({ tombstoneKey: { current: 'k-two', previous: ['k-one'] } });
      for (const user of users) await rotated.session(`t-${user}`, { userId: user }).send(`It is ${user} again.`);
      await rotated.close();
      for (const user of users) expect(tracesOf(keyOf({ kind: 'user', id: user }))).toEqual([]);
    });

    it('keeps a page it could not delete away from its user, and removes it at the next open', async () => {
      const { a, s } = await open({}, [
        reply.text('Noted.'),
        reply.text('The user keeps a canary.'),
        reply.tools([{ id: 'c1', name: 'read_memory_page', args: { id: dailyPage() } }]),
        reply.text('Done.'),
      ]);
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await a.memory!.compileWiki();
      vi.spyOn(UserWikiStore.prototype, 'deletePage').mockRejectedValueOnce(new Error('disk I/O error'));

      const report = await a.forgetUser!('alice');
      expect(report.pages.failed).toEqual([{ id: dailyPage(), reason: expect.any(String) }]);
      expect(report.complete).toBe(false);
      expect(pagesOf(keyOf(alice))).toHaveLength(1);

      await a.session('s5', { userId: 'alice' }).send('Read my notes.');
      expect(toolAnswerIn(s.seen.at(-1)!)).toContain('No memory page found with id');
      expect(lines('memory.page_read_refused')).toHaveLength(1);
      expect(lines('memory.page_read_refused')[0]).toMatchObject({ reason: 'forgotten' });
      await a.close();

      events.length = 0;
      await open();
      expect(pagesOf(keyOf(alice))).toEqual([]);
      expect(registryOf(keyOf(alice))).toEqual([]);
      expect(lines('memory.tombstone_reapplied')).toHaveLength(1);
      expect(lines('memory.tombstone_reapplied')[0]).toMatchObject({ subjects: 1 });
    });
  });

  describe('retention', () => {
    const DAY = 86_400_000;
    const NEEDED = /more than one person or session/;
    /** Moves the clock: only `Date` is faked, so the store's own timers and I/O run. */
    const at = (ms: number) => vi.setSystemTime(ms);
    const registryRow = (key: string) =>
      rows<{ rebuild_sources: string | null }>(storeFile(), 'SELECT rebuild_sources FROM memory_scopes WHERE scope_id = ?', [key]);

    it('needs retention at the second anonymous session', async () => {
      const { a } = await open({ retention: undefined });
      expect(a.session('s1').id).toBe('s1');
      expect(a.session('s1').id).toBe('s1');
      expect(() => a.session('s2')).toThrow(NEEDED);
      expect(() => a.session()).toThrow(NEEDED);
    });

    it('needs retention at a second user', async () => {
      const { a } = await open({ retention: undefined });
      a.session('s1', { userId: 'alice' });
      a.session('s9', { userId: 'alice' });
      expect(() => a.session('s2', { userId: 'bob' })).toThrow(NEEDED);
    });

    it('one stable user needs none', async () => {
      const { a } = await open({ retention: undefined });
      await turn(a, 's1', 'me', 'one');
      await turn(a, 's2', 'me', 'two');
      expect(saidOf(keyOf({ kind: 'user', id: 'me' }))).toHaveLength(4);
      expect(await a.sweepRetention!()).toEqual({ traces: 0, pages: 0, scopes: 0 });
    });

    it('does not open a store that already holds two subjects without retention', async () => {
      const { a } = await open();
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await turn(a, 's2', 'bob', 'My canary is WREN-2.');
      await a.close();
      await expect(open({ retention: undefined })).rejects.toThrow(NEEDED);
      const { a: again } = await open({ retention: { traces: 'until-deletion' } });
      expect(saidOf(keyOf(alice))).toHaveLength(2);
      await again.close();
    });

    it('hands back an open session asked for by its id alone, as the user it runs as', async () => {
      const { a } = await open({ retention: undefined });
      a.session('s1', { userId: 'alice' });
      // Asked for again by its id alone, the session runs as alice: it is no second subject.
      expect(a.session('s1').id).toBe('s1');
      expect(a.session('s9', { userId: 'alice' }).id).toBe('s9');
      expect(() => a.session('s2', { userId: 'bob' })).toThrow(NEEDED);
      // Once alice is deleted the store holds nobody, so the session was counted as hers alone, and a new user opens.
      expect((await a.forgetUser!('alice')).complete).toBe(true);
      expect(a.session('s3', { userId: 'carol' }).id).toBe('s3');
    });

    /** Puts a copy of the store's file back in its place, as a restore does; every agent on the folder is closed first. */
    function restoreStore(from: string): void {
      fs.copyFileSync(from, storeFile());
      for (const suffix of ['-wal', '-shm']) fs.rmSync(`${storeFile()}${suffix}`, { force: true });
    }

    /** The store as it is now, put aside as a backup. */
    function backUpStore(): string {
      const backup = path.join(dir, `backup-${++n}.sqlite`);
      fs.copyFileSync(storeFile(), backup);
      return backup;
    }

    it('opens without retention a restored store that holds one subject once the tombstones are applied', async () => {
      const { a } = await open();
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await turn(a, 's2', 'bob', 'My canary is WREN-2.');
      await a.close();
      const backup = backUpStore();
      const { a: second } = await open();
      expect((await second.forgetUser!('alice')).complete).toBe(true);
      await second.close();
      restoreStore(backup);

      // The store put back holds alice's memory and bob's: the open deletes hers again before it counts who is left.
      const { a: third } = await open({ retention: undefined });
      expect(tracesOf(keyOf(alice))).toEqual([]);
      expect(saidOf(keyOf(bob))).toHaveLength(2);
      expect(third.session('s2', { userId: 'bob' }).id).toBe('s2');
    });

    it('counts no subject whose memory the open deleted again', async () => {
      const { a } = await open({ retention: undefined });
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await a.close();
      const backup = backUpStore();
      const { a: second } = await open({ retention: undefined });
      expect((await second.forgetUser!('alice')).complete).toBe(true);
      await second.close();
      restoreStore(backup);

      const { a: third } = await open({ retention: undefined });
      expect(tracesOf(keyOf(alice))).toEqual([]);
      // The store holds nobody's memory: a first person's session needs no retention.
      expect(third.session('s3', { userId: 'bob' }).id).toBe('s3');
    });

    it('counts one user once across the agent ids the store keeps memory under', async () => {
      const { a } = await open({ retention: undefined });
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await a.close();
      // The soul's agent id changes; the store keeps alice's memory under the old id's key.
      fs.writeFileSync(path.join(dir, 'SOUL.md'), '---\nname: Aria\nagentId: aria-2\n---\nYou are Aria.');

      const { a: renamed } = await open({ retention: undefined });
      expect(renamed.session('s1', { userId: 'alice' }).id).toBe('s1');
      expect(() => renamed.session('s2', { userId: 'bob' })).toThrow(NEEDED);
    });

    it('sweeps the current agent while keeping scopes under an earlier id and another agent id', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const start = Date.now();
      const retention = { traces: { days: 1 } };
      const { a } = await open({ retention });
      await turn(a, 's1', 'alice', 'I keep a garden.');
      const otherKey = conversationScopeKey('other-agent', { kind: 'user', id: 'carol' });
      await a.memory!.remember('A fixture about bees.', { type: 'episodic', scope: 'conversation', scopeId: otherKey });
      await a.close();

      fs.writeFileSync(path.join(dir, 'SOUL.md'), '---\nname: Aria\nagentId: aria-2\n---\nYou are Aria.');
      const { a: renamed } = await open({ retention });
      const currentKey = conversationScopeKey('aria-2', bob);
      await renamed.session('s2', { userId: bob.id }).send('I keep a canary.');
      await vi.waitFor(() => expect(saidOf(currentKey)).toHaveLength(2));

      at(start + 2 * DAY);
      expect(await renamed.sweepRetention!()).toEqual({ traces: 2, pages: 0, scopes: 1 });
      expect(saidOf(currentKey)).toEqual([]);
      expect(saidOf(keyOf(alice))).toHaveLength(2);
      expect(tracesOf(otherKey)).toHaveLength(1);
    });

    it('opens with shared memory beside another agent’s user in the same store', async () => {
      const { a } = await open();
      const otherKey = conversationScopeKey('other-agent', { kind: 'user', id: 'carol' });
      await a.memory!.remember('A fixture about bees.', { type: 'episodic', scope: 'conversation', scopeId: otherKey });
      await a.close();

      const { a: shared } = await open({ sharedMemory: { as: 'me', reason: 'one-persons-machine' } });
      expect(shared.session('s1').id).toBe('s1');
      expect(tracesOf(otherKey)).toHaveLength(1);
    });

    it('refuses a period that is not a positive number', async () => {
      await expect(open({ retention: { traces: { days: 0 } } })).rejects.toThrow(TypeError);
      await expect(open({ retention: { traces: 'until-deletion', sessions: { days: Number.NaN } } })).rejects.toThrow(TypeError);
      await expect(open({ retention: {} as never })).rejects.toThrow(/retention days must be a positive number/);
      expect(fs.existsSync(storeFile())).toBe(false);
    });

    it('deletes expired traces and the page they fed, whole', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const start = Date.now();
      const { a } = await open({ retention: { traces: { days: 1 } } });
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await a.memory!.compileWiki();
      expect(pagesOf(keyOf(alice))).toHaveLength(1);

      at(start + 2 * DAY);
      expect(await a.sweepRetention!()).toEqual({ traces: 2, pages: 1, scopes: 1 });
      expect(tracesOf(keyOf(alice))).toEqual([]);
      expect(pagesOf(keyOf(alice))).toEqual([]);
      expect(registryOf(keyOf(alice))).toEqual([]);
      expect(lines('memory.retention_swept')).toHaveLength(1);
      expect(lines('memory.retention_swept')[0]).toMatchObject({ traces: 2, pages: 1, scopes: 1 });
    });

    it('finishes at the next sweep what a page that could not be deleted stopped', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const start = Date.now();
      const { a } = await open({ retention: { traces: { days: 1 } } });
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await a.memory!.compileWiki();
      expect(pagesOf(keyOf(alice))).toHaveLength(1);

      at(start + 2 * DAY);
      // The page's rows cannot be deleted once: the sweep stops there.
      vi.spyOn(a.memory!, 'deletePageRows').mockRejectedValueOnce(new Error('the page is held'));
      await expect(a.sweepRetention!()).rejects.toThrow('the page is held');

      // The next sweep still finds the page by the expired traces it was built from, and deletes both.
      expect(await a.sweepRetention!()).toEqual({ traces: 2, pages: 1, scopes: 1 });
      expect(tracesOf(keyOf(alice))).toEqual([]);
      expect(pagesOf(keyOf(alice))).toEqual([]);
      expect(registryOf(keyOf(alice))).toEqual([]);
      expect(JSON.stringify(rows(storeFile(), 'SELECT content FROM memory_traces'))).not.toContain('LARK-7');
    });

    it("sweeps every person's expired memory when one person's page could not be deleted", async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const start = Date.now();
      const { a } = await open({ retention: { traces: { days: 1 } } });
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await turn(a, 's2', 'bob', 'My canary is WREN-2.');
      await a.memory!.compileWiki();
      expect(pagesOf(keyOf(alice))).toHaveLength(1);
      expect(pagesOf(keyOf(bob))).toHaveLength(1);

      at(start + 2 * DAY);
      // The page of the person swept first cannot be deleted once: the sweep still sweeps the other person.
      vi.spyOn(a.memory!, 'deletePageRows').mockRejectedValueOnce(new Error('the page is held'));
      await expect(a.sweepRetention!()).rejects.toThrow('the page is held');
      const held = [alice, bob].filter((who) => tracesOf(keyOf(who)).length > 0);
      expect(held).toHaveLength(1);
      const swept = held[0] === alice ? bob : alice;
      expect(tracesOf(keyOf(swept))).toEqual([]);
      expect(pagesOf(keyOf(swept))).toEqual([]);
      expect(pagesOf(keyOf(held[0]))).toHaveLength(1);

      // The next sweep finishes the person it could not sweep.
      expect(await a.sweepRetention!()).toEqual({ traces: 2, pages: 1, scopes: 1 });
      expect(JSON.stringify(rows(storeFile(), 'SELECT content FROM memory_traces'))).not.toMatch(/LARK-7|WREN-2/);
    });

    it('rewrites the vector index at the next sweep when the rewrite after its deletes failed', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const start = Date.now();
      const { a } = await open({ retention: { traces: { days: 1 } } });
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');

      at(start + 2 * DAY);
      const rewrite = vi.spyOn(a.memory!, 'rebuildVectorIndex').mockRejectedValueOnce(new Error('the index file is held'));
      const checkpoint = vi.spyOn(a.memory!, 'checkpointLog');
      await expect(a.sweepRetention!()).rejects.toThrow('the index file is held');
      expect(tracesOf(keyOf(alice))).toEqual([]);
      // The log is emptied of the deleted text all the same.
      expect(checkpoint).toHaveBeenCalledTimes(1);

      // Nothing more expired, and the rewrite the deletes left is still owed: the next sweep runs it.
      expect(await a.sweepRetention!()).toEqual({ traces: 0, pages: 0, scopes: 0 });
      expect(rewrite).toHaveBeenCalledTimes(2);
    });

    it('rebuilds a page from the traces that survive, in one model call', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      // Both turns fall on one UTC day, so they compile into one daily page whatever time the suite runs.
      at(Date.UTC(2026, 0, 10, 1));
      const start = Date.now();
      const { a, s } = await open({ retention: { traces: { days: 1 }, pages: 'rebuild' } });
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      at(start + 0.6 * DAY);
      await turn(a, 's1', 'alice', 'My kettle is copper.');
      await a.memory!.compileWiki();
      const all = saidOf(keyOf(alice)).map((trace) => trace.id);
      expect(all).toHaveLength(4);
      const sourcesOf = () =>
        rows<{ content: string }>(storeFile(), 'SELECT content FROM memory_pages WHERE scope_id = ?', [keyOf(alice)]).map((row) => row.content);
      for (const id of all) expect(sourcesOf()[0]).toContain(id);

      at(start + 1.2 * DAY);
      expect(await a.sweepRetention!()).toEqual({ traces: 2, pages: 1, scopes: 0 });
      expect(pagesOf(keyOf(alice))).toEqual([]);
      const survivors = saidOf(keyOf(alice));
      expect(survivors).toHaveLength(2);
      expect(survivors.map((trace) => trace.content)).toContain('My kettle is copper.');
      expect((JSON.parse(registryRow(keyOf(alice))[0].rebuild_sources!) as string[]).sort()).toEqual(survivors.map((trace) => trace.id).sort());

      const calls = s.seen.length;
      await a.memory!.compileWiki();
      expect(s.seen).toHaveLength(calls + 1);
      const merge = JSON.stringify(s.seen.at(-1)!.messages);
      expect(merge).toContain('copper');
      expect(merge).not.toContain('LARK-7');
      expect(pagesOf(keyOf(alice))).toHaveLength(1);
      for (const trace of survivors) expect(sourcesOf()[0]).toContain(trace.id);
      for (const id of all.filter((one) => !survivors.some((trace) => trace.id === one))) expect(sourcesOf()[0]).not.toContain(id);
      expect(registryRow(keyOf(alice))).toEqual([{ rebuild_sources: null }]);
    });

    it('sweeps sessions on their own period and leaves users, operator pages and older memory', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.useFakeTimers({ toFake: ['Date'] });
      const start = Date.now();
      const opsFile = path.join(dir, 'memory', 'concepts', 'ops.md');
      const ops = '---\nid: concepts/ops\ntype: concept\nsummary: Opening hours.\n---\nOpen nine to five.\n';
      fs.mkdirSync(path.dirname(opsFile), { recursive: true });
      fs.writeFileSync(opsFile, ops);
      const operatorKey = conversationScopeKey('aria-1', { kind: 'operator' });
      const visitor = { kind: 'session' as const, id: 'visitor-1' };

      const { a } = await open({ retention: { traces: 'until-deletion', sessions: { days: 1 } } });
      await a.memory!.remember('old shared words', { type: 'episodic', scope: 'persona', scopeId: 'aria-1' });
      await turn(a, 's-user', 'alice', 'user words');
      await turn(a, 'visitor-1', undefined, 'visitor words');
      const ofOperator = tracesOf(operatorKey);
      expect(ofOperator.length).toBeGreaterThan(0);

      at(start + 2 * DAY);
      expect(await a.sweepRetention!()).toEqual({ traces: 2, pages: 0, scopes: 1 });
      expect(tracesOf(keyOf(visitor))).toEqual([]);
      expect(saidOf(keyOf(alice))).toHaveLength(2);
      expect(tracesOf(operatorKey)).toEqual(ofOperator);
      expect(fs.readFileSync(opsFile, 'utf8')).toBe(ops);
      expect(rows(storeFile(), "SELECT content FROM memory_traces WHERE scope = 'persona'")).toEqual([{ content: 'old shared words' }]);
    });

    it('sweeps on close, before the compile', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const start = Date.now();
      const { a, s } = await open({ retention: { traces: { days: 1 } } });
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      const calls = s.seen.length;

      at(start + 2 * DAY);
      await a.close();
      expect(tracesOf(keyOf(alice))).toEqual([]);
      expect(pagesOf(keyOf(alice))).toEqual([]);
      expect(s.seen).toHaveLength(calls);
    });

    it("shortens one account's period by its policy, and never lengthens the agent's", async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const start = Date.now();
      const { a } = await open({
        retention: { traces: { days: 30 } },
        memoryPolicy: (context) =>
          context.userId === 'alice' ? { longTerm: 'compiled', retentionDays: 1 } : { longTerm: 'compiled', retentionDays: 365 },
      });
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await turn(a, 's2', 'bob', 'My canary is WREN-2.');

      at(start + 2 * DAY);
      expect(await a.sweepRetention!()).toMatchObject({ traces: 2 });
      expect(tracesOf(keyOf(alice))).toEqual([]);
      expect(saidOf(keyOf(bob))).toHaveLength(2);

      at(start + 31 * DAY);
      expect(await a.sweepRetention!()).toMatchObject({ traces: 2 });
      expect(tracesOf(keyOf(bob))).toEqual([]);
    });
  });

  describe('export and correction', () => {
    it("exports one user's traces and pages, and nothing of anyone else", async () => {
      const { a } = await open();
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await turn(a, 's2', 'bob', 'My canary is WREN-2.');
      await a.memory!.compileWiki();
      const said = saidOf(keyOf(alice)).map((trace) => trace.id);
      expect(said).toHaveLength(2);

      const doc = await a.exportUserMemory!('alice');
      expect(doc.agentId).toBe('aria-1');
      expect(doc.subject).toEqual({ kind: 'user' });
      expect(Number.isNaN(Date.parse(doc.exportedAt))).toBe(false);
      expect(doc.traces.map((trace) => trace.speaker)).toEqual(['user', 'assistant']);
      expect(doc.traces[0].text).toBe('My canary is LARK-7.');
      expect(doc.traces.map((trace) => trace.id).sort()).toEqual([...said].sort());
      for (const trace of doc.traces) {
        expect(Number.isNaN(Date.parse(trace.createdAt))).toBe(false);
        expect(trace.tags).not.toContain('wiki');
      }
      expect(doc.pages).toHaveLength(1);
      const [page] = doc.pages;
      expect(page.id).toBe(dailyPage());
      expect([...page.sources].sort()).toEqual([...said].sort());
      expect(typeof page.summary).toBe('string');
      expect(Number.isNaN(Date.parse(page.updated))).toBe(false);
      expect(page.body.length).toBeGreaterThan(0);
      expect(JSON.stringify(doc)).not.toContain('WREN-2');
      expect(JSON.stringify(doc)).not.toContain('alice');
    });

    it('exports every trace when an imported batch shares one timestamp', async () => {
      const { a } = await open({ compile: false });
      const ids: string[] = [];
      for (let n = 0; n < 501; n += 1) {
        const trace = await a.memory!.remember(`imported statement ${n}`, {
          scope: 'conversation', scopeId: keyOf(alice), metadata: { speaker: 'user' },
        });
        ids.push(trace.id);
      }
      // An imported batch can retain a single timestamp for all its records.
      await brainOf(a).run('UPDATE memory_traces SET created_at = ? WHERE scope_id = ?', [1_700_000_000_000, keyOf(alice)]);
      const doc = await a.exportUserMemory!('alice');
      expect(doc.traces.map((trace) => trace.id).sort()).toEqual(ids.sort());
    }, 30_000);

    it('exports nothing for a forgotten user, and refuses an empty id', async () => {
      const { a } = await open();
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await a.forgetUser!('alice');
      const doc = await a.exportUserMemory!('alice');
      expect(doc.traces).toEqual([]);
      expect(doc.pages).toEqual([]);
      await expect(a.exportUserMemory!('')).rejects.toThrow(TypeError);
    });

    it("rejects a correction that names another user's trace, whole", async () => {
      const { a } = await open();
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await turn(a, 's2', 'bob', 'My canary is WREN-2.');
      const before = rows(storeFile(), 'SELECT id, content FROM memory_traces ORDER BY id');
      const bobId = saidOf(keyOf(bob))[0].id;
      const aliceId = saidOf(keyOf(alice))[0].id;

      const one = a.correctUserMemory!('alice', { traceIds: [bobId], text: 'x' });
      await expect(one).rejects.toThrow("correctUserMemory: 1 of 1 trace ids are not this user's live traces");
      const two = a.correctUserMemory!('alice', { traceIds: [aliceId, bobId], text: 'x' });
      await expect(two).rejects.toThrow("correctUserMemory: 1 of 2 trace ids are not this user's live traces");
      for (const attempt of [one, two]) {
        const message = await attempt.catch((error: Error) => error.message);
        expect(message).not.toContain(bobId);
      }
      await expect(a.correctUserMemory!('alice', { traceIds: [], text: 'x' })).rejects.toThrow(TypeError);
      await expect(a.correctUserMemory!('', { traceIds: [aliceId], text: 'x' })).rejects.toThrow(TypeError);

      expect(rows(storeFile(), 'SELECT id, content FROM memory_traces ORDER BY id')).toEqual(before);
      const refused = lines('memory.write_refused');
      expect(refused).toHaveLength(2);
      for (const line of refused) expect(line).toMatchObject({ reason: 'foreign_trace' });
    });

    it('replaces a wrong trace with a correction the next compile keeps', async () => {
      const { a, s } = await open({}, [
        reply.text('A canary, lovely.'),
        reply.text('The user keeps a canary named LARK-7.'),
        reply.text('The user keeps a canary named WREN-9.'),
      ]);
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      const t1 = saidOf(keyOf(alice)).find((trace) => trace.content === 'My canary is LARK-7.')!.id;
      const t2 = saidOf(keyOf(alice)).find((trace) => trace.id !== t1)!.id;
      await a.memory!.compileWiki();
      expect(pagesOf(keyOf(alice))).toHaveLength(1);

      const result = await a.correctUserMemory!('alice', { traceIds: [t1], text: 'My canary is WREN-9.' });
      expect(result.deleted).toBe(1);
      expect(result.pagesDeleted).toBe(1);
      expect(rows(storeFile(), 'SELECT id FROM memory_traces WHERE id = ?', [t1])).toEqual([]);
      expect(pagesOf(keyOf(alice))).toEqual([]);
      const [filed] = rows<{ tags: string; metadata: string; scope_id: string }>(
        storeFile(),
        'SELECT tags, metadata, scope_id FROM memory_traces WHERE id = ?',
        [result.correctionTraceId],
      );
      expect(filed.scope_id).toBe(keyOf(alice));
      expect(JSON.parse(filed.tags) as string[]).toContain('correction');
      expect((JSON.parse(filed.metadata) as { corrects?: string[] }).corrects).toEqual([t1]);
      const registry = () =>
        rows<{ rebuild_sources: string | null }>(storeFile(), 'SELECT rebuild_sources FROM memory_scopes WHERE scope_id = ?', [keyOf(alice)]);
      // The surviving trace of the deleted page, and the correction, which the next compile reads by id too.
      expect(JSON.parse(registry()[0].rebuild_sources!)).toEqual([t2, result.correctionTraceId]);

      const calls = s.seen.length;
      await a.memory!.compileWiki();
      expect(s.seen).toHaveLength(calls + 1);
      const merge = JSON.stringify(s.seen.at(-1)!.messages);
      expect(merge).toContain('WREN-9');
      expect(merge).toContain('A canary, lovely.');
      expect(merge).not.toContain('LARK-7');
      expect(pagesOf(keyOf(alice))).toHaveLength(1);
      expect(registry()).toEqual([{ rebuild_sources: null }]);
    });

    /** Alice's turn and its compiled page; the id of what she said. */
    async function correctable(): Promise<{ a: SouledAgent; t1: string }> {
      const { a } = await open({}, [reply.text('A canary, lovely.'), reply.text('The user keeps a canary named LARK-7.')]);
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      const t1 = saidOf(keyOf(alice)).find((trace) => trace.content === 'My canary is LARK-7.')!.id;
      await a.memory!.compileWiki();
      expect(pagesOf(keyOf(alice))).toHaveLength(1);
      return { a, t1 };
    }
    const correctionsOf = (key: string) => saidOf(key).filter((trace) => (JSON.parse(trace.tags) as string[]).includes('correction'));

    it('finishes a correction whose page could not be deleted, when it is made again', async () => {
      const { a, t1 } = await correctable();
      vi.spyOn(a.memory!, 'deletePageRows').mockRejectedValueOnce(new Error('the page is held'));
      const correction = { traceIds: [t1], text: 'My canary is WREN-9.' };
      await expect(a.correctUserMemory!('alice', correction)).rejects.toThrow('the page is held');

      // The same call made again is not refused: it deletes the page that still says what t1 said.
      const again = await a.correctUserMemory!('alice', correction);
      expect(again.deleted).toBe(1);
      expect(pagesOf(keyOf(alice))).toEqual([]);
      expect(rows(storeFile(), 'SELECT id FROM memory_traces WHERE id = ?', [t1])).toEqual([]);
      expect(correctionsOf(keyOf(alice)).map((trace) => trace.content)).toEqual(['My canary is WREN-9.']);
      expect(rows(storeFile(), "SELECT id FROM memory_traces WHERE content LIKE '%LARK-7%'")).toEqual([]);
    });

    it('finishes a correction whose new statement could not be filed, when it is made again', async () => {
      const { a, t1 } = await correctable();
      vi.spyOn(a.memory!, 'remember').mockRejectedValueOnce(new Error('the store is busy'));
      const correction = { traceIds: [t1], text: 'My canary is WREN-9.' };
      await expect(a.correctUserMemory!('alice', correction)).rejects.toThrow('the store is busy');

      const again = await a.correctUserMemory!('alice', correction);
      expect(again.deleted).toBe(1);
      expect(pagesOf(keyOf(alice))).toEqual([]);
      expect(rows(storeFile(), 'SELECT id FROM memory_traces WHERE id = ?', [t1])).toEqual([]);
      expect(correctionsOf(keyOf(alice)).map((trace) => trace.content)).toEqual(['My canary is WREN-9.']);
    });

    it('keeps a correction whose words are those of a trace it replaces', async () => {
      const { a } = await open({ compile: false });
      await turn(a, 's1', 'alice', 'I live in Lisbon.');
      await turn(a, 's1', 'alice', 'I live in Porto.');
      const t1 = saidOf(keyOf(alice)).find((trace) => trace.content === 'I live in Lisbon.')!.id;
      const t2 = saidOf(keyOf(alice)).find((trace) => trace.content === 'I live in Porto.')!.id;

      // The store keeps one trace for words a person's memory already holds: the correction's words are t2's.
      const result = await a.correctUserMemory!('alice', { traceIds: [t1, t2], text: 'I live in Porto.' });
      expect(result.correctionTraceId).toBe(t2);
      expect(result.deleted).toBe(1);
      expect(rows(storeFile(), 'SELECT id FROM memory_traces WHERE id = ?', [t1])).toEqual([]);
      const [kept] = rows<{ content: string; deleted: number; tags: string; metadata: string }>(
        storeFile(),
        'SELECT content, deleted, tags, metadata FROM memory_traces WHERE id = ?',
        [result.correctionTraceId],
      );
      expect(kept).toMatchObject({ content: 'I live in Porto.', deleted: 0 });
      expect(JSON.parse(kept.tags) as string[]).toContain('correction');
      expect((JSON.parse(kept.metadata) as { corrects?: string[] }).corrects).toEqual([t1, t2]);

      const doc = await a.exportUserMemory!('alice');
      const texts = doc.traces.map((trace) => trace.text);
      expect(texts).toContain('I live in Porto.');
      expect(texts).not.toContain('I live in Lisbon.');
      expect(doc.traces.find((trace) => trace.id === t2)!.tags).toContain('correction');
    });

    it('marks a reused trace stored in the same millisecond as the correction', async () => {
      // The clock the store stamps traces by does not move: the turn and the correction share one millisecond.
      vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
      const { a } = await open({ compile: false });
      await turn(a, 's1', 'alice', 'I live in Porto.');
      const t = saidOf(keyOf(alice)).find((trace) => trace.content === 'I live in Porto.')!.id;

      const result = await a.correctUserMemory!('alice', { traceIds: [t], text: 'I live in Porto.' });
      expect(result).toMatchObject({ correctionTraceId: t, deleted: 0 });
      const [kept] = rows<{ deleted: number; tags: string; metadata: string }>(
        storeFile(),
        'SELECT deleted, tags, metadata FROM memory_traces WHERE id = ?',
        [t],
      );
      expect(kept.deleted).toBe(0);
      expect(JSON.parse(kept.tags) as string[]).toContain('correction');
      expect((JSON.parse(kept.metadata) as { corrects?: string[] }).corrects).toEqual([t]);
    });

    it('deletes nothing when the correction is gone before it is marked, and finishes when made again', async () => {
      const { a } = await open({ compile: false });
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      const t1 = saidOf(keyOf(alice)).find((trace) => trace.content === 'My canary is LARK-7.')!.id;
      // As a retention sweep that runs past the person's chain at close() can delete it between the filing and the mark.
      vi.spyOn(a.memory!, 'markCorrection').mockResolvedValueOnce(false);
      const correction = { traceIds: [t1], text: 'My canary is WREN-9.' };
      await expect(a.correctUserMemory!('alice', correction)).rejects.toThrow('the correction is no longer stored');
      expect(rows(storeFile(), 'SELECT id FROM memory_traces WHERE id = ? AND deleted = 0', [t1])).toHaveLength(1);

      const again = await a.correctUserMemory!('alice', correction);
      expect(again.deleted).toBe(1);
      expect(correctionsOf(keyOf(alice)).map((trace) => trace.id)).toEqual([again.correctionTraceId]);
    });

    it('records every trace a reused correction replaced, and has the next compile read it', async () => {
      const { a } = await open({ compile: false });
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');
      await turn(a, 's1', 'alice', 'My canary is LARK-8.');
      const t1 = saidOf(keyOf(alice)).find((trace) => trace.content === 'My canary is LARK-7.')!.id;
      const t3 = saidOf(keyOf(alice)).find((trace) => trace.content === 'My canary is LARK-8.')!.id;

      const first = await a.correctUserMemory!('alice', { traceIds: [t1], text: 'My canary is WREN-9.' });
      // The second correction's words are the first's: the store returns the first correction's trace.
      const second = await a.correctUserMemory!('alice', { traceIds: [t3], text: 'My canary is WREN-9.' });
      expect(second.correctionTraceId).toBe(first.correctionTraceId);
      expect(second.deleted).toBe(1);
      expect(rows(storeFile(), 'SELECT id FROM memory_traces WHERE id IN (?, ?)', [t1, t3])).toEqual([]);
      const [kept] = rows<{ tags: string; metadata: string }>(
        storeFile(),
        'SELECT tags, metadata FROM memory_traces WHERE id = ?',
        [second.correctionTraceId],
      );
      expect((JSON.parse(kept.tags) as string[]).filter((tag) => tag === 'correction')).toHaveLength(1);
      expect((JSON.parse(kept.metadata) as { corrects?: string[] }).corrects).toEqual([t1, t3]);
      const [registry] = rows<{ rebuild_sources: string | null }>(
        storeFile(),
        'SELECT rebuild_sources FROM memory_scopes WHERE scope_id = ?',
        [keyOf(alice)],
      );
      expect(JSON.parse(registry.rebuild_sources!) as string[]).toContain(second.correctionTraceId);
    });

    it('exports the turn just sent: the export waits for the writes the turn started', async () => {
      const { a } = await open({ compile: false });
      const memory = a.memory!;
      const remember = memory.remember.bind(memory);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      // The turn's two writes start when send() resolves and wait here until released.
      vi.spyOn(memory, 'remember').mockImplementation(async (...args: Parameters<typeof remember>) => {
        await held;
        return remember(...args);
      });
      await a.session('s1', { userId: 'alice' }).send('My name is Ada.');

      let settled = false;
      const exported = a.exportUserMemory!('alice').finally(() => {
        settled = true;
      });
      let waited = false;
      try {
        await new Promise((resolve) => setTimeout(resolve, 200));
        waited = !settled;
      } finally {
        release();
      }
      const doc = await exported;
      expect(waited).toBe(true);
      expect(doc.traces.map((trace) => trace.text)).toContain('My name is Ada.');
      expect(doc.traces.map((trace) => trace.speaker)).toEqual(['user', 'assistant']);
    });

    it("leaves the corrected words in neither file of the store", async () => {
      const { a, t1 } = await correctable();
      await a.correctUserMemory!('alice', { traceIds: [t1], text: 'My canary is WREN-9.' });

      // With the store still open: the log was emptied once the trace and the page were deleted.
      expect(fs.readFileSync(storeFile()).includes('LARK-7')).toBe(false);
      const log = `${storeFile()}-wal`;
      expect(fs.existsSync(log) && fs.readFileSync(log).includes('LARK-7')).toBe(false);
    });
  });

  describe('legacyMemory', () => {
    const me = { kind: 'user' as const, id: 'me' };
    const legacy = { attributeTo: 'me', reason: 'one-persons-machine' as const };
    const oldFile = () => path.join(dir, 'memory', 'concepts', 'old.md');
    const OLD = '---\nid: concepts/old\ntype: concept\nsummary: Old notes.\nsources:\n  - t-old\n---\nThe heron lives by the weir.\n';
    const owners = () => rows<{ owner_key: string }>(storeFile(), 'SELECT owner_key FROM memory_legacy_owner');
    const NOT_FOUND = 'No memory page found with id';

    beforeEach(() => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    /** A store an earlier version wrote: one compiled page under memory/, and one trace under the agent's plain scope. */
    async function seedLegacy(): Promise<void> {
      fs.mkdirSync(path.dirname(oldFile()), { recursive: true });
      fs.writeFileSync(oldFile(), OLD);
      const { a } = await open();
      await a.memory!.remember('old shared words about a heron', { type: 'episodic', scope: 'persona', scopeId: 'aria-1' });
      await a.close();
    }

    /** A store an earlier version wrote, whose one trace under the agent's plain scope was soft-deleted since. */
    async function seedForgottenLegacy(): Promise<void> {
      const { a } = await open();
      const old = await a.memory!.remember('old shared words about a heron', { type: 'episodic', scope: 'persona', scopeId: 'aria-1' });
      await a.memory!.forget(old.id);
      await a.close();
    }

    it('attributes a soft-deleted legacy trace, which its owner\'s deletion then deletes', async () => {
      await seedForgottenLegacy();
      const { a } = await open({ legacyMemory: legacy });
      // The row still holds its words: it is legacy memory to attribute, and to delete.
      expect(owners()).toEqual([{ owner_key: keyOf(me) }]);

      expect((await a.forgetUser!('me')).complete).toBe(true);
      expect(rows(storeFile(), "SELECT id FROM memory_traces WHERE scope = 'persona'")).toEqual([]);
    });

    it('names a soft-deleted legacy trace nobody owns as not reached', async () => {
      await seedForgottenLegacy();
      const { a } = await open();
      await turn(a, 's1', 'alice', 'My canary is LARK-7.');

      const report = await a.forgetUser!('alice');

      expect(report.stores).toContainEqual({ store: 'legacy memory under the agent scope', reached: false, reason: 'unattributed' });
      expect(report.complete).toBe(false);
    });

    it('counts an attributed owner without turns when opening a second subject', async () => {
      await seedLegacy();
      const { a } = await open({ legacyMemory: legacy, retention: undefined });
      expect(() => a.session('second', { userId: 'bob' })).toThrow(/set retention/);
    });

    it('counts an attributed owner after reopening without the attribution option', async () => {
      await seedLegacy();
      const earlier = await open({ legacyMemory: legacy, retention: undefined });
      await earlier.a.close();
      const { a } = await open({ retention: undefined });
      expect(() => a.session('second', { userId: 'bob' })).toThrow(/set retention/);
    });

    it('requires retention at open when a stored subject joins an attributed owner', async () => {
      await seedLegacy();
      const earlier = await open({ legacyMemory: legacy });
      await turn(earlier.a, 'second', 'bob', 'new words from another person');
      await earlier.a.close();
      await expect(open({ retention: undefined })).rejects.toThrow(/set retention/);
    });

    it('attributes old memory to the one user, who recalls, reads, lists and exports it', async () => {
      await seedLegacy();
      const { a, s } = await open({ legacyMemory: legacy, retention: undefined }, [
        reply.text('Noted.'),
        reply.tools([{ id: 'c1', name: 'read_memory_page', args: { id: 'concepts/old' } }]),
        reply.text('Read.'),
        reply.tools([{ id: 'c2', name: 'read_memory_page', args: { list: true } }]),
        reply.text('Listed.'),
      ]);
      expect(owners()).toEqual([{ owner_key: keyOf(me) }]);
      const attributed = lines('memory.legacy_attributed');
      expect(attributed).toHaveLength(1);
      expect(attributed[0]).toMatchObject({ traces: 1, pages: 1 });

      const first = s.seen.length;
      await a.session('s1', { userId: 'me' }).send('What do you know about the heron?');
      expect(recallBlockIn(s.seen[first])).toContain('old^shared^words^about^a^heron');
      await a.session('s2', { userId: 'me' }).send('Read the old notes.');
      expect(toolAnswerIn(s.seen.at(-1)!)).toContain('The heron lives by the weir.');
      await a.session('s3', { userId: 'me' }).send('Which pages are there?');
      expect(toolAnswerIn(s.seen.at(-1)!)).toContain('concepts/old');

      const doc = await a.exportUserMemory!('me');
      expect(doc.traces.map((trace) => trace.text)).toContain('old shared words about a heron');
      expect(doc.pages.map((page) => page.id)).toContain('concepts/old');
    });

    it("gives none of it to a user who comes later, and that user's deletion does not name it", async () => {
      await seedLegacy();
      const earlier = await open({ legacyMemory: legacy });
      await turn(earlier.a, 's1', 'me', 'hello');
      await earlier.a.close();

      const { a, s } = await open({ legacyMemory: legacy }, [
        reply.text('Nothing yet.'),
        reply.tools([{ id: 'c1', name: 'read_memory_page', args: { id: 'concepts/old' } }]),
        reply.text('Done.'),
      ]);
      expect(owners()).toEqual([{ owner_key: keyOf(me) }]);
      const first = s.seen.length;
      await a.session('s2', { userId: 'bob' }).send('What do you remember about the heron?');
      expect(recallBlockIn(s.seen[first]) ?? '').not.toContain('heron');
      await a.session('s3', { userId: 'bob' }).send('Read the old notes.');
      const answered = toolAnswerIn(s.seen.at(-1)!);
      expect(answered).toContain(NOT_FOUND);
      expect(answered).not.toContain('weir');
      expect((await a.exportUserMemory!('bob')).traces.map((trace) => trace.text)).not.toContain('old shared words about a heron');

      const report = await a.forgetUser!('bob');
      expect(report.stores.some((entry) => entry.store.startsWith('legacy memory'))).toBe(false);
      expect(report.complete).toBe(true);
      expect(fs.readFileSync(oldFile(), 'utf8')).toBe(OLD);
    });

    it("the owner's deletion takes the old memory", async () => {
      await seedLegacy();
      const { a } = await open({ legacyMemory: legacy });
      await turn(a, 's1', 'me', 'hello');

      const report = await a.forgetUser!('me');
      expect(rows(storeFile(), "SELECT id FROM memory_traces WHERE scope = 'persona'")).toEqual([]);
      expect(fs.existsSync(oldFile())).toBe(false);
      expect(owners()).toEqual([]);
      expect(report.stores).toContainEqual(expect.objectContaining({ store: 'legacy memory attributed to the user', reached: true }));
      expect(JSON.stringify(report.stores)).not.toContain('unattributed');
      expect(report.complete).toBe(true);
    });

    it.each<[string, (a: SouledAgent) => Promise<unknown>]>([
      ['an anonymous session', (a) => turn(a, 's1', undefined, 'hello')],
      [
        'a trace that names another user',
        (a) => a.memory!.remember('bob said this', { type: 'episodic', scope: 'persona', scopeId: 'aria-1', metadata: { turnUserId: 'bob' } }),
      ],
      ['another forgotten subject', (a) => a.memory!.markForgotten(bob)],
    ])('refuses a store that records %s', async (_case, plant) => {
      await seedLegacy();
      const earlier = await open();
      await plant(earlier.a);
      await earlier.a.close();

      await expect(open({ legacyMemory: legacy })).rejects.toThrow(/records memory of another person or session/);
      expect(owners()).toEqual([]);
    });

    it('refuses a store that records another learner', async () => {
      await seedLegacy();
      const db = new Database(storeFile());
      try {
        db.exec(LEARNING_SCHEMA_DDL);
        db.prepare(
          `INSERT INTO agentos_learning_sessions
           (namespace, agent_key, session_id, user_id, kind, persona_id, conversation_ids, brain_ids, started_at, version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run('', 'aria-1', 's', 'bob', 'learner', 'p', '[]', '[]', new Date().toISOString(), 1);
      } finally {
        db.close();
      }

      await expect(open({ legacyMemory: legacy })).rejects.toThrow(/records memory of another person or session/);
      expect(owners()).toEqual([]);
    });

    it('does not move an attribution', async () => {
      await seedLegacy();
      const earlier = await open({ legacyMemory: legacy });
      await earlier.a.close();

      await expect(open({ legacyMemory: { attributeTo: 'you', reason: 'one-persons-machine' } })).rejects.toThrow(
        /attributed to another user/,
      );
      expect(owners()).toEqual([{ owner_key: keyOf(me) }]);
    });

    it('never attributes a page it cannot read', async () => {
      await seedLegacy();
      const brokenFile = path.join(dir, 'memory', 'concepts', 'broken.md');
      const broken = '---\nsources: [\n---\nbody';
      fs.writeFileSync(brokenFile, broken);
      const { a, s } = await open({ legacyMemory: legacy }, [
        reply.tools([{ id: 'c1', name: 'read_memory_page', args: { id: 'concepts/broken' } }]),
        reply.text('Done.'),
      ]);
      expect(lines('memory.legacy_attributed')[0]).toMatchObject({ traces: 1, pages: 1 });

      await a.session('s1', { userId: 'me' }).send('Read the broken page.');
      expect(toolAnswerIn(s.seen.at(-1)!)).toContain(NOT_FOUND);

      const report = await a.forgetUser!('me');
      expect(report.stores).toContainEqual({ store: 'legacy memory under the agent scope', reached: false, reason: 'unattributed' });
      expect(report.complete).toBe(false);
      expect(fs.readFileSync(brokenFile, 'utf8')).toBe(broken);
      expect(fs.existsSync(oldFile())).toBe(false);
    });

    it('refuses a name that is no one, and a forgotten one', async () => {
      await seedLegacy();
      for (const legacyMemory of [
        { attributeTo: 'guest', reason: 'one-persons-machine' },
        { attributeTo: '', reason: 'one-persons-machine' },
        { attributeTo: 'me', reason: 'shared' },
      ]) {
        await expect(open({ legacyMemory: legacyMemory as never })).rejects.toThrow(/an id that names one person/);
      }

      const earlier = await open();
      await earlier.a.memory!.markForgotten(me);
      await earlier.a.close();
      await expect(open({ legacyMemory: legacy })).rejects.toThrow(/has forgotten/);
      expect(owners()).toEqual([]);
    });
  });
});
