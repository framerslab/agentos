/**
 * @file learning-layer.forget.test.ts
 * Account deletion and the memory writes a layer takes back, over real memory. forgetUser commits the tombstone, then
 * deletes the user's traces in every memory manager and facade the layer holds (a second user's traces on another
 * user's session by turnUserId), then the user's learning rows, and names the stores it did not reach; another tenant's
 * user of the same id keeps everything; a write in flight reaches its verdict first and is deleted with the rest; with
 * a namespace, the user's plain-form traces are counted and named in one WARNING that names the tombstone, never the
 * user; a session another process holds stops rendering the forgotten learner's kept traits at its next turn; while a
 * memory store fails, the user's learning rows stay as the index a second call deletes the rest by, and a memory
 * manager that fails is not passed over by a delete through the host's storage adapter, which would leave its knowledge
 * graph's copies with no row to find them by. A memory write's
 * revert deletes what it created and restores what it deleted, can itself be reverted, and gives a user another process
 * forgets meanwhile nothing back; a crash's pending write is decided at the learner's next session by whether its traces
 * hold it, its undo leaving what a later write changed, and stays pending where the layer holds no facade of its brain;
 * the agent's chains with no learner, a second user's included, are read off the open's path, at most once per fifteen
 * minutes; and a write whose writer decides it while the recovery reads its traces stays as its writer decided it.
 */
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import pino from 'pino';
import { resetLoggerFactory, setLogger } from '../../../core/logging/loggerFactory';
import { randomUUID } from 'node:crypto';
import { createPostgresAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { Memory } from '../../memory/io/facade/Memory';
import { KnowledgeGraph } from '../../memory/retrieval/graph/knowledge/KnowledgeGraph';
import { Brain } from '../../memory/retrieval/store/Brain';
import { readTraceSnapshot } from '../../memory/retrieval/store/tracePersistence';
import { renderPersonalitySection } from '../../substrate/personas/personalityPrompt';
import {
  createLearningLayer,
  InMemoryLearningStore,
  type LearnerContext,
  type LearnerKey,
  type ProposalResult,
  type SessionSelfChange,
  type TurnInputForLearning,
} from '../index';
import { chainKeyOf, Ledger, tombstoneHash } from '../ledger/Ledger';
import { learnerScopeIds, taggedScopeId } from '../scopes';
import { adapterAt, closeMemory, facadeAt, liveContents, managerOnBrain, managerOver, MOOD, tempFile } from './helpers/memoryFixtures';

const PERSONA = { honesty: 0.9, extraversion: 0.8 };
const KEY: LearnerKey = { namespace: 'A', agentKey: 'tutor', userId: '42' };
const postgresUrl = process.env.AGENTOS_TEST_POSTGRES_URL;
const context = (over: Partial<LearnerContext> = {}): LearnerContext => ({ sessionId: 's-1', personaId: 'tutor', authoredTraits: PERSONA, ...over });
const turn = (over: Partial<TurnInputForLearning> = {}): TurnInputForLearning => ({
  turnId: 't-1',
  userId: '42',
  namespace: 'A',
  text: 'Hello.',
  modelIds: ['stub-model'],
  workflowSeat: false,
  ...over,
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeMemory();
});
const quiet = () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  return vi.spyOn(console, 'warn').mockImplementation(() => undefined);
};

/** A memory_add as the tool makes it: the trace's id named first, the write made through the session's recorder. */
function addThrough(
  memory: Memory,
  content: string,
  scope: 'user' | 'persona' | 'thread',
  scopeId: string,
  metadata?: Record<string, unknown>,
): SessionSelfChange<string> {
  const id = `mt-${Math.random().toString(36).slice(2, 10)}`;
  return {
    kind: 'memory_write',
    actor: 'tool:memory_add',
    subject: id,
    before: null,
    after: { created: [id], changed: [], deleted: [] },
    brainId: memory.brainId,
    apply: async () => (await memory.remember(content, { id, scope, scopeId, ...(metadata ? { metadata } : {}) })).id,
    undo: async (traceId) => {
      await memory.deleteTraces([traceId]);
    },
  };
}

/** A memory_update as the tool makes it: the trace's before-state read first, its new content set through the recorder. */
async function changeThrough(memory: Memory, traceId: string, content: string): Promise<SessionSelfChange<string>> {
  const before = (await memory.readTrace(traceId))!;
  return {
    kind: 'memory_write',
    actor: 'tool:memory_update',
    subject: traceId,
    before: { traces: [before] },
    after: { created: [], changed: [{ id: traceId, content }], deleted: [] },
    brainId: memory.brainId,
    apply: async () => {
      await memory.restoreTrace(traceId, { ...before, content });
      return traceId;
    },
    undo: async () => memory.restoreTrace(traceId, before),
  };
}

