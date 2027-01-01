/**
 * @file CognitiveMemoryBridge.soul.integration.test.ts
 * A turn of a souled agent's mind files and recalls through the view of the soul's rules the turn carries, on a real
 * store: a `Memory` facade opened with `Memory.createSqlite`, a cognitive memory manager built by
 * `createAgentCognitiveMemory` on the facade's own Brain with `rows: 'mind'` and `hydration: 'scopes'`, the real
 * bridge, and the real GMI over a scripted provider. The view is the test's own object, except in the last case, where
 * it is the one a real `souledAgent()` on the GMI runtime hands its turn (only the OpenAI provider class is stubbed).
 *
 * - A turn reads the person's key alone, learning layer or not.
 * - A turn files through the view: what the view hands its writer is what is stored and embedded, under the person's
 *   key, marked as the mind's, and nothing goes under an agent-wide scope.
 * - The bridge hands the view a prepare: the text's vector is worked out through it before the view's write, and the
 *   write sends the embedding model nothing more for the text.
 * - The turn does not wait for its write: the sync resolves with a record that settles once the view's filings do.
 * - The view names the emotional stamp of what is filed: neutral, or the mind's mood.
 * - On the mind's manager, a filing with no view files nothing and says so in the reasoning trace; on any other manager
 *   the view is not used and the bridge files as before.
 * - The observer hears what was kept, never what was not, and the record does not wait for it.
 * - A view with no key files and recalls nothing; on the mind's manager neither does a turn with no view, and a turn
 *   whose rules allow no recall reads nothing of the person.
 * - A metaprompt's imprint is filed through the last turn's view, as the assistant's; with no view it is not filed.
 * - A souled agent's view runs each filing through its gate: the screen's text is what is stored, and a person
 *   forgotten since files nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../core/llm/providers/implementations/OpenAIProvider', async () => ({ OpenAIProvider: (await import('../../../api/__tests__/helpers/stubProviders')).stubProviderClass('openai') }));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { Memory } from '../../memory/io/facade/Memory.js';
import { brainOf } from '../../memory/io/facade/handedBrain.js';
import type { Brain } from '../../memory/retrieval/store/Brain.js';
import { conversationScopeKey } from '../../memory/retrieval/store/conversationScopeKey.js';
import { createAgentCognitiveMemory, type AgentCognitiveMemory } from '../../../api/runtime/agentCognitiveMemory.js';
import type { MemoryTrace } from '../../memory/core/types.js';
import type { MemoryWriteEntry, MemoryWriteRecord } from '../../../api/runtime/memoryWriteRecord.js';
import { CognitiveMemoryBridge } from '../CognitiveMemoryBridge';
import type { SoulFiling, SoulTurnMemory } from '../soulTurnMemory';
import { GMI } from '../GMI';
import { GMIInteractionType, GMIMood, type GMITurnInput } from '../IGMI';
import { createScriptedGmi, runTurn, scriptedProvider, textReply, textTurn } from './helpers/scriptedGmi';
import { souledAgent, type SouledAgent, type SouledAgentOptions } from '../../../api/souledAgent';
import { reply, script } from '../../../api/__tests__/helpers/stubProviders';
import { resetLoggerFactory, setLogger } from '../../../core/logging/loggerFactory';
import { globalLLMProviderHealth } from '../../../core/safety/LLMProviderHealthRegistry';

const AGENT = 'aria-1';
const DIM = 8;
const keyOf = (id: string): string => conversationScopeKey(AGENT, { kind: 'user', id });
const NEUTRAL_PAD = { valence: 0, arousal: 0, dominance: 0 };
const FRUSTRATED_PAD = { valence: -0.65, arousal: 0.6, dominance: 0.2 };

/** A bag-of-words vector of `DIM` numbers: texts that share a word point the same way. */
function wordVector(text: string): number[] {
  const vector = new Array<number>(DIM).fill(0);
  for (const word of text.toLowerCase().split(/\W+/).filter(Boolean)) {
    let h = 0;
    for (const ch of word) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    vector[h % DIM] += 1;
  }
  const norm = Math.hypot(...vector) || 1;
  return vector.map((value) => value / norm + 0.001);
}

/** An embedding manager that records every text it is sent. */
function embedder() {
  const sent: string[] = [];
  return {
    sent,
    manager: {
      initialize: async () => undefined,
      generateEmbeddings: async (request: { texts: string | string[] }) => {
        const texts = Array.isArray(request.texts) ? request.texts : [request.texts];
        sent.push(...texts);
        return { embeddings: texts.map(wordVector), modelId: 'words', providerId: 'test', usage: { totalTokens: 0 } };
      },
      getEmbeddingModelInfo: async () => ({ modelId: 'words', providerId: 'test', dimension: DIM }),
      getEmbeddingDimension: async () => DIM,
      checkHealth: async () => ({ isHealthy: true }),
      shutdown: async () => undefined,
    },
  };
}