/** A memory_delete as the tool makes it: the trace's before-state read first, the trace forgotten through the recorder. */
async function deleteThrough(memory: Memory, traceId: string): Promise<SessionSelfChange<string>> {
  const before = (await memory.readTrace(traceId))!;
  return {
    kind: 'memory_write',
    actor: 'tool:memory_delete',
    subject: traceId,
    before: { traces: [before] },
    after: { created: [], changed: [], deleted: [traceId] },
    brainId: memory.brainId,
    apply: async () => {
      await memory.forget(traceId);
      return traceId;
    },
    undo: async () => memory.restoreTrace(traceId, before),
  };
}

const ledgerIdOf = (result: ProposalResult): string => {
  if (result.status !== 'kept') throw new Error(`the write was ${result.status}`);
  return result.ledgerId;
};

async function forgetFromCustomPrefix(adapter: StorageAdapter): Promise<void> {
  await Brain.openWithAdapter(adapter, { brainId: 'other-brain', tablePrefix: '' });
  await adapter.exec('CREATE TABLE host_memory_traces (brain_id TEXT, value TEXT)');
  await adapter.run('INSERT INTO host_memory_traces VALUES (?, ?)', ['tools-brain', 'fixture host row']);
  const memory = await Memory.createWithAdapter(adapter, {
    brainId: 'tools-brain', tablePrefix: 'tenant_', selfImprove: false, leaveAdapterOpen: true,
  });
  const store = new InMemoryLearningStore();
  try {
    const writer = createLearningLayer({ store, memoryTools: memory });
    const session = await writer.forLearner(KEY, context());
    await session.recordSelfChange!(addThrough(memory, 'Fixture memory.', 'user', learnerScopeIds(KEY, 'tutor').userScopeId), {
      learner: 'bound',
      namespace: 'A',
    });
    expect(await store.sessionRowsOf('A', '42')).not.toEqual([]);
  } finally {
    await memory.close();
  }
  const deleting = createLearningLayer({ store, storageAdapter: adapter });
  await Brain.openWithAdapter(adapter, { brainId: 'tools-brain', tablePrefix: '' });
  const ambiguous = await deleting.forgetUser('42', { namespace: 'A' });
  expect(ambiguous.stores).toContainEqual(expect.objectContaining({ store: 'learning store', reached: false }));
  expect(await store.sessionRowsOf('A', '42')).not.toEqual([]);
  expect(await adapter.all('SELECT content FROM tenant_memory_traces WHERE deleted = 0')).toEqual([{ content: 'Fixture memory.' }]);
  await adapter.run('DELETE FROM brain_meta WHERE brain_id = ?', ['tools-brain']);

  const report = await deleting.forgetUser('42', { namespace: 'A' });
  expect(report.stores).toContainEqual(expect.objectContaining({
    store: 'brain tools-brain on the host\'s storage adapter', reached: true, deleted: 1,
  }));
  expect(await adapter.all('SELECT content FROM tenant_memory_traces WHERE deleted = 0')).toEqual([]);
  expect(await adapter.all('SELECT value FROM host_memory_traces')).toEqual([{ value: 'fixture host row' }]);
  expect(await store.sessionRowsOf('A', '42')).toEqual([]);
}

describe('forgetUser', () => {
  it('finds a released custom-prefix Brain on a shared SQLite adapter', async () => {
    await forgetFromCustomPrefix(await adapterAt(tempFile()));
  });

  it.skipIf(!postgresUrl)('finds a released custom-prefix Brain on a shared PostgreSQL adapter', async () => {
    const segment = `learn_forget_${randomUUID().replaceAll('-', '')}`;
    const adapter = createPostgresAdapter({ connectionString: postgresUrl!, segment, typeParsers: { int8: 'number' } });
    const admin = createPostgresAdapter({ connectionString: postgresUrl! });
    try {
      await adapter.open();
      await forgetFromCustomPrefix(adapter);
    } finally {
      await adapter.close();
      await admin.open();
      try {
        await admin.exec(`DROP SCHEMA IF EXISTS "${segment}" CASCADE`);
      } finally {
        await admin.close();
      }
    }
  });

  it("deletes the user's traces in every manager and facade, then the user's learning rows, and keeps another tenant's", async () => {
    quiet();
    const { manager, brain: managerBrain } = await managerOver(tempFile(), 'agent-1');
    const { memory: tools, brain: toolsBrain } = await facadeAt(tempFile(), 'tools-brain');
    const store = new InMemoryLearningStore();
    const layer = createLearningLayer({ store, memoryTools: tools });
    const a = await layer.forLearner(KEY, context({ memory: manager }));
    const b = await layer.forLearner({ ...KEY, namespace: 'B' }, context({ sessionId: 's-9', memory: manager }));
    const ofA = learnerScopeIds(KEY, 'tutor');
    const ofB = learnerScopeIds({ namespace: 'B', userId: '42' }, 'tutor');
    // The bridge's own filing of a turn, guarded by the tombstone.
    const encode = (text: string, scopeId: string) => ({
      apply: () => manager.encode(text, MOOD, 'neutral', { scope: 'user', scopeId }),
      undo: async (trace: { id: string }) => {
        await manager.deleteTraces([trace.id]);
      },
    });
    await a.guardMemoryWrite!(encode('A42 keeps bees.', ofA.userScopeId));
    await a.recordSelfChange!(addThrough(tools, 'A42 likes tea.', 'user', ofA.userScopeId), { learner: 'bound', namespace: 'A', conversationId: 'conv-1' });
    await a.recordSelfChange!(addThrough(tools, 'A42 thread note.', 'thread', taggedScopeId('conv-1', 'A')), {
      learner: 'bound',
      namespace: 'A',
      conversationId: 'conv-1',
    });
    await b.guardMemoryWrite!(encode('B42 keeps goats.', ofB.userScopeId));
    await b.recordSelfChange!(addThrough(tools, 'B42 likes coffee.', 'user', ofB.userScopeId), { learner: 'bound', namespace: 'B' });

    const report = await layer.forgetUser('42', { namespace: 'A' });

    expect(await liveContents(toolsBrain)).toEqual(['B42 likes coffee.']);
    expect(await manager.getStore().getByScope('user', ofA.userScopeId)).toEqual([]);
    expect((await manager.getStore().getByScope('user', ofB.userScopeId)).map((trace) => trace.content)).toEqual(['B42 keeps goats.']);
    // The knowledge graph's episodic copy of A's words went with the trace; B's stays.
    const copies = (await managerBrain.all<{ properties: string }>("SELECT properties FROM knowledge_nodes WHERE type = 'memory'")).map((row) => row.properties);
    expect(copies.some((text) => text.includes('A42 keeps bees.'))).toBe(false);
    expect(copies.some((text) => text.includes('B42 keeps goats.'))).toBe(true);
    expect(await store.traitRow('A', 'tutor', '42')).toBeUndefined();
    expect(await store.chainRows(chainKeyOf(KEY))).toEqual([]);
    expect(await store.sessionRowsOf('A', '42')).toEqual([]);
    expect(await store.traitRow('B', 'tutor', '42')).toBeDefined();
    expect(await store.isForgotten(await tombstoneHash('A', '42'))).toBe(true);
    expect(report).toMatchObject({ userId: '42', namespace: 'A', plainFormLeft: 0 });
    expect(report.stores).toEqual(
      expect.arrayContaining([
        { store: 'memory manager of brain agent-1', reached: true, deleted: 1 },
        { store: 'memory tools facade of brain tools-brain', reached: true, deleted: 2 },
        expect.objectContaining({ store: 'learning store', reached: true }),
        expect.objectContaining({ store: 'the memory archive', reached: false }),
      ]),
    );
    expect(await a.recordSelfChange!(addThrough(tools, 'A42 again.', 'user', ofA.userScopeId))).toEqual({ status: 'rejected', reason: 'forgotten' });
    expect(await liveContents(toolsBrain)).toEqual(['B42 likes coffee.']);
    expect((await a.prepareTurn(turn())).systemPrompts[0]?.content).toBe(renderPersonalitySection(PERSONA));
    await expect(layer.operatorSet({ learner: KEY, traits: 'baseline', by: 'ops' })).rejects.toThrow(/forgotten/);
  });

  it("deletes a second user's traces on another user's session by turnUserId, and keeps the session's own", async () => {
    quiet();
    const { memory: tools, brain } = await facadeAt(tempFile(), 'tools-brain');
    const store = new InMemoryLearningStore();
    const layer = createLearningLayer({ store, memoryTools: tools });
    const session = await layer.forLearner(KEY, context());
    await session.prepareTurn(turn());
    const visitor = await session.prepareTurn(turn({ userId: 'bo' }));
    const form = visitor.scopes!.userScopeId;
    await session.recordSelfChange!(addThrough(tools, 'Bo keeps snakes.', 'user', form, { turnUserId: 'bo' }), {
      learner: 'none',
      namespace: 'A',
      turnUserId: 'bo',
    });
    await session.recordSelfChange!(addThrough(tools, 'A session note.', 'user', form), { learner: 'none', namespace: 'A' });

    const report = await layer.forgetUser('bo', { namespace: 'A' });

    expect(await liveContents(brain)).toEqual(['A session note.']);
    expect(await store.chainRows(chainKeyOf({ namespace: 'A', agentKey: 'tutor', userId: null }, 'bo'))).toEqual([]);
    // The note names no other user on 42's session, so it is 42's: bo's deletion leaves its rows, which 42's would take.
    expect(await store.chainRows(chainKeyOf({ namespace: 'A', agentKey: 'tutor', userId: null }, '42'))).toHaveLength(2);
    expect(await store.chainRows(chainKeyOf({ namespace: 'A', agentKey: 'tutor', userId: null }))).toEqual([]);
    expect(await store.traitRow('A', 'tutor', '42')).toBeDefined();
    expect(report.stores).toContainEqual({ store: 'memory tools facade of brain tools-brain', reached: true, deleted: 1 });
  });

  it('lets a write in flight reach its verdict first, then deletes what it wrote', async () => {
    quiet();
    const { memory: tools, brain } = await facadeAt(tempFile(), 'tools-brain');
    const store = new InMemoryLearningStore();
    const layer = createLearningLayer({ store, memoryTools: tools });
    const session = await layer.forLearner(KEY, context());
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const write = addThrough(tools, 'A42 says hi.', 'user', learnerScopeIds(KEY, 'tutor').userScopeId);
    const writing = session.recordSelfChange!({
      ...write,
      apply: async () => {
        await gate;
        return write.apply();
      },
    });
    const forgetting = layer.forgetUser('42', { namespace: 'A' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await store.isForgotten(await tombstoneHash('A', '42'))).toBe(false);
    release();
    expect((await writing).status).toBe('kept');
    await forgetting;
    expect(await liveContents(brain)).toEqual([]);
    expect(await store.chainRows(chainKeyOf(KEY))).toEqual([]);
  });

  it("with a namespace, counts the user's plain-form traces it leaves in one listed line and no console line", async () => {
    const warn = quiet();
    const logged: Array<Record<string, unknown>> = [];
    setLogger(pino({ level: 'debug', base: undefined }, { write: (line: string) => void logged.push(JSON.parse(line)) }));
    onTestFinished(() => resetLoggerFactory());
    const { memory: tools } = await facadeAt(tempFile(), 'tools-brain');
    await tools.remember('Filed before the namespace.', { scope: 'user', scopeId: '42' });
    const layer = createLearningLayer({ store: new InMemoryLearningStore(), memoryTools: tools });
    await layer.forLearner(KEY, context());

    const report = await layer.forgetUser('42', { namespace: 'A' });

    expect(report.plainFormLeft).toBe(1);
    expect(warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('refileScope'))).toEqual([]);
    expect(logged.filter((line) => line.event === 'memory.deletion_step_skipped')).toEqual([
      expect.objectContaining({ step: 'store', code: 'PLAIN_FORM_LEFT', count: 1 }),
    ]);
    // A line about a forgotten user names neither the user nor a hash of the id: the caller holds the id it deleted.
    expect(JSON.stringify(logged)).not.toContain((await tombstoneHash('A', '42')).slice(0, 16));
    expect(JSON.stringify(logged)).not.toContain('user:42');
  });

  it("stops rendering a forgotten learner's kept traits at the next turn of a session another process holds", async () => {
    quiet();
    const store = new InMemoryLearningStore();
    // Two processes over one store: one serves the learner's session, the other deletes the user.
    const serving = createLearningLayer({ store });
    const deleting = createLearningLayer({ store });
    const session = await serving.forLearner(KEY, context());
    await serving.operatorSet({ learner: KEY, traits: { extraversion: 0.6 }, by: 'ops' });
    expect((await session.prepareTurn(turn())).systemPrompts[0]?.content).toBe(renderPersonalitySection({ ...PERSONA, extraversion: 0.6 }));

    await deleting.forgetUser('42', { namespace: 'A' });

    expect((await session.prepareTurn(turn())).systemPrompts[0]?.content).toBe(renderPersonalitySection(PERSONA));
    expect(session.currentTraits()).toMatchObject({ extraversion: 0.8 });
  });

  it("answers the persona's traits, never a forgotten learner's kept ones, from a session opened on a store that holds both", async () => {
    quiet();
    const store = new InMemoryLearningStore();
    const before = createLearningLayer({ store });
    // The trait row is written at the learner's first session.
    await before.forLearner(KEY, context());
    await before.operatorSet({ learner: KEY, traits: { extraversion: 0.6 }, by: 'ops' });
    // The learner's trait row and her tombstone, as a restore of the rows beside a later deletion leaves them.
    await store.insertForgotten(await tombstoneHash('A', '42'), new Date().toISOString());

    const session = await createLearningLayer({ store }).forLearner(KEY, context());

    // Before any turn: the open checks the tombstone as a turn does.
    expect(session.currentTraits()).toMatchObject({ extraversion: 0.8 });
  });

  it("keeps the user's learning rows while a memory store fails, so a second call deletes what the first could not", async () => {
    quiet();
    const { memory: tools, brain } = await facadeAt(tempFile(), 'tools-brain');
    const store = new InMemoryLearningStore();
    const layer = createLearningLayer({ store, memoryTools: tools });
    const session = await layer.forLearner(KEY, context());
    // The learner's own words on a turn with no learner (a workflow turn) are filed under the session's form, which
    // only the learner's session row names.
    await session.recordSelfChange!(addThrough(tools, 'A42 said this on a workflow turn.', 'user', taggedScopeId('s-1', 'A')), {
      learner: 'none',
      namespace: 'A',
    });
    await session.recordSelfChange!(addThrough(tools, 'A42 likes tea.', 'user', learnerScopeIds(KEY, 'tutor').userScopeId), {
      learner: 'bound',
      namespace: 'A',
    });
    vi.spyOn(tools, 'deleteScope').mockRejectedValueOnce(new Error('database is locked'));

    const first = await layer.forgetUser('42', { namespace: 'A' });

    expect(first.stores).toEqual(
      expect.arrayContaining([
        { store: 'memory tools facade of brain tools-brain', reached: false, reason: 'database is locked' },
        expect.objectContaining({ store: 'learning store', reached: false }),
      ]),
    );
    expect(first.stores.filter((entry) => entry.store.includes('tools-brain'))).toHaveLength(1);
    expect(await store.sessionRowsOf('A', '42')).not.toEqual([]);
    // What stays of a forgotten user is never handed out again.
    expect(await layer.exportLearnedState(KEY)).toMatchObject({ personaId: null, traitState: null, ledger: [] });

    const second = await layer.forgetUser('42', { namespace: 'A' });

    expect(await liveContents(brain)).toEqual([]);
    expect(await store.sessionRowsOf('A', '42')).toEqual([]);
    expect(await store.traitRow('A', 'tutor', '42')).toBeUndefined();
    expect(second.stores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ store: 'memory tools facade of brain tools-brain', reached: true }),
        expect.objectContaining({ store: 'learning store', reached: true }),
      ]),
    );
  });

  it("keeps a memory manager's traces and the user's rows while its knowledge graph fails, though the host's storage adapter and a facade hold its Brain", async () => {
    quiet();
    // A GMI's memory: its Brain on the host's storage adapter, and a knowledge graph of its own outside that database.
    const adapter = await adapterAt(tempFile());
    const brain = await Brain.openWithAdapter(adapter, { brainId: 'agent-1' });
    const graph = new KnowledgeGraph();
    await graph.initialize();
    const manager = await managerOnBrain(brain, graph);
    // The host's memory tools over the same Brain, whose own SQL graph holds none of the manager's copies. Never closed:
    // closing its Brain would close the host's adapter.
    const tools = await Memory.createWithAdapter(adapter, { brainId: 'agent-1', selfImprove: false });
    const store = new InMemoryLearningStore();
    const layer = createLearningLayer({ store, storageAdapter: adapter, memoryTools: tools });
    const session = await layer.forLearner(KEY, context({ memory: manager }));
    await session.guardMemoryWrite!({
      apply: () => manager.encode('A42 is allergic to walnuts.', MOOD, 'neutral', { scope: 'user', scopeId: learnerScopeIds(KEY, 'tutor').userScopeId }),
      undo: async (trace: { id: string }) => {
        await manager.deleteTraces([trace.id]);
      },
    });
    const copies = async () =>
      (await graph.queryMemories({ limit: 100 })).filter((copy) => typeof copy.context?.memoryTraceId === 'string').map((copy) => copy.description);
    expect(await copies()).toEqual(['A42 is allergic to walnuts.']);
    const offline = vi.spyOn(graph, 'deleteMemories').mockRejectedValue(new Error('graph offline'));

    const first = await layer.forgetUser('42', { namespace: 'A' });

    // The trace's row is what its copy is found by: it stays, with the user's rows, for a second call through the manager.
    expect(await liveContents(brain)).toEqual(['A42 is allergic to walnuts.']);
    expect(first.stores.filter((entry) => entry.store.includes('agent-1'))).toEqual([
      { store: 'memory manager of brain agent-1', reached: false, reason: expect.stringMatching(/graph offline/) },
      { store: 'memory tools facade of brain agent-1', reached: false, reason: expect.stringMatching(/memory manager of brain agent-1 failed/) },
    ]);
    expect(first.stores).toContainEqual(expect.objectContaining({ store: 'learning store', reached: false }));
    expect(await store.sessionRowsOf('A', '42')).not.toEqual([]);

    offline.mockRestore();
    const second = await layer.forgetUser('42', { namespace: 'A' });

    expect(await liveContents(brain)).toEqual([]);
    expect(await copies()).toEqual([]);
    expect(second.stores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ store: 'memory manager of brain agent-1', reached: true }),
        expect.objectContaining({ store: 'memory tools facade of brain agent-1', reached: true }),
        expect.objectContaining({ store: 'learning store', reached: true }),
      ]),
    );
    expect(await store.sessionRowsOf('A', '42')).toEqual([]);
  });

  it('refuses a blank user id', async () => {
    await expect(createLearningLayer().forgetUser(' ')).rejects.toThrow(TypeError);
  });
});