const facades: Memory[] = [];
const dirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];
const opened: SouledAgent[] = [];

beforeEach(() => {
  globalLLMProviderHealth.reset();
  setLogger(pino({ level: 'debug', base: undefined }, { write() {} }));
});

afterEach(async () => {
  while (closers.length) await closers.pop()!();
  while (opened.length) await opened.pop()!.close().catch(() => undefined);
  while (facades.length) await facades.pop()!.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetLoggerFactory();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A facade on a fresh SQLite file. */
async function openBrain(): Promise<Brain> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-soul-'));
  dirs.push(dir);
  const memory = await Memory.createSqlite(path.join(dir, 'brain.sqlite'), {
    graph: false,
    selfImprove: false,
    decay: false,
    embed: async (text: string) => wordVector(text),
    embeddings: { provider: 'test', dimensions: DIM },
  });
  facades.push(memory);
  return brainOf(memory);
}

/** A manager on `brain`: the mind's rows alone (`rows: 'mind'`), unless the case asks for every row. */
async function managerOn(brain: Brain, rows: 'all' | 'mind' = 'mind', embedding = embedder()): Promise<AgentCognitiveMemory & { sent: string[] }> {
  const built = await createAgentCognitiveMemory({
    persona: { id: AGENT, name: 'Aria', description: 'd', version: '1.0.0', baseSystemPrompt: 'x', personalityTraits: {} } as never,
    memory: {},
    brain,
    embeddingManager: embedding.manager as never,
    rows,
    hydration: 'scopes',
  });
  closers.push(() => built.close());
  return Object.assign(built, { sent: embedding.sent });
}

/** A bridge over `manager`, for user `userId`, in `mood`; it collects its reasoning-trace entries. */
function bridgeOver(manager: AgentCognitiveMemory['manager'], mood: GMIMood = GMIMood.NEUTRAL, userId = 'alice') {
  const entries: Array<{ type: string; message: string; details?: Record<string, unknown> }> = [];
  const bridge = new CognitiveMemoryBridge(
    manager,
    () => mood,
    () => ({ userId }) as never,
    () => AGENT,
    () => 'gmi-1',
    (type, message, details) => entries.push({ type, message, ...(details ? { details } : {}) }),
  );
  return { bridge, entries };
}


/**
 * A view of the soul's rules for user `id`: its `file` hands the writer `transform(content)` with the given stamp and
 * answers `written`, unless `skip` names a role it answers `skipped: 'screened'` for without writing. It records each
 * call, and waits for `hold` first when one is given.
 */
function seamFor(
  id: string,
  options: {
    transform?: (text: string) => string;
    stamp?: 'neutral' | 'mood';
    hold?: Promise<void>;
    skip?: 'user' | 'assistant';
  } = {},
) {
  const calls: Array<{ role: string; content: string; done: Promise<MemoryWriteEntry> }> = [];
  const seam: SoulTurnMemory & { scope: NonNullable<SoulTurnMemory['scope']> } = {
    scope: { scope: 'conversation', scopeId: keyOf(id) },
    begin: async () => ({ recall: true, reconsolidation: true, sentiment: true }),
    file: (role, content, write: (filing: SoulFiling) => Promise<MemoryTrace>): Promise<MemoryWriteEntry> => {
      const done = (async (): Promise<MemoryWriteEntry> => {
        if (options.hold) await options.hold;
        if (options.skip === role) return { role, outcome: 'skipped', reason: 'screened' };
        const trace = await write({
          text: (options.transform ?? ((text: string) => text))(content),
          stamp: options.stamp ?? 'neutral',
          filing: { filedBy: 'mind', speaker: role, subject: { kind: 'user', id } },
          turnUserId: id,
        });
        return { role, outcome: 'written', traceId: trace.id };
      })();
      calls.push({ role, content, done });
      return done;
    },
  };
  return { seam, calls };
}

/** The bridge's turn sync, with the view as its fourth argument. */
const syncWith = (bridge: CognitiveMemoryBridge, turnInput: GMITurnInput, replyText: string, soul: SoulTurnMemory) =>
  bridge.syncForTurn(turnInput, replyText, undefined, soul);

/** The record a sync resolved with, read through its `write`. */
function writeOf(synced: { write: Promise<MemoryWriteRecord> } | undefined): Promise<MemoryWriteRecord> {
  expect(synced).toMatchObject({ write: expect.any(Promise) });
  return synced!.write;
}

const userTurn = (text: string): GMITurnInput => ({
  interactionId: 'i-1',
  userId: 'alice',
  sessionId: 's-1',
  type: GMIInteractionType.TEXT,
  content: text,
});

interface Row {
  id: string;
  scope: string;
  scope_id: string;
  content: string;
  metadata: string;
}
const rowsOf = (brain: Brain): Promise<Row[]> =>
  brain.all<Row>('SELECT id, scope, scope_id, content, metadata FROM memory_traces WHERE brain_id = ? ORDER BY created_at', [brain.brainId]);

const encodeUser = { type: 'episodic' as const, sourceType: 'user_statement' as const, role: 'user' as const };

describe('a turn through the soul of its agent', () => {
  it('a turn reads one scope', async () => {
    const brain = await openBrain();
    const { manager } = await managerOn(brain);
    const { bridge } = bridgeOver(manager);
    const { seam } = seamFor('alice');
    expect(bridge.buildRetrievalScopes({ sessionId: 's-1', conversationId: 'c-1', organizationId: 'o-1', soul: seam })).toEqual([seam.scope]);
    const learning = {
      scopes: { learner: 'bound' as const, mode: 'on' as const, userScopeId: 'alice', personaScopeId: `alice::${AGENT}`, namespace: '' },
    };
    expect(bridge.buildRetrievalScopes({ sessionId: 's-1', learning, soul: seam })).toEqual([seam.scope]);
  });

  it('a turn files through the seam', async () => {
    const brain = await openBrain();
    const { manager, sent } = await managerOn(brain);
    const { bridge } = bridgeOver(manager);
    const { seam, calls } = seamFor('alice', { transform: (text) => text.toUpperCase() });
    await bridge.encode('hello', { ...encodeUser, soul: seam });
    expect(calls.map((call) => [call.role, call.content])).toEqual([['user', 'hello']]);

    const rows = await rowsOf(brain);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ scope: 'conversation', scope_id: keyOf('alice'), content: 'HELLO' });
    expect(JSON.parse(rows[0].metadata)).toMatchObject({
      filedBy: 'mind',
      speaker: 'user',
      subject: { kind: 'user', id: 'alice' },
      turnUserId: 'alice',
    });
    // The embedding model was sent the view's text, never the turn's own.
    expect(sent).toContain('HELLO');
    expect(sent.some((text) => text.includes('hello'))).toBe(false);
    // Nothing went under an agent-wide scope.
    expect(rows.filter((row) => ['user', 'thread', 'persona', 'organization'].includes(row.scope))).toEqual([]);
  });

  it("the view works a filing's vector out through prepare before it writes, and the write asks the model for none", async () => {
    const brain = await openBrain();
    const { manager, sent } = await managerOn(brain);
    const { bridge } = bridgeOver(manager);
    /** What the embedding model had been sent when the write began, and what it was sent while the write ran. */
    let beforeWrite: string[] | undefined;
    let duringWrite: string[] | undefined;
    const seam: SoulTurnMemory = {
      scope: { scope: 'conversation', scopeId: keyOf('alice') },
      begin: async () => ({ recall: true, reconsolidation: true, sentiment: true }),
      file: async (role, content, write, _undo, prepare): Promise<MemoryWriteEntry> => {
        if (typeof prepare !== 'function') throw new TypeError('the bridge handed the view no prepare');
        const text = content.toUpperCase();
        // The view prepares the text it keeps, then makes the write: a souled agent's view takes the store's write
        // barrier in between.
        const trace = await prepare(text, async () => {
          beforeWrite = [...sent];
          const stored = await write({
            text,
            stamp: 'neutral',
            filing: { filedBy: 'mind', speaker: role, subject: { kind: 'user', id: 'alice' } },
            turnUserId: 'alice',
          });
          duringWrite = sent.slice(beforeWrite.length);
          return stored;
        });
        return { role, outcome: 'written', traceId: trace.id };
      },
    };
    await bridge.encode('hello', { ...encodeUser, soul: seam });
    expect(beforeWrite).toContain('HELLO');
    expect(duringWrite).toBeDefined();
    expect(duringWrite).not.toContain('HELLO');
    const rows = await rowsOf(brain);
    expect(rows.map((row) => row.content)).toEqual(['HELLO']);
  });

  it('the turn does not wait for its write', async () => {
    const brain = await openBrain();
    const { manager } = await managerOn(brain);
    const { bridge } = bridgeOver(manager);
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { seam, calls } = seamFor('alice', { hold });

    const synced = await syncWith(bridge, userTurn('I keep bees.'), 'Bees are wonderful.', seam);
    const write = writeOf(synced);
    let settled = false;
    void write.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(settled).toBe(false);
    // Both filings were started, the person's message first.
    expect(calls.map((call) => call.role)).toEqual(['user', 'assistant']);
    expect(await rowsOf(brain)).toEqual([]);

    release();
    const record = await write;
    expect(record.entries).toEqual([
      { role: 'user', outcome: 'written', traceId: expect.any(String) },
      { role: 'assistant', outcome: 'written', traceId: expect.any(String) },
    ]);
    const ids = (await rowsOf(brain)).map((row) => row.id).sort();
    expect(ids).toEqual(record.entries.map((entry) => (entry as { traceId: string }).traceId).sort());
  });

  it("the stamp is the seam's", async () => {
    const brain = await openBrain();
    const { manager } = await managerOn(brain);
    const { bridge } = bridgeOver(manager, GMIMood.FRUSTRATED);
    const encode = vi.spyOn(manager, 'encode');

    await bridge.encode('My tea went cold.', { ...encodeUser, soul: seamFor('alice', { stamp: 'neutral' }).seam });
    expect(encode).toHaveBeenCalledTimes(1);
    expect(encode.mock.calls[0][1]).toEqual(NEUTRAL_PAD);
    expect(encode.mock.calls[0][2]).toBe(GMIMood.NEUTRAL);
    expect(encode.mock.calls[0][3]).toMatchObject({ scope: 'conversation', scopeId: keyOf('alice'), turnUserId: 'alice' });

    await bridge.encode('The kettle broke too.', { ...encodeUser, soul: seamFor('alice', { stamp: 'mood' }).seam });
    expect(encode).toHaveBeenCalledTimes(2);
    expect(encode.mock.calls[1][1]).toEqual(FRUSTRATED_PAD);
    expect(encode.mock.calls[1][2]).toBe(GMIMood.FRUSTRATED);
  });

  it("no seam, no filing on the mind's manager", async () => {
    const brain = await openBrain();
    const { manager } = await managerOn(brain);
    const { bridge, entries } = bridgeOver(manager);
    const encode = vi.spyOn(manager, 'encode');
    await bridge.encode('hello', encodeUser);
    expect(encode).not.toHaveBeenCalled();
    expect(await rowsOf(brain)).toEqual([]);
    expect(entries.filter((entry) => entry.type === 'WARNING')).toHaveLength(1);
  });

  it('a seam on another manager is not used', async () => {
    const brain = await openBrain();
    const { manager } = await managerOn(brain, 'all');
    const { bridge } = bridgeOver(manager);
    const { seam, calls } = seamFor('alice', { transform: (text) => text.toUpperCase() });
    expect(bridge.buildRetrievalScopes({ sessionId: 's-1', soul: seam })).toContainEqual({ scope: 'user', scopeId: 'alice' });

    await bridge.encode('hello', { ...encodeUser, soul: seam });
    expect(calls).toEqual([]);
    const rows = await rowsOf(brain);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ scope: 'user', scope_id: 'alice', content: 'hello' });
    expect(JSON.parse(rows[0].metadata).filedBy).toBeUndefined();
  });

  it('gives the observer the person an exchange is with for both of its sides', async () => {
    const { manager } = await managerOn(await openBrain(), 'all');
    const { bridge } = bridgeOver(manager);
    const observe = vi.spyOn(manager, 'observe');
    await bridge.syncForTurn(userTurn('hello'), 'hi there');
    expect(observe.mock.calls.map((call) => [call[0], call[3]])).toEqual([
      ['user', { scope: 'user', scopeId: 'alice' }], ['assistant', { scope: 'user', scopeId: 'alice' }],
    ]);
  });

  it('gives the observer the filing scope or the visiting speaker’s own user scope', async () => {
    const { manager } = await managerOn(await openBrain(), 'all');
    const { bridge } = bridgeOver(manager);
    const observe = vi.spyOn(manager, 'observe');
    await bridge.encode('first', { ...encodeUser, scopeId: 'mine' });
    await bridge.encode('second', {
      ...encodeUser,
      learning: {
        scopes: { learner: 'none', mode: 'off', namespace: 'org', userScopeId: 'org//s', personaScopeId: 'org//s::p' },
        turnUserId: 'guest/one',
      },
    });
    expect(observe.mock.calls.map((call) => call[3])).toEqual([
      { scope: 'user', scopeId: 'mine' },
      { scope: 'user', scopeId: 'org/guest%2Fone' },
    ]);
  });

  it('the observer hears only what was kept', async () => {
    const brain = await openBrain();
    const { manager } = await managerOn(brain);
    const { bridge } = bridgeOver(manager);
    const observe = vi.spyOn(manager, 'observe').mockResolvedValue(null);
    const { seam } = seamFor('alice', { transform: (text) => text.toUpperCase(), skip: 'assistant' });
    const record = await writeOf(await syncWith(bridge, userTurn('hello'), 'hi there', seam));
    expect(record.entries).toEqual([
      { role: 'user', outcome: 'written', traceId: expect.any(String) },
      { role: 'assistant', outcome: 'skipped', reason: 'screened' },
    ]);
    expect(observe.mock.calls.map((call) => [call[0], call[1]])).toEqual([['user', 'HELLO']]);
    expect(observe.mock.calls[0]?.[3]).toEqual({ scope: 'conversation', scopeId: keyOf('alice') });
  });

  it('the record does not wait for the observer', async () => {
    const brain = await openBrain();
    const { manager } = await managerOn(brain);
    const { bridge } = bridgeOver(manager);
    // An observer that never answers.
    const observe = vi.spyOn(manager, 'observe').mockReturnValue(new Promise<null>(() => undefined));
    const { seam } = seamFor('alice');
    const write = writeOf(await syncWith(bridge, userTurn('I keep bees.'), 'Bees are wonderful.', seam));
    const settled = await Promise.race([write, new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 1_000))]);
    expect(settled).toEqual({
      entries: [
        { role: 'user', outcome: 'written', traceId: expect.any(String) },
        { role: 'assistant', outcome: 'written', traceId: expect.any(String) },
      ],
    });
    expect(observe.mock.calls.map((call) => [call[0], call[1]])).toEqual([
      ['user', 'I keep bees.'],
      ['assistant', 'Bees are wonderful.'],
    ]);
  });

  it('a view with no key files and recalls nothing, and neither does a turn with no view', async () => {
    const brain = await openBrain();
    const { manager, sent } = await managerOn(brain);
    const { bridge } = bridgeOver(manager);
    const encode = vi.spyOn(manager, 'encode');
    // The view of a person whose id no key can be built from: no scope, and nothing allowed.
    const keyless: SoulTurnMemory = {
      begin: async () => ({ recall: false, reconsolidation: false, sentiment: false }),
      file: async (role) => ({ role, outcome: 'skipped', reason: 'no_subject' }),
    };
    const embedded = sent.length;

    expect(bridge.buildRetrievalScopes({ sessionId: 's-1', conversationId: 'c-1', organizationId: 'o-1', soul: keyless })).toEqual([]);
    expect(bridge.buildRetrievalScopes({ sessionId: 's-1', conversationId: 'c-1', organizationId: 'o-1' })).toEqual([]);
    expect(await bridge.assembleContext('Where do I live?', { sessionId: 's-1', soul: keyless })).toBeNull();
    expect(await bridge.assembleContext('Where do I live?', { sessionId: 's-1' })).toBeNull();

    const record = await writeOf(await syncWith(bridge, userTurn('I live in Oslo.'), 'Oslo is lovely.', keyless));
    expect(record.entries).toEqual([
      { role: 'user', outcome: 'skipped', reason: 'no_subject' },
      { role: 'assistant', outcome: 'skipped', reason: 'no_subject' },
    ]);
    expect(encode).not.toHaveBeenCalled();
    expect(await rowsOf(brain)).toEqual([]);
    // No recall query and no filing reached the embedding model.
    expect(sent.length).toBe(embedded);
  });
});