describe('a memory write, taken back', () => {
  it('by revert: what it created is deleted, what it deleted comes back, and the original reads reverted', async () => {
    quiet();
    const { memory: tools, brain } = await facadeAt(tempFile(), 'tools-brain');
    const store = new InMemoryLearningStore();
    const layer = createLearningLayer({ store, memoryTools: tools });
    const session = await layer.forLearner(KEY, context());
    const userScopeId = learnerScopeIds(KEY, 'tutor').userScopeId;
    const kept = await tools.remember('Ana keeps bees.', { scope: 'user', scopeId: userScopeId });
    const added = ledgerIdOf(await session.recordSelfChange!(addThrough(tools, 'Ana likes tea.', 'user', userScopeId)));
    const snapshot = (await readTraceSnapshot(brain, brain.brainId, kept.id))!;
    const deleted = ledgerIdOf(
      await session.recordSelfChange!({
        kind: 'memory_write',
        actor: 'tool:memory_delete',
        subject: kept.id,
        before: { traces: [snapshot] },
        after: { created: [], changed: [], deleted: [kept.id] },
        brainId: tools.brainId,
        apply: async () => {
          await tools.forget(kept.id);
          return kept.id;
        },
        undo: async () => tools.restoreTrace(kept.id, snapshot),
      }),
    );
    expect(await liveContents(brain)).toEqual(['Ana likes tea.']);

    const undoAdd = await layer.revert(added, 'ops');
    const undoDelete = await layer.revert(deleted, 'ops');

    expect([undoAdd.kind, undoAdd.actor, undoDelete.actor]).toEqual(['memory_write', 'operator:ops', 'operator:ops']);
    expect(await liveContents(brain)).toEqual(['Ana keeps bees.']);
    expect((await store.candidateRows(added)).map((row) => row.verdict)).toEqual(['pending', 'kept', 'reverted']);
    expect((await store.candidateRows(undoAdd.id)).map((row) => row.verdict)).toEqual(['pending', 'kept']);
    await expect(layer.revert(added, 'ops')).rejects.toThrow(/is reverted/);
  });

  it('by revert of its revert: the change comes back, for a trace it changed and for one it deleted', async () => {
    quiet();
    const { memory: tools, brain } = await facadeAt(tempFile(), 'tools-brain');
    const layer = createLearningLayer({ store: new InMemoryLearningStore(), memoryTools: tools });
    const session = await layer.forLearner(KEY, context());
    const color = await tools.remember('Ana likes red.', { scope: 'user', scopeId: 'A/42' });
    const bees = await tools.remember('Ana keeps bees.', { scope: 'user', scopeId: 'A/42' });
    const changed = ledgerIdOf(await session.recordSelfChange!(await changeThrough(tools, color.id, 'Ana likes blue.')));
    const deleted = ledgerIdOf(await session.recordSelfChange!(await deleteThrough(tools, bees.id)));
    const undoChange = await layer.revert(changed, 'ops');
    const undoDelete = await layer.revert(deleted, 'ops');
    expect(await liveContents(brain)).toEqual(['Ana keeps bees.', 'Ana likes red.']);

    await layer.revert(undoChange.id, 'ops');
    await layer.revert(undoDelete.id, 'ops');

    expect(await liveContents(brain)).toEqual(['Ana likes blue.']);
  });

  it('by revert: a user another process forgets before the revert records its verdict gets nothing back', async () => {
    quiet();
    const { memory: tools, brain } = await facadeAt(tempFile(), 'tools-brain');
    const store = new InMemoryLearningStore();
    const layer = createLearningLayer({ store, memoryTools: tools });
    // Another process over the same store, which holds none of this process's memory.
    const other = createLearningLayer({ store });
    const session = await layer.forLearner(KEY, context());
    const bees = await tools.remember('Ana keeps bees.', { scope: 'user', scopeId: 'A/42' });
    const deleted = ledgerIdOf(await session.recordSelfChange!(await deleteThrough(tools, bees.id)));
    const decide = Ledger.prototype.decide;
    vi.spyOn(Ledger.prototype, 'decide').mockImplementation(async function (this: Ledger, ...args: Parameters<Ledger['decide']>) {
      // The other process's forgetUser commits after the revert last read the tombstone, before its verdict.
      if (args[1] === 'kept' && args[2] === 'reverted') await other.forgetUser('42', { namespace: 'A' });
      return decide.apply(this, args);
    });

    await expect(layer.revert(deleted, 'ops')).rejects.toThrow(/forgotten/);
    expect(await liveContents(brain)).toEqual([]);
  });

  it("by a learner's next session when a crash left it pending: kept where its traces hold it, else taken back", async () => {
    quiet();
    let now = Date.UTC(2026, 9, 12, 12);
    const { memory: tools } = await facadeAt(tempFile(), 'tools-brain');
    const store = new InMemoryLearningStore();
    const layer = createLearningLayer({ store, memoryTools: tools, clock: () => now });
    await layer.forLearner(KEY, context());
    // Another process's writes that stopped between the write and its verdict.
    const crashed = new Ledger({ store, clock: () => now });
    const pending = async (created: string, brainId = 'tools-brain') => {
      const result = await crashed.propose({
        learner: KEY,
        kind: 'memory_write',
        actor: 'tool:memory_add',
        subject: created,
        before: null,
        after: { brainId, created: [created], changed: [], deleted: [] },
        sessionId: 's-0',
      });
      if (!('candidate' in result)) throw new Error(result.status);
      return result.candidate.id;
    };
    const held = await pending('mt-held');
    await tools.remember('Written before the crash.', { id: 'mt-held', scope: 'user', scopeId: 'A/42' });
    const lost = await pending('mt-lost');
    const elsewhere = await pending('mt-x', 'brain-not-here');
    const young = await pending('mt-young');

    now += 16 * 60_000;
    const late = await pending('mt-late');
    await layer.forLearner(KEY, context({ sessionId: 's-2' }));

    const verdict = (id: string) => crashed.latestVerdict(id);
    expect(await verdict(held)).toBe('kept');
    expect(await verdict(lost)).toBe('rejected');
    expect(await verdict(elsewhere)).toBe('pending');
    expect(await verdict(young)).toBe('rejected');
    expect(await verdict(late)).toBe('pending');
  });

  it("by a learner's next session leaves a trace a later write changed as that write left it", async () => {
    quiet();
    let now = Date.UTC(2026, 9, 12, 12);
    const { memory: tools, brain } = await facadeAt(tempFile(), 'tools-brain');
    const store = new InMemoryLearningStore();
    const layer = createLearningLayer({ store, memoryTools: tools, clock: () => now });
    const session = await layer.forLearner(KEY, context());
    const color = await tools.remember('Ana likes red.', { scope: 'user', scopeId: 'A/42' });
    // Another process's update that stopped after its pending row, before it wrote.
    const crashed = new Ledger({ store, clock: () => now });
    const update = await changeThrough(tools, color.id, 'Ana likes blue.');
    const proposed = await crashed.propose({
      learner: KEY,
      kind: 'memory_write',
      actor: update.actor,
      subject: update.subject,
      before: update.before,
      after: { brainId: 'tools-brain', ...update.after },
      sessionId: 's-0',
    });
    if (!('candidate' in proposed)) throw new Error(proposed.status);
    // The learner changes the same trace again, and that change is kept.
    ledgerIdOf(await session.recordSelfChange!(await changeThrough(tools, color.id, 'Ana likes green.')));
    now += 16 * 60_000;

    await layer.forLearner(KEY, context({ sessionId: 's-2' }));

    expect(await crashed.latestVerdict(proposed.candidate.id)).toBe('rejected');
    expect(await liveContents(brain)).toEqual(['Ana likes green.']);
  });

  it("by a learner's next session leaves a trace a later write deleted, deleted", async () => {
    quiet();
    let now = Date.UTC(2026, 9, 12, 12);
    const { memory: tools, brain } = await facadeAt(tempFile(), 'tools-brain');
    const store = new InMemoryLearningStore();
    const layer = createLearningLayer({ store, memoryTools: tools, clock: () => now });
    const session = await layer.forLearner(KEY, context());
    const bees = await tools.remember('Ana keeps bees.', { scope: 'user', scopeId: 'A/42' });
    const hives = await tools.remember('Ana keeps hives.', { scope: 'user', scopeId: 'A/42' });
    // Another process's merge of the two into a new trace that stopped after its pending row, before it wrote.
    const crashed = new Ledger({ store, clock: () => now });
    const proposed = await crashed.propose({
      learner: KEY,
      kind: 'memory_write',
      actor: 'tool:memory_merge',
      subject: 'mt-merged',
      before: { traces: [(await tools.readTrace(bees.id))!, (await tools.readTrace(hives.id))!] },
      after: { brainId: 'tools-brain', created: ['mt-merged'], changed: [], deleted: [bees.id, hives.id] },
      sessionId: 's-0',
    });
    if (!('candidate' in proposed)) throw new Error(proposed.status);
    // The learner deletes one of them, and that delete is kept.
    ledgerIdOf(await session.recordSelfChange!(await deleteThrough(tools, bees.id)));
    now += 16 * 60_000;

    await layer.forLearner(KEY, context({ sessionId: 's-2' }));

    expect(await crashed.latestVerdict(proposed.candidate.id)).toBe('rejected');
    expect(await liveContents(brain)).toEqual(['Ana keeps hives.']);
  });

  it("decides a crash's pending write of a second user's turn and of a turn with no user, off the open's path", async () => {
    quiet();
    let now = Date.UTC(2026, 9, 12, 12);
    const { memory: tools } = await facadeAt(tempFile(), 'tools-brain');
    const store = new InMemoryLearningStore();
    const layer = createLearningLayer({ store, memoryTools: tools, clock: () => now });
    const crashed = new Ledger({ store, clock: () => now });
    const pending = async (created: string, turnUserId?: string) => {
      const result = await crashed.propose({
        learner: { namespace: 'A', agentKey: 'tutor', userId: null },
        kind: 'memory_write',
        actor: 'tool:memory_add',
        subject: created,
        before: null,
        after: { brainId: 'tools-brain', created: [created], changed: [], deleted: [] },
        sessionId: 's-0',
        ...(turnUserId ? { turnUserId } : {}),
      });
      if (!('candidate' in result)) throw new Error(result.status);
      return result.candidate.id;
    };
    // Bo spoke on another user's session (its own chain of a second user); the other write had no user.
    const visitor = await pending('mt-bo', 'bo');
    await tools.remember('Bo keeps snakes.', { id: 'mt-bo', scope: 'user', scopeId: 'A//s-0', metadata: { turnUserId: 'bo' } });
    const anonymous = await pending('mt-lost');
    now += 16 * 60_000;

    await layer.forLearner(KEY, context());

    await vi.waitFor(async () => {
      expect(await crashed.latestVerdict(visitor)).toBe('kept');
      expect(await crashed.latestVerdict(anonymous)).toBe('rejected');
    });
  });

  it('leaves a pending write to its writer when the writer decides it while the recovery reads its traces', async () => {
    quiet();
    let now = Date.UTC(2026, 9, 12, 12);
    const { memory: tools, brain } = await facadeAt(tempFile(), 'tools-brain');
    const store = new InMemoryLearningStore();
    const layer = createLearningLayer({ store, memoryTools: tools, clock: () => now });
    await layer.forLearner(KEY, context());
    // Another process's write that has run for 16 minutes on this layer's clock: a slow write, or a clock behind.
    const writer = new Ledger({ store, clock: () => now });
    const proposed = await writer.propose({
      learner: KEY,
      kind: 'memory_write',
      actor: 'tool:memory_add',
      subject: 'mt-slow',
      before: null,
      after: { brainId: 'tools-brain', created: ['mt-slow'], changed: [], deleted: [] },
      sessionId: 's-0',
    });
    if (!('candidate' in proposed)) throw new Error(proposed.status);
    const id = proposed.candidate.id;
    now += 16 * 60_000;
    const read = tools.readTrace.bind(tools);
    vi.spyOn(tools, 'readTrace').mockImplementationOnce(async (traceId: string) => {
      const seen = await read(traceId);
      // The write and its verdict land while the recovery reads the trace the write names.
      await tools.remember('Written late.', { id: 'mt-slow', scope: 'user', scopeId: 'A/42' });
      await writer.decide(id, 'kept', 'written');
      return seen;
    });

    await layer.forLearner(KEY, context({ sessionId: 's-2' }));

    expect(await writer.latestVerdict(id)).toBe('kept');
    expect(await liveContents(brain)).toEqual(['Written late.']);
  });

  it("reads the agent's chains off the open's path, at most once per fifteen minutes", async () => {
    quiet();
    let now = Date.UTC(2026, 9, 12, 12);
    const { memory: tools } = await facadeAt(tempFile(), 'tools-brain');
    const layer = createLearningLayer({ store: new InMemoryLearningStore(), memoryTools: tools, clock: () => now });
    let agentReads = 0;
    vi.spyOn(Ledger.prototype, 'agentPending').mockImplementation(() => {
      agentReads += 1;
      // The agent's chains of a long-lived deployment: a read that has not finished when the learner's session opens.
      return new Promise<never>(() => undefined);
    });

    await layer.forLearner(KEY, context());
    await layer.forLearner({ ...KEY, userId: '7' }, context({ sessionId: 's-2' }));
    expect(agentReads).toBe(1);

    now += 16 * 60_000;
    await layer.forLearner(KEY, context({ sessionId: 's-3' }));
    expect(agentReads).toBe(2);
  });
});