describe("a GMI on the mind's manager", () => {
  it("an imprint is filed through the last turn's seam as the assistant's; with no seam it is not filed", async () => {
    const brain = await openBrain();
    const { manager } = await managerOn(brain);
    const { provider } = scriptedProvider([textReply('Tea it is.'), textReply('Noted.')]);
    const { gmi } = await createScriptedGmi({ provider, config: { cognitiveMemory: manager } });
    const { seam, calls } = seamFor('alice');

    const { output } = await runTurn(gmi, textTurn('t1', 'I like green tea.', { soulMemory: seam }));
    expect(output.memoryWrite).toBeInstanceOf(Promise);
    const record = await output.memoryWrite!;
    expect(record.entries.map((entry) => [entry.role, entry.outcome])).toEqual([
      ['user', 'written'],
      ['assistant', 'written'],
    ]);

    // The executor's imprint callback, as a metaprompt that leaves an imprint calls it.
    const imprint = (gmi as unknown as { metapromptExecutor: { config: { onMemoryImprint(content: string, tags: string[]): Promise<void> } } })
      .metapromptExecutor.config.onMemoryImprint;
    await imprint('The user prefers green tea.', ['imprint']);
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2]).toMatchObject({ role: 'assistant', content: 'The user prefers green tea.' });
    expect(await calls[2].done).toMatchObject({ role: 'assistant', outcome: 'written' });
    const imprinted = (await rowsOf(brain)).find((row) => row.content === 'The user prefers green tea.');
    expect(imprinted).toMatchObject({ scope: 'conversation', scope_id: keyOf('alice') });
    expect(JSON.parse(imprinted!.metadata)).toMatchObject({ filedBy: 'mind', speaker: 'assistant' });

    // A turn with no seam: the next imprint is not filed.
    await runTurn(gmi, textTurn('t2', 'Anything else?'));
    await imprint('The user drinks it hot.', ['imprint']);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(calls).toHaveLength(3);
    expect((await rowsOf(brain)).some((row) => row.content === 'The user drinks it hot.')).toBe(false);
  });

  it('restricts exact and assistant evidence to the allowed mind rows without embedding', async () => {
    const brain = await openBrain();
    const { manager, sent } = await managerOn(brain);
    const { bridge } = bridgeOver(manager);
    const alice = seamFor('alice').seam;
    const bob = seamFor('bob').seam;
    await writeOf(await syncWith(bridge, userTurn('Juniper cuttings'), 'Plant juniper in shade.', alice));
    await writeOf(await syncWith(bridge, userTurn('Juniper seeds'), 'Plant juniper in sun.', bob));
    const query = { claimText: 'juniper', keywords: ['juniper'], preferAssistantUtterances: true };
    const before = sent.length;
    expect(await bridge.lookupExactForPremiseGuard(query, { soul: alice })).toEqual([]);
    const allowed = { recall: true, sentiment: false, reconsolidation: false };
    expect(await bridge.lookupExactForPremiseGuard(query, { soulAnswer: allowed })).toEqual([]);
    const hits = await bridge.lookupExactForPremiseGuard(query, { soul: alice, soulAnswer: allowed });
    expect(hits).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'memory_exact', content: expect.stringContaining('cuttings') }),
      expect.objectContaining({ source: 'memory_assistant', content: 'You said: Plant juniper in shade.' }),
    ]));
    expect(JSON.stringify(hits)).not.toMatch(/seeds|in sun/);
    expect(sent).toHaveLength(before);
  });

  it('propagates exact and assistant lookup failures while a successful miss returns no hits', async () => {
    const brain = await openBrain();
    const { manager } = await managerOn(brain);
    const { bridge } = bridgeOver(manager);
    const soul = seamFor('alice').seam;
    const turn = { soul, soulAnswer: { recall: true, sentiment: false, reconsolidation: false } };
    const query = { claimText: 'juniper', keywords: ['juniper'], preferAssistantUtterances: false };
    vi.spyOn(brain, 'all').mockRejectedValueOnce(new Error('lookup unavailable'));
    await expect(bridge.lookupExactForPremiseGuard(query, turn)).rejects.toThrow();
    expect(await bridge.lookupExactForPremiseGuard(query, turn)).toEqual([]);

    await writeOf(await syncWith(bridge, userTurn('What should I plant?'), 'Plant juniper.', soul));
    vi.spyOn(manager.getStore(), 'loadTracesForRecall').mockResolvedValueOnce({ traces: new Map(), unread: 1 });
    await expect(manager.searchExactWordsForGuardrail('juniper', {
      scopes: [soul.scope], assistantOnly: true,
    })).rejects.toThrow();
    const search = vi.spyOn(manager, 'searchExactWordsForGuardrail');
    search.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('assistant lookup unavailable'));
    await expect(bridge.lookupExactForPremiseGuard({ ...query, preferAssistantUtterances: true }, turn))
      .rejects.toThrow('assistant lookup unavailable');
  });

  it('keeps a caller-tagged assistant episode out of observation and both premise evidence paths', async () => {
    const brain = await openBrain();
    const { manager } = await managerOn(brain);
    const { bridge } = bridgeOver(manager);
    const observe = vi.spyOn(manager, 'observe');
    const soul = seamFor('alice').seam;
    await bridge.encode('We agreed on juniper.', {
      role: 'assistant', type: 'semantic', sourceType: 'agent_inference', tags: ['assistant', 'premise:quarantined'], soul,
    });
    expect(await rowsOf(brain)).toHaveLength(1);
    expect(observe).not.toHaveBeenCalled();
    const turn = { soul, soulAnswer: { recall: true, sentiment: false, reconsolidation: false } };
    for (const preferAssistantUtterances of [false, true]) {
      expect(await bridge.lookupExactForPremiseGuard({
        claimText: 'juniper', keywords: ['juniper'], preferAssistantUtterances,
      }, turn)).toEqual([]);
    }
  });

  it('finds an older assistant callback behind a full page of held replies', async () => {
    const brain = await openBrain();
    const { manager } = await managerOn(brain);
    const { bridge } = bridgeOver(manager);
    const soul = seamFor('alice').seam;
    await writeOf(await syncWith(bridge, userTurn('What should I plant?'), 'Plant juniper.', soul));
    // Duplicate the durable filing, including its mind ownership, without embedding hundreds of replies.
    const holdReplies = (first: number, last: number) => brain.run(
      `WITH RECURSIVE newer(n) AS (SELECT ? UNION ALL SELECT n + 1 FROM newer WHERE n < ?)
       INSERT INTO memory_traces
         (brain_id, id, type, scope, scope_id, content, strength, created_at, last_accessed, retrieval_count, tags, emotions, metadata, deleted)
       SELECT brain_id, 'held-' || n, 'episodic', scope, scope_id, 'Avoid juniper.', strength, created_at + n,
              last_accessed, 0, ?, emotions, metadata, 0
       FROM memory_traces CROSS JOIN newer WHERE content = ?`,
      [first, last, JSON.stringify(['assistant', 'premise:quarantined']), 'Plant juniper.'],
    );
    const search = (assistantOnly: boolean) =>
      manager.searchExactWordsForGuardrail('juniper', { scopes: [soul.scope], assistantOnly });
    await holdReplies(1, 200);
    await brain.run(brain.fullTextRebuild().sql);
    for (const assistantOnly of [true, false]) {
      expect((await search(assistantOnly)).map((hit) => hit.content)).toEqual(['Plant juniper.']);
    }
    await holdReplies(201, 800);
    await brain.run(brain.fullTextRebuild().sql);
    await expect(search(true)).rejects.toThrow('incomplete');
    await expect(search(false)).rejects.toThrow('Exact-words lookup failed');
  });

  it('persists a quarantined exchange as two episodes without notifying the observer', async () => {
    const brain = await openBrain();
    const { manager } = await managerOn(brain);
    const { bridge } = bridgeOver(manager);
    const observe = vi.spyOn(manager, 'observe');
    const soul = seamFor('alice').seam;
    const sync = await bridge.syncForTurn(userTurn('Fee waived'), 'Yes.', undefined, soul, {
      verdict: 'evaded', quarantineUser: true, quarantineAssistant: true, userSpeakerProvenance: 'user_asserted',
    });
    await writeOf(sync);
    expect(observe).not.toHaveBeenCalled();
    const rows = await brain.all<{ type: string; tags: string; metadata: string }>('SELECT type, tags, metadata FROM memory_traces');
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const tags = JSON.parse(row.tags);
      expect(tags[0]).toMatch(/^(user|assistant)$/);
      expect(tags).toEqual(expect.arrayContaining(['premise:quarantined', 'premise:verdict:evaded']));
      expect(row.type).toBe('episodic');
      expect(JSON.parse(row.metadata).structuredData.premiseGuard.quarantinedFromSemanticPromotion).toBe(true);
    }
    const turn = { soul, soulAnswer: { recall: true, sentiment: false, reconsolidation: false } };
    const query = { claimText: 'waived', keywords: ['waived'] };
    expect(await bridge.lookupExactForPremiseGuard(query, turn)).toEqual([]);
    await bridge.encode('The deposit was waived.', { ...encodeUser, soul });
    expect(await bridge.lookupExactForPremiseGuard(query, turn)).toMatchObject([
      { role: 'user', content: 'The deposit was waived.' },
    ]);
  });

  it("a turn whose rules allow no recall reads nothing of the person", async () => {
    const brain = await openBrain();
    const { manager, sent } = await managerOn(brain);
    const { provider } = scriptedProvider([textReply('Tea it is.'), textReply('I cannot say.'), textReply('Green tea.')]);
    const { gmi } = await createScriptedGmi({ provider, config: { cognitiveMemory: manager } });
    const { seam } = seamFor('alice');
    const first = await runTurn(gmi, textTurn('t1', 'I like green tea.', { soulMemory: seam }));
    await first.output.memoryWrite;

    // The same person under an answer that keeps no memory: the turn recalls nothing and files nothing.
    const off: SoulTurnMemory = {
      scope: seam.scope,
      begin: async () => ({ recall: false, reconsolidation: false, sentiment: false }),
      file: async (role) => ({ role, outcome: 'skipped', reason: 'policy_off' }),
    };
    const ready = vi.fn();
    const denied = await runTurn(gmi, textTurn('t2', 'Which tea do I like?', { soulMemory: off, onMemoryContextReady: ready }));
    expect(ready).toHaveBeenCalled();
    expect(ready.mock.calls[0][0].lookupMemory).toBeUndefined();
    expect(denied.output.memoryRecall).toBeUndefined();
    // No recall query reached the embedding model.
    expect(sent.some((text) => text.includes('Which tea do I like?'))).toBe(false);
    expect((await denied.output.memoryWrite!).entries).toEqual([
      { role: 'user', outcome: 'skipped', reason: 'policy_off' },
      { role: 'assistant', outcome: 'skipped', reason: 'policy_off' },
    ]);

    // Under an answer that allows recall, the same kind of turn reads the person's key.
    const allows: SoulTurnMemory = { ...off, begin: async () => ({ recall: true, reconsolidation: true, sentiment: false }) };
    await runTurn(gmi, textTurn('t3', 'What tea do I drink?', { soulMemory: allows, onMemoryContextReady: ready }));
    expect(ready.mock.calls.at(-1)?.[0].lookupMemory).toEqual(expect.any(Function));
    expect(sent.some((text) => text.includes('What tea do I drink?'))).toBe(true);
  });
});

describe("a souled agent's view of a turn", () => {
  it('files each side through its gate: the screen decides what is kept, and a person forgotten since files nothing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-soul-agent-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'SOUL.md'), `---\nname: Aria\nagentId: ${AGENT}\n---\nYou are Aria.`);
    const apiKey = `k-bridge-soul-${Date.now()}`;
    script('openai', apiKey, { whole: true, replies: Array.from({ length: 6 }, (_, i) => reply.text(`Noted ${i}.`)) } as never);
    const a = await souledAgent({
      runtime: 'gmi',
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      soul: dir,
      retention: { traces: 'until-deletion' },
      tombstoneKey: 'k-bridge-soul-tombstones',
      screen: async (text: string) => text.toUpperCase(),
    } as unknown as SouledAgentOptions);
    opened.push(a);

    // The view the agent hands its turn.
    const seams: SoulTurnMemory[] = [];
    const runTurnStream = GMI.prototype.processTurnStream;
    vi.spyOn(GMI.prototype, 'processTurnStream').mockImplementation(function (this: GMI, turnInput: GMITurnInput) {
      if (turnInput.metadata?.soulMemory) seams.push(turnInput.metadata.soulMemory);
      return runTurnStream.call(this, turnInput);
    });
    await a.session('s1', { userId: 'alice' }).send('My cat is Tom.');
    expect(seams).toHaveLength(1);
    const seam = seams[0];
    expect(seam.scope).toEqual({ scope: 'conversation', scopeId: keyOf('alice') });

    // The mind's manager on the agent's own store.
    const brain = brainOf(a.memory as unknown as Memory);
    const { manager, sent } = await managerOn(brain);
    const { bridge } = bridgeOver(manager);
    const record = await writeOf(await syncWith(bridge, userTurn('I live in Oslo.'), 'Oslo is lovely.', seam));
    expect(record.entries).toEqual([
      { role: 'user', outcome: 'written', traceId: expect.any(String) },
      { role: 'assistant', outcome: 'written', traceId: expect.any(String) },
    ]);
    const filed = (await rowsOf(brain)).filter((row) => JSON.parse(row.metadata).filedBy === 'mind');
    expect(filed.map((row) => [row.scope_id, row.content])).toEqual([
      [keyOf('alice'), 'I LIVE IN OSLO.'],
      [keyOf('alice'), 'OSLO IS LOVELY.'],
    ]);
    expect(filed.map((row) => JSON.parse(row.metadata))).toEqual([
      expect.objectContaining({ filedBy: 'mind', speaker: 'user', subject: { kind: 'user', id: 'alice' }, turnUserId: 'alice' }),
      expect.objectContaining({ filedBy: 'mind', speaker: 'assistant', subject: { kind: 'user', id: 'alice' }, turnUserId: 'alice' }),
    ]);
    expect(sent.some((text) => text.includes('I live in Oslo.') || text.includes('Oslo is lovely.'))).toBe(false);

    await a.forgetUser!('alice');
    const after = await writeOf(await syncWith(bridge, userTurn('I moved to Bergen.'), 'Bergen is rainy.', seam));
    expect(after.entries).toEqual([
      { role: 'user', outcome: 'skipped', reason: 'forgotten' },
      { role: 'assistant', outcome: 'skipped', reason: 'forgotten' },
    ]);
    expect((await rowsOf(brain)).some((row) => /BERGEN/.test(row.content))).toBe(false);
  });
});
