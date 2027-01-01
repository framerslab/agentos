import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPostgresAdapter } from '@framers/sql-storage-adapter';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { InMemoryVectorStore } from '../../rag/vector_stores/InMemoryVectorStore.js';
import { InMemoryWorkingMemory } from '../../substrate/memory/InMemoryWorkingMemory.js';
import { AgentMemory } from '../AgentMemory.js';
import { CognitiveMemoryManager } from '../CognitiveMemoryManager.js';
import { MemoryDeleteTool } from '../io/tools/MemoryDeleteTool.js';
import { MemoryMergeTool } from '../io/tools/MemoryMergeTool.js';
import { ConsolidationLoop } from '../pipeline/consolidation/ConsolidationLoop.js';
import { ConsolidationPipeline } from '../pipeline/consolidation/ConsolidationPipeline.js';
import { MigrationEngine } from '../../rag/migration/MigrationEngine.js';
import { conversationScopeKey } from '../retrieval/store/conversationScopeKey.js';
import { ensureScopeRow } from '../retrieval/store/conversationScopes.js';
import { forgetUserMemory, reapplyTombstones } from '../io/forgetUserMemory.js';
import { exportSubjectMemory } from '../io/userMemoryExport.js';
import { sweepRetention } from '../io/retentionSweep.js';
import { Memory } from '../io/facade/Memory.js';
import { KnowledgeGraph } from '../retrieval/graph/knowledge/KnowledgeGraph.js';
import { Brain } from '../retrieval/store/Brain.js';

const wiki = { storeFor: () => ({ listPages: async () => [], deletePage: async () => undefined }) };
const subject = { kind: 'user' as const, id: 'alice' };
const mood = { valence: 0, arousal: 0, dominance: 0 };
const once = { importance: 0.8, recurring: false };
const due = { ...once, triggerType: 'time_based' as const, triggerAt: 1 };
const closers: Array<() => Promise<void>> = [];
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'reminders-'));
});

afterEach(async () => {
  while (closers.length) await closers.pop()!();
  await rm(dir, { recursive: true, force: true });
});

const alice = { scope: 'user' as const, scopeId: 'alice' };
const bob = { ...alice, scopeId: 'bob' };
const cue = { ...once, triggerType: 'context_based' as const, cueText: 'review' };

function latch() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

async function open(rows: 'all' | 'mind' | 'local' = 'all', agentId = 'agent', messages = 1, file = 'memory.sqlite') {
  const brain = await Brain.openSqlite(path.join(dir, file), { brainId: 'shared' });
  const manager = new CognitiveMemoryManager();
  closers.push(async () => {
    await manager.shutdown();
    await brain.close();
  });
  const knowledgeGraph = new KnowledgeGraph();
  await knowledgeGraph.initialize();
  const vectorStore = new InMemoryVectorStore();
  await vectorStore.initialize({ id: 'reminders', type: 'in_memory' });
  const workingMemory = new InMemoryWorkingMemory();
  await workingMemory.initialize(agentId);
  await manager.initialize({
    agentId,
    brain: rows === 'local' ? undefined : brain,
    rows: rows === 'local' ? 'all' : rows,
    consolidation: { enabled: false },
    observer: {
      activationThresholdMessages: messages,
      llmInvoker: async (_system, text) => JSON.stringify({ type: 'commitment', content: text, importance: 0.9, entities: [] }),
    },
    knowledgeGraph,
    vectorStore,
    traits: {},
    moodProvider: () => mood,
    featureDetectionStrategy: 'keyword',
    workingMemory,
    embeddingManager: {
      initialize: async () => {},
      getEmbeddingDimension: async () => 3,
      getEmbeddingModelInfo: async () => undefined,
      checkHealth: async () => ({ isHealthy: true }),
      generateEmbeddings: async ({ texts }) => ({
        embeddings: (Array.isArray(texts) ? texts : [texts]).map(() => [0.1, 0.2, 0.3]),
        modelId: 'test',
        providerId: 'test',
        usage: { totalTokens: 0 },
      }),
    },
  });
  return { manager, brain, memory: AgentMemory.wrap(manager) };
}

describe('reminders in a Brain', () => {
  it('keeps a promise with its speaker through a restart', async () => {
    const first = await open();
    await first.memory.observe('user', 'Call the editor on Friday', alice);
    await closers.pop()!();
    const { memory } = await open();
    expect((await memory.getContext('editor', { scopes: [bob] })).contextText).not.toContain('Call the editor');
    expect((await memory.getContext('editor', { scopes: [alice] })).contextText).toContain('Call the editor');
    expect(await memory.reminders()).toEqual([]);
  });

  it('keeps the notes but no reminder from a mixed or unowned drain', async () => {
    const { memory } = await open('all', 'agent', 2);
    for (const owner of [bob, undefined]) {
      await memory.observe('user', 'first', owner);
      expect(await memory.observe('user', 'second', alice)).toHaveLength(1);
    }
    expect(await memory.reminders()).toEqual([]);
    await memory.observe('user', 'third', alice);
    await memory.observe('assistant', 'fourth', alice);
    expect(await memory.reminders()).toMatchObject([alice]);
  });

  it.each(['local', 'all'] as const)('limits only heard reminders per owner in %s storage', async (rows) => {
    const { memory } = await open(rows);
    await memory.remind({ ...due, ...alice, content: 'registered' });
    await memory.observe('user', 'other speaker', bob);
    await memory.observe('user', 'oldest', alice);
    for (let i = 1; i <= 50; i++) await memory.observe('user', 'follow up ' + i, alice);
    const items = await memory.reminders();
    expect(items).toHaveLength(52);
    expect(items.some((item) => item.content.includes('oldest'))).toBe(false);
    expect(items.some((item) => item.content === 'registered')).toBe(true);
    expect(items.some((item) => item.scopeId === 'bob')).toBe(true);
  });

  it('separates agents on one file even for a cold clear', async () => {
    const a = await open('all', 'a/b');
    const b = await open('all', 'b');
    await a.memory.remind({ ...due, content: 'for a' });
    await a.memory.remind({ ...due, ...alice, content: 'for a and alice' });
    await b.memory.remind({ ...due, content: 'for b' });
    await a.manager.ensureEncodedScopeIds();
    expect(await b.memory.reminders()).toMatchObject([{ content: 'for b' }]);
    expect((await a.memory.exportSnapshot()).prospectiveItems).toHaveLength(2);
    expect(await a.manager.checkProspective({ scopes: [bob] })).toMatchObject([{ content: 'for a' }]);
    const cold = await open('all', 'a/b');
    cold.manager.getProspective()!.clear();
    await cold.manager.getProspective()!.settled();
    expect(await a.memory.reminders()).toEqual([]);
    expect(await b.memory.reminders()).toMatchObject([{ content: 'for b' }]);
  });

  it.each(['all', 'local'] as const)('requires the event owner even when its id is the agent id in %s storage', async (rows) => {
    const { manager, memory } = await open(rows, 'alice');
    const event = { ...once, triggerType: 'event_based' as const, triggerEvent: 'ready' };
    await memory.remind({ ...event, ...alice, content: 'owned' });
    await memory.remind({ ...event, content: 'wide' });
    const events = ['ready'];
    expect(await manager.checkProspective({ events, scopes: [bob] })).toMatchObject([{ content: 'wide' }]);
    expect(await manager.checkProspective({ events })).toEqual([]);
    expect(await manager.checkProspective({ events, scopes: [alice] })).toMatchObject([{ content: 'owned' }]);
  });

  it('removes by id only for the registering agent, and by scope for every agent', async () => {
    const first = await open();
    const second = await open('all', 'other');
    const owned = await first.manager.registerProspective({ ...due, ...alice, content: 'first' });
    await first.memory.remind({ ...due, ...bob, content: 'keep' });
    await second.memory.remind({ ...due, ...alice, content: 'second' });
    expect(await second.manager.removeProspective(owned.id)).toBe(false);
    expect(await first.memory.reminders()).toHaveLength(2);
    await second.manager.deleteScope('user', 'alice');
    expect(await second.memory.reminders()).toEqual([]);
    expect(await first.memory.reminders()).toMatchObject([{ content: 'keep' }]);
  });

  it('removes by id a reminder that the last check did not cover', async () => {
    const { manager, memory } = await open();
    const item = await manager.registerProspective({ ...due, ...alice, content: 'hers' });
    await manager.checkProspective({ scopes: [bob] });
    const reminders = manager.getProspective()!;
    expect(reminders.remove(item.id)).toBe(true);
    await reminders.settled();
    expect(await memory.reminders()).toEqual([]);
  });

  it('decodes only the cues in the requested scopes', async () => {
    const { manager, brain, memory } = await open();
    await memory.remind({ ...cue, ...alice, content: 'first' });
    await memory.remind({ ...cue, ...bob, content: 'second' });
    const reads = vi.spyOn(brain, 'all');
    await manager.checkProspective({ scopes: [alice], queryEmbedding: [1, 0, 0] });
    const index = reads.mock.calls.findIndex(([sql]) => sql.includes('FROM prospective_items'));
    expect(index).toBeGreaterThanOrEqual(0);
    expect(await reads.mock.results[index]!.value).toMatchObject([{ scope_id: 'alice' }]);
    reads.mockRestore();
  });

  it('leaves reminders due when recall fails or their section is off or has no room', async () => {
    const { manager, memory } = await open();
    await memory.remind({ ...due, content: 'due now' });
    const checked = latch();
    const prospective = manager.getProspective()!;
    const check = prospective.check.bind(prospective);
    vi.spyOn(prospective, 'check').mockImplementationOnce(async (...args) => {
      const found = await check(...args);
      checked.release();
      return found;
    });
    vi.spyOn(manager, 'retrieve').mockImplementationOnce(async () => {
      await checked.wait;
      throw new Error('recall failed');
    });
    await expect(memory.getContext('tasks')).rejects.toThrow('recall failed');
    expect(await memory.reminders()).toHaveLength(1);
    expect((await memory.getContext('tasks', { tokenBudget: 1 })).contextText).not.toContain('due now');
    expect(await memory.reminders()).toHaveLength(1);
    manager.getConfig().tokenBudget = { prospectiveAlerts: 0 };
    expect((await memory.getContext('tasks')).contextText).not.toContain('due now');
    expect(await manager.checkProspective({})).toMatchObject([{ content: 'due now' }]);
  });

  it('claims only the most important line that fits and rechecks its owner on a smaller rendering', async () => {
    const { manager, memory } = await open();
    await memory.remind({ ...due, ...alice, content: 'send later', importance: 0.1 });
    await memory.remind({ ...due, ...alice, content: 'send first' });
    const small = await memory.getContext('tasks', { scopes: [alice], tokenBudget: 22 });
    expect(small.contextText).toContain('send first');
    expect(small.contextText).not.toContain('send later');
    expect(await memory.reminders()).toMatchObject([{ content: 'send later' }]);
    const large = await memory.getContext('tasks', { scopes: [alice] });
    expect((await manager.reassembleForBudget(large, 1000)).contextText).toContain('send later');
    await manager.deleteScope('user', 'alice');
    expect((await manager.reassembleForBudget(large, 1000)).contextText).not.toContain('send later');
  });

  it('drops a line another manager claimed between the due check and assembly', async () => {
    const { memory, manager } = await open();
    const other = await open();
    await memory.remind({ ...due, content: 'race' });
    const found = latch();
    const resume = latch();
    const prospective = manager.getProspective()!;
    const check = prospective.check.bind(prospective);
    vi.spyOn(prospective, 'check').mockImplementationOnce(async (...args) => {
      const items = await check(...args);
      found.release();
      await resume.wait;
      return items;
    });
    const pending = memory.getContext('tasks');
    await found.wait;
    const claimed = await other.manager.checkProspective({});
    resume.release();
    expect((await pending).contextText).not.toContain('race');
    expect(claimed).toMatchObject([{ content: 'race' }]);
  });

  it.each(['prompt', 'host'])('keeps a failed claim due and delivers earlier claims to the %s', async (call) => {
    const { brain, memory, manager } = await open();
    await memory.remind({ ...due, content: 'first', importance: 1 });
    await memory.remind({ ...due, content: 'second' });
    await brain.exec(`CREATE TRIGGER refuse_second BEFORE UPDATE OF triggered ON prospective_items
      WHEN OLD.content = 'second' BEGIN SELECT RAISE(ABORT, 'busy'); END`);
    if (call === 'prompt') {
      const result = await memory.getContext('tasks');
      expect(result.contextText).toContain('[time_based] first');
      expect(result.contextText).not.toContain('[time_based] second');
    } else {
      expect(await manager.checkProspective({})).toMatchObject([{ content: 'first' }]);
    }
    expect(await memory.reminders()).toMatchObject([{ content: 'second' }]);
  });

  it('restores each trigger and keeps only recurring reminders active after delivery', async () => {
    const first = await open();
    const triggerAt = 1_800_000_000_000;
    await first.memory.remind({ ...due, content: 'deadline', triggerAt });
    await first.memory.remind({ ...once, content: 'review', triggerType: 'event_based', triggerEvent: 'ready' });
    await first.memory.remind({
      ...once, content: 'quote', triggerType: 'context_based', cueText: 'pricing', similarityThreshold: 0.95,
    });
    await first.memory.remind({ ...due, content: 'repeat', triggerAt, recurring: true, importance: 0.5 });
    await closers.pop()!();

    const second = await open();
    expect(await second.memory.reminders()).toHaveLength(4);
    expect(await second.manager.checkProspective({ now: triggerAt - 1, queryEmbedding: [0, 0, 1] })).toEqual([]);
    const match = { now: triggerAt, events: ['ready'], queryEmbedding: [0.1, 0.2, 0.3] };
    expect((await second.manager.checkProspective(match)).map((item) => item.content).sort()).toEqual([
      'deadline', 'quote', 'repeat', 'review',
    ]);
    await closers.pop()!();

    const third = await open();
    expect((await third.manager.checkProspective(match)).map((item) => item.content)).toEqual(['repeat']);
  });

  it('lets only one of two managers claim a due reminder', async () => {
    const first = await open();
    const second = await open();
    await first.memory.remind({ ...due, content: 'renew' });
    expect(await second.memory.reminders()).toHaveLength(1);
    const results = await Promise.all([
      first.manager.checkProspective({ now: 1 }),
      second.manager.checkProspective({ now: 1 }),
    ]);
    expect(results.flat().map((item) => item.content)).toEqual(['renew']);
  });

  it('withholds other scopes without consuming them and drops a deleted scope on every handle', async () => {
    const { manager, memory, brain } = await open();
    const other = await open();
    await memory.remind({ ...due, content: 'shared task' });
    await memory.remind({ ...due, scopeId: 'alice', content: 'first task', recurring: true });
    await memory.remind({ ...due, scopeId: 'bob', content: 'second task' });
    await memory.remind({ ...due, scope: 'thread', scopeId: 'alice', content: 'thread task' });
    const prompt = async (scopeId: string) => (await manager.assembleForPrompt('tasks', 2000, mood, {
      scopes: [{ scope: 'user', scopeId }],
    })).contextText;
    const alice = await prompt('alice');
    expect(alice).toContain('shared task');
    expect(alice).toContain('first task');
    expect(alice).not.toContain('second task');
    expect(alice).not.toContain('thread task');
    expect(await other.memory.reminders()).toHaveLength(3);
    expect((await manager.deleteScope('user', 'alice')).deleted).toBe(0);
    expect(await brain.all("SELECT id FROM prospective_items WHERE scope = 'user' AND scope_id = 'alice'")).toEqual([]);
    const bob = await prompt('bob');
    expect(bob).toContain('second task');
    expect(bob).not.toContain('first task');
    expect((await other.manager.checkProspective({ scopes: [{ scope: 'thread', scopeId: 'alice' }] })).map((item) => item.content)).toEqual(['thread task']);
  });

  it('deletes linked reminders with their traces and leaves the rest of a shared scope alone', async () => {
    const { manager, memory, brain } = await open();
    const scope = { scope: 'user' as const, scopeId: 'session' };
    const trace = await manager.encode('Check a date.', mood, 'neutral', scope);
    const guest = await manager.encode('Check the time.', mood, 'neutral', { ...scope, turnUserId: 'guest' });
    await memory.remind({ ...due, ...scope, content: 'date', sourceTraceId: trace.id });
    await memory.remind({ ...due, ...scope, content: 'time', sourceTraceId: guest.id });
    await memory.remind({ ...due, ...scope, content: 'keep' });
    expect((await manager.deleteTraces([trace.id])).deleted).toBe(1);
    expect((await memory.reminders()).map((item) => item.content).sort()).toEqual(['keep', 'time']);
    const facade = await Memory.fromBrain(brain, { selfImprove: false, decay: false });
    try {
      expect(await facade.deleteScope('user', 'session', { turnUserId: 'guest' })).toEqual({ deleted: 1 });
      expect((await memory.reminders()).map((item) => item.content)).toEqual(['keep']);
      expect(await facade.deleteScope('user', 'session')).toEqual({ deleted: 0 });
      expect(await memory.reminders()).toEqual([]);
    } finally {
      await facade.close();
    }
  });

  it('moves owners even without traces and encodes overlapping plain ids exactly once', async () => {
    const { manager, memory } = await open();
    await memory.remind({ ...due, scopeId: 'a/b', content: 'slash' });
    await memory.remind({ ...due, scopeId: 'a%2Fb', content: 'percent' });
    const store = manager.getStore();
    await store.ensureEncodedScopeIds();
    expect((await manager.deleteScope('user', 'a%2Fb')).deleted).toBe(0);
    expect(await memory.reminders()).toMatchObject([{ content: 'percent', scopeId: 'a%252Fb' }]);
    expect(await store.refileScope('user', 'a%252Fb', 'moved')).toBe(0);
    await manager.deleteScope('user', 'moved');
    expect(await memory.reminders()).toEqual([]);
  });

  it('keeps a scoped reminder with its owner and the new copy of its trace on snapshot import', async () => {
    const { manager, memory } = await open();
    const owner = { scope: 'thread' as const, scopeId: 'discussion' };
    const trace = await manager.encode('Review the draft.', mood, 'neutral', { ...owner, turnUserId: 'guest' });
    await memory.remind({ ...due, ...owner, content: 'follow up', sourceTraceId: trace.id });
    const snapshot = await memory.exportSnapshot();
    await manager.deleteScope(owner.scope, owner.scopeId);
    await memory.importSnapshot(snapshot);
    expect(await memory.reminders()).toMatchObject([owner]);
    expect((await manager.deleteScope(owner.scope, owner.scopeId, { turnUserId: 'guest' })).deleted).toBe(1);
    expect(await memory.reminders()).toEqual([]);
  });

  it('restores the named contributors of a reminder source for a speaker deletion', async () => {
    const { manager, memory } = await open();
    const shared = { scope: 'thread' as const, scopeId: 'shared' };
    const trace = await manager.encode('Agreed', mood, 'neutral', shared);
    await memory.remind({ ...due, content: 'linked', sourceTraceId: trace.id });
    const snapshot = await memory.exportSnapshot();
    snapshot.traces[0]!.contributorIds = ['visitor'];
    snapshot.traces[0]!.threadFiler = 'owner';
    await manager.deleteScope('thread', 'shared');
    await memory.importSnapshot(snapshot);
    expect((await memory.exportSnapshot()).traces).toMatchObject([{ contributorIds: ['visitor'], threadFiler: 'owner' }]);
    expect((await manager.deleteScope('thread', 'shared', { turnUserId: 'visitor' })).deleted).toBe(1);
    expect(await memory.reminders()).toEqual([]);
  });

  it('keeps failed writes out of the cache and completes queued deletes before reads and shutdown', async () => {
    const { manager, memory, brain } = await open();
    await brain.exec(`CREATE TRIGGER reject_reminder BEFORE INSERT ON prospective_items
      BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    await expect(memory.remind({ ...due, content: 'refused' })).rejects.toThrow();
    const reminders = manager.getProspective()!;
    expect(reminders.getCount()).toBe(0);
    await brain.exec('DROP TRIGGER reject_reminder');
    const item = await manager.registerProspective({ ...due, content: 'cancel' });
    expect(reminders.remove(item.id)).toBe(true);
    expect(await memory.reminders()).toEqual([]);
    const other = await open();
    const cancel = await other.manager.registerProspective({ ...due, content: 'cancel remotely' });
    expect(await manager.removeProspective(cancel.id)).toBe(true);
    expect(await other.memory.reminders()).toEqual([]);
    await other.memory.remind({ ...due, content: 'clear' });
    other.manager.getProspective()!.clear();
    await closers.pop()!();
    expect(await memory.reminders()).toEqual([]);
  });

  it('deletes a person who owns only a reminder and lists only theirs in their export', async () => {
    const { brain, memory } = await open();
    const facade = await Memory.fromBrain(brain, { selfImprove: false, decay: false, forgotten: {} });
    closers.push(() => facade.close());
    const options = { memory: facade, agentId: 'agent', subject, wiki };
    await memory.remind({ ...due, ...alice, content: 'owned' });
    await memory.remind({ ...due, ...bob, content: 'other' });
    await memory.remind({ ...due, content: 'wide' });
    expect((await exportSubjectMemory(options)).held.reminders).toMatchObject([{ content: 'owned' }]);
    await forgetUserMemory(options);
    expect((await memory.reminders()).map((item) => item.content).sort()).toEqual(['other', 'wide']);
    await memory.remind({ ...due, ...alice, content: 'restored' });
    await reapplyTombstones(options);
    expect((await memory.reminders()).map((item) => item.content).sort()).toEqual(['other', 'wide']);
  });

  it('finds a conversation held only in reminders and sweeps it only after delivery', async () => {
    const { brain, memory, manager } = await open();
    const facade = await Memory.fromBrain(brain, { selfImprove: false, decay: false });
    closers.push(() => facade.close());
    const scopeId = conversationScopeKey('agent', subject);
    const owner = { scope: 'conversation' as const, scopeId };
    await memory.remind({ ...due, ...owner, content: 'wait' });
    expect(await facade.listConversationKeys()).toContain(scopeId);
    expect(await facade.listHeldSubjects()).toContainEqual(subject);
    await ensureScopeRow(brain, brain.brainId, scopeId, 1, brain.tables);
    const sweep = () => sweepRetention({ memory: facade, wiki, retention: { traces: { days: 1 } } });
    expect((await sweep()).scopes).toBe(0);
    expect(await manager.checkProspective({ scopes: [owner] })).toHaveLength(1);
    expect((await sweep()).scopes).toBe(1);
    expect(await brain.all('SELECT id FROM prospective_items')).toEqual([]);
  });

  it.each(['local', 'mind'] as const)('removes local reminders of a deleted scope in %s storage', async (rows) => {
    const { manager, memory } = await open(rows);
    await memory.remind({ ...due, ...alice, content: 'owned' });
    await memory.remind({ ...due, content: 'wide' });
    await manager.deleteScope('user', 'alice');
    expect(await memory.reminders()).toMatchObject([{ content: 'wide' }]);
  });

  it.each(['local', 'all'] as const)('removes reminders of deleted traces in %s storage', async (rows) => {
    const { manager, memory } = await open(rows);
    for (const soft of [true, false]) {
      const trace = await manager.encode('Source ' + soft, mood, 'neutral', { ...alice, turnUserId: 'guest' });
      await memory.remind({ ...due, content: 'linked', sourceTraceId: trace.id });
      if (soft) await manager.getStore().softDelete(trace.id);
      else await manager.deleteScope('user', 'alice', { turnUserId: 'guest' });
      expect(await memory.reminders()).toEqual([]);
      await expect(memory.remind({ ...due, content: 'late', sourceTraceId: trace.id })).rejects.toThrow(/source trace/i);
    }
  });

  it('removes a linked reminder when a tool deletes or merges its trace or consolidation prunes it', async () => {
    const { brain, manager, memory } = await open();
    const context = { gmiId: 'agent', personaId: 'p', userContext: { userId: 'alice' } };
    const first = await manager.encode('First', mood, 'neutral', alice);
    const second = await manager.encode('Second', mood, 'neutral', alice);
    for (const trace of [first, second]) {
      await memory.remind({ ...due, content: 'linked', sourceTraceId: trace.id });
    }
    const merge = await new MemoryMergeTool(brain).execute({ traceIds: [first.id, second.id] }, context);
    expect(merge.success).toBe(true);
    expect(await memory.reminders()).toMatchObject([{ sourceTraceId: merge.output!.survivorId }]);
    await new MemoryDeleteTool(brain).execute({ traceId: merge.output!.survivorId }, context);
    expect(await memory.reminders()).toEqual([]);
    const third = await manager.encode('Third', mood, 'neutral', alice);
    await memory.remind({ ...due, content: 'pruned', sourceTraceId: third.id });
    await new ConsolidationLoop(brain, manager.getGraph()!).run({ pruneThreshold: 2 });
    expect(await memory.reminders()).toEqual([]);
  });

  it('keeps the reminder of a note that consolidation merges into its twin', async () => {
    const { brain, manager, memory } = await open();
    const twins = [await manager.encode('Same words', mood, 'neutral', alice), await manager.encode('Same words', mood, 'neutral', alice)];
    for (const { id } of twins) await memory.remind({ ...due, content: id, sourceTraceId: id });
    expect(await new ConsolidationLoop(brain, manager.getGraph()!).run()).toMatchObject({ merged: 1 });
    const [left] = await brain.all<{ id: string }>('SELECT id FROM memory_traces WHERE deleted = 0');
    const reminders = await memory.reminders();
    expect(reminders.map((item) => item.content).sort()).toEqual(twins.map(({ id }) => id).sort());
    expect(new Set(reminders.map((item) => item.sourceTraceId))).toEqual(new Set([left!.id]));
  });

  it('brings the reminders of a deleted trace back with it', async () => {
    const { brain, manager, memory } = await open();
    const owner = { ...alice, scopeId: 'org/alice' };
    const facade = await Memory.fromBrain(brain, { selfImprove: false, decay: false });
    closers.push(() => facade.close());
    const trace = await manager.encode('Check a date.', mood, 'neutral', owner);
    await memory.remind({ ...due, ...owner, content: 'again', recurring: true, sourceTraceId: trace.id });
    await memory.remind({ ...due, ...owner, content: 'shown', sourceTraceId: trace.id });
    await manager.checkProspective({ scopes: [owner] });
    // As the learning ledger keeps it.
    const before = JSON.parse(JSON.stringify(await facade.readTrace(trace.id)));
    await facade.forget(trace.id);
    expect(await brain.all('SELECT id FROM prospective_items')).toEqual([]);
    await manager.ensureEncodedScopeIds();
    await facade.restoreTrace(trace.id, before);
    expect(await brain.all('SELECT content, scope_id, triggered, recurring FROM prospective_items ORDER BY content')).toEqual([
      { content: 'again', scope_id: 'org%2Falice', triggered: 1, recurring: 1 },
      { content: 'shown', scope_id: 'org%2Falice', triggered: 1, recurring: 0 },
    ]);
  });

  it('owes the log a checkpoint once a scope of reminders alone is deleted', async () => {
    const { brain, memory } = await open();
    const facade = await Memory.fromBrain(brain, { selfImprove: false, decay: false });
    closers.push(() => facade.close());
    await memory.remind({ ...due, ...alice, content: 'private' });
    expect((await facade.finishErasure()).log).toBe('not owed');
    await facade.deleteScope('user', 'alice');
    expect((await facade.finishErasure()).log).not.toBe('not owed');
  });

  it('leaves out an imported reminder whose trace the file lacks, though the brain has another of that id', async () => {
    const source = await open();
    const target = await open('all', 'agent', 1, 'copy.sqlite');
    const unrelated = await target.manager.encode('Unrelated', mood, 'neutral', alice);
    await source.memory.remind({ ...due, content: 'orphan' });
    await source.brain.run('UPDATE prospective_items SET source_trace_id = ?', [unrelated.id]);
    const file = path.join(dir, 'export.sqlite');
    await source.brain.exportToSqlite(file);
    const facade = await Memory.fromBrain(target.brain, { selfImprove: false, decay: false });
    closers.push(() => facade.close());
    expect(await facade.importFrom(file)).toMatchObject({ skipped: 1, errors: [] });
    expect(await target.memory.reminders()).toEqual([]);
  });

  it('delivers what is due by time while a cue cannot be embedded', async () => {
    const { manager, memory } = await open();
    const embed = vi.spyOn(manager.getConfig().embeddingManager, 'generateEmbeddings');
    embed.mockResolvedValueOnce({ embeddings: [[]], modelId: 'test', providerId: 'test', usage: { totalTokens: 0 } });
    await memory.remind({ ...cue, content: 'waits for its vector' });
    await memory.remind({ ...due, content: 'due' });
    embed.mockRejectedValueOnce(new Error('The embedding service is down.'));
    expect(await manager.checkProspective({ queryEmbedding: [1, 0, 0] })).toMatchObject([{ content: 'due' }]);
    expect(await memory.reminders()).toMatchObject([{ content: 'waits for its vector' }]);
  });

  it('refuses a reminder whose source was removed during embedding', async () => {
    const { manager, memory } = await open();
    const trace = await manager.encode('Original', mood, 'neutral', alice);
    const gate = latch();
    const embedder = manager.getConfig().embeddingManager;
    const embed = embedder.generateEmbeddings.bind(embedder);
    vi.spyOn(embedder, 'generateEmbeddings').mockImplementationOnce(async (request) => {
      await gate.wait;
      return embed(request);
    });
    const pending = memory.remind({ ...cue, content: 'late', sourceTraceId: trace.id });
    await manager.deleteTraces([trace.id]);
    gate.release();
    await expect(pending).rejects.toThrow(/source trace/i);
    expect(await memory.reminders()).toEqual([]);
  });

  it.each(['facade', 'manager'])('keeps a reminder in step with its trace when the %s cannot delete the row', async (path) => {
    const { brain, memory, manager } = await open();
    const facade = await Memory.fromBrain(brain, { selfImprove: false, decay: false });
    closers.push(() => facade.close());
    const trace = await manager.encode('Original', mood, 'neutral', alice);
    await memory.remind({ ...due, content: 'linked', sourceTraceId: trace.id });
    await brain.exec(`CREATE TRIGGER refuse_trace BEFORE DELETE ON memory_traces
      BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    const deleter = path === 'facade' ? facade : manager;
    await expect(deleter.deleteTraces([trace.id])).rejects.toThrow();
    // The manager marks a row as deleted before it deletes it.
    const marked = path === 'manager';
    expect(await brain.get('SELECT deleted FROM memory_traces WHERE id = ?', [trace.id])).toMatchObject({ deleted: marked ? 1 : 0 });
    expect(await memory.reminders()).toHaveLength(marked ? 0 : 1);
    await facade.forget(trace.id);
    expect(await memory.reminders()).toEqual([]);
  });

  it('does not revive a failed removal or swallow its error during a prompt', async () => {
    const { brain, manager, memory } = await open();
    const item = await manager.registerProspective({ ...due, content: 'removed task' });
    await brain.exec(`CREATE TRIGGER refuse_delete BEFORE DELETE ON prospective_items
      BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    const reminders = manager.getProspective()!;
    expect(reminders.remove(item.id)).toBe(true);
    expect((await memory.getContext('tasks')).contextText).not.toContain('removed task');
    await expect(reminders.settled()).rejects.toThrow();
    expect(await memory.reminders()).toEqual([]);
  });

  it('waits at shutdown for a queued row delete', async () => {
    const { manager, brain } = await open();
    const item = await manager.registerProspective({ ...due, content: 'pending' });
    const started = latch();
    const finish = latch();
    const run = brain.run.bind(brain);
    vi.spyOn(brain, 'run').mockImplementation(async (sql, params) => {
      if (sql.includes('DELETE FROM prospective_items')) {
        started.release();
        await finish.wait;
      }
      return run(sql, params);
    });
    const reminders = manager.getProspective()!;
    const settling = latch();
    const settled = reminders.settled.bind(reminders);
    vi.spyOn(reminders, 'settled').mockImplementationOnce(() => {
      settling.release();
      return settled();
    });
    reminders.remove(item.id);
    await started.wait;
    const shutdown = manager.shutdown();
    await Promise.race([shutdown, settling.wait]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const waiting = manager.getProspective() === reminders;
    finish.release();
    await shutdown;
    expect(waiting).toBe(true);
    expect(await brain.all('SELECT id FROM prospective_items')).toEqual([]);
  });

  it('waits for consolidation before reporting a failed removal at shutdown', async () => {
    const { manager, brain } = await open();
    const item = await manager.registerProspective({ ...due, content: 'pending' });
    await brain.exec(`CREATE TRIGGER failed_delete BEFORE DELETE ON prospective_items
      BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    const gate = latch();
    const started = latch();
    const idle = vi.spyOn(ConsolidationPipeline.prototype, 'waitForIdle').mockImplementationOnce(() => {
      started.release();
      return gate.wait;
    });
    const disposed = vi.spyOn(manager.getStore(), 'dispose');
    const reported = latch();
    const reminders = manager.getProspective()!;
    const settled = reminders.settled.bind(reminders);
    vi.spyOn(reminders, 'settled').mockImplementationOnce(() => settled().finally(reported.release));
    reminders.remove(item.id);
    const shutdown = manager.shutdown();
    const failure = expect(shutdown).rejects.toThrow();
    await Promise.all([started.wait, reported.wait]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const waiting = !disposed.mock.calls.length;
    gate.release();
    await failure;
    idle.mockRestore();
    expect(waiting).toBe(true);
  });

  it('persists local reminders when a Brain is attached', async () => {
    const { memory, manager, brain } = await open('local');
    await brain.exec(`CREATE TRIGGER refuse_one BEFORE INSERT ON prospective_items WHEN NEW.content = 'refused'
      BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    await memory.remind({ ...due, ...alice, content: 'refused' });
    await memory.remind({ ...due, ...alice, content: 'before attachment' });
    manager.getStore().setBrain(brain);
    await expect(manager.getProspective()!.settled()).rejects.toThrow();
    const other = await open();
    expect(await other.memory.reminders()).toMatchObject([{ content: 'before attachment', ...alice }]);
  });

  it('retries missing and mismatched cues together and saves usable answers', async () => {
    const { manager, memory } = await open();
    const embed = vi.spyOn(manager.getConfig().embeddingManager, 'generateEmbeddings');
    const response = (embeddings: number[][]) => ({ embeddings, modelId: 'test', providerId: 'test', usage: { totalTokens: 0 } });
    embed.mockResolvedValueOnce(response([[]])).mockResolvedValueOnce(response([[1, 2]]));
    await memory.remind({ ...cue, content: 'missing', recurring: true });
    await memory.remind({ ...cue, cueText: 'edit', content: 'wrong size', recurring: true });
    embed.mockClear();
    const query = { queryEmbedding: [1, 0, 0] };
    embed.mockResolvedValueOnce(response([[], []]));
    expect(await manager.checkProspective(query)).toEqual([]);
    expect(embed).toHaveBeenCalledTimes(1);
    expect(embed).toHaveBeenCalledWith({ texts: expect.arrayContaining(['review', 'edit']) });
    embed.mockResolvedValueOnce(response([[1, 0, 0], [1, 0, 0]]));
    expect(await manager.checkProspective(query)).toHaveLength(2);
    const other = await open();
    const again = vi.spyOn(other.manager.getConfig().embeddingManager, 'generateEmbeddings');
    expect(await other.manager.checkProspective(query)).toHaveLength(2);
    expect(again).not.toHaveBeenCalled();
  });

  it('exports plain snapshot owners and relinks cold traces in an encoded Brain', async () => {
    const first = await open();
    const owner = { ...alice, scopeId: 'org/alice' };
    const trace = await first.manager.encode('Source', mood, 'neutral', owner);
    await first.memory.remind({ ...due, ...owner, content: 'linked', sourceTraceId: trace.id });
    await first.manager.ensureEncodedScopeIds();
    await closers.pop()!();
    const cold = await open();
    const snapshot = await cold.memory.exportSnapshot();
    expect(snapshot.traces).toMatchObject([owner]);
    expect(snapshot.prospectiveItems).toMatchObject([owner]);
    const target = await open('all', 'copy', 1, 'copy.sqlite');
    await target.manager.ensureEncodedScopeIds();
    expect(await target.memory.importSnapshot(snapshot)).toEqual({ imported: 1, conflicts: 0 });
    expect(await target.manager.checkProspective({ scopes: [owner] })).toEqual([]);
    expect(await target.memory.reminders()).toMatchObject([{ scopeId: 'org%2Falice', sourceTraceId: expect.any(String) }]);
    await target.manager.deleteScope('user', 'org%2Falice');
    expect(await target.memory.reminders()).toEqual([]);
    expect((await target.memory.importSnapshot({ ...snapshot, traces: [] })).conflicts).toBe(1);
    expect(await target.memory.reminders()).toEqual([]);
  });

  it('keeps a namespaced owner distinct from a plain id containing a slash in one snapshot', async () => {
    const first = await open();
    await first.manager.ensureEncodedScopeIds();
    const namespaced = { ...alice, scopeId: 'org/alice' };
    const literal = { ...alice, scopeId: 'org%2Falice' };
    const trace = await first.manager.encode('Source', mood, 'neutral', namespaced);
    await first.memory.remind({ ...due, ...namespaced, content: 'team', sourceTraceId: trace.id });
    await first.memory.remind({ ...due, ...literal, content: 'literal' });
    const snapshot = await first.memory.exportSnapshot();
    const target = await open('all', 'copy', 1, 'copy.sqlite');
    await target.manager.ensureEncodedScopeIds();
    expect((await target.memory.importSnapshot(snapshot)).conflicts).toBe(0);
    expect(await target.manager.checkProspective({ scopes: [literal] })).toMatchObject([{ content: 'literal' }]);
    expect((await target.manager.deleteScope('user', namespaced.scopeId)).deleted).toBe(1);
    expect(await target.memory.reminders()).toEqual([]);
    const plain = await open('all', 'plain', 1, 'plain.sqlite');
    expect((await plain.memory.importSnapshot(snapshot)).conflicts).toBe(2);
    expect(await plain.memory.reminders()).toMatchObject([{ content: 'literal', scopeId: 'org/alice' }]);
  });

  it.each(['facade', 'brain', 'migration'])('moves reminders with live sources and preserves delivery on a %s merge', async (route) => {
    const source = await open();
    const owner = { ...alice, scopeId: 'org/alice' };
    const trace = await source.manager.encode('Source', mood, 'neutral', owner);
    await source.memory.remind({ ...due, ...owner, content: 'linked', sourceTraceId: trace.id });
    await source.memory.remind({ ...due, content: 'wide' });
    await source.memory.remind({ ...due, content: 'orphan' });
    await source.memory.remind({ ...due, ...bob, content: 'shown in source' });
    await source.brain.run("UPDATE prospective_items SET source_trace_id = 'absent' WHERE content = 'orphan'");
    const file = path.join(dir, 'export.sqlite');
    await source.brain.exportToSqlite(file);
    const target = await open('all', 'agent', 1, 'copy.sqlite');
    const facade = await Memory.fromBrain(target.brain, { selfImprove: false, decay: false });
    closers.push(() => facade.close());
    const scopes = [{ ...owner, scopeId: route === 'migration' ? owner.scopeId : 'org%2Falice' }];
    if (route !== 'migration') await target.manager.ensureEncodedScopeIds();
    const copy = async (input: string) => {
      if (route === 'facade') {
        const report = await facade.importFrom(input);
        expect(report.errors).toEqual([]);
        expect(report.skipped).toBeGreaterThan(0);
      } else if (route === 'brain') {
        expect((await target.brain.importFromSqlite(input)).tablesImported.prospective_items).toBe(input === file ? 3 : 1);
      } else {
        const report = await MigrationEngine.migrate({
          from: { type: 'sqlite', path: input }, to: { type: 'sqlite', path: path.join(dir, 'copy.sqlite') },
        });
        expect(report.errors).toEqual([]);
      }
    };
    await copy(file);
    expect(await target.memory.reminders()).toHaveLength(3);
    expect(await target.manager.checkProspective({})).toMatchObject([{ content: 'wide' }]);
    expect(await target.manager.checkProspective({ scopes })).toMatchObject([{ content: 'linked', sourceTraceId: trace.id }]);
    expect(await source.manager.checkProspective({ scopes: [bob] })).toContainEqual(expect.objectContaining({ content: 'shown in source' }));
    const updated = path.join(dir, 'updated.sqlite');
    await source.brain.exportToSqlite(updated);
    await copy(updated);
    expect(await target.memory.reminders()).toEqual([]);
  });

  it.skipIf(!process.env.AGENTOS_TEST_POSTGRES_URL)('moves cues through a prefixed Postgres store and replays forgotten owners before export', async () => {
    const url = new URL(process.env.AGENTOS_TEST_POSTGRES_URL!);
    const admin = createPostgresAdapter({ connectionString: url.toString() });
    const schema = `reminders_${randomUUID().replaceAll('-', '')}`;
    await admin.open();
    closers.push(async () => {
      try {
        await admin.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await admin.close();
      }
    });
    await admin.exec(`CREATE SCHEMA "${schema}"`);
    url.searchParams.set('options', `-c search_path=${schema},public`);
    const postgres = { type: 'postgres', connectionString: url.toString(), tablePrefix: 'copy_' } as const;
    const pg = await Brain.openPostgres(postgres.connectionString, { brainId: 'shared', tablePrefix: postgres.tablePrefix });
    closers.push(() => pg.close());
    const facade = await Memory.fromBrain(pg, { selfImprove: false, decay: false, forgotten: {} });
    closers.push(() => facade.close());
    const source = await open();
    await source.memory.observe('user', 'check the proof', alice);
    await source.memory.remind({ ...due, content: 'wide', triggerAt: 1_800_000_000_000 });
    const file = path.join(dir, 'source.sqlite');
    await source.brain.exportToSqlite(file);
    const uploaded = await MigrationEngine.migrate({ from: { type: 'sqlite', path: file }, to: postgres });
    expect(uploaded.errors).toEqual([]);
    const pathBack = path.join(dir, 'return.sqlite');
    const destination = await Brain.openSqlite(pathBack, { brainId: 'shared' });
    await destination.close();
    const downloaded = await MigrationEngine.migrate({ from: postgres, to: { type: 'sqlite', path: pathBack } });
    expect(downloaded.errors).toEqual([]);
    const target = await open('all', 'agent', 1, 'return.sqlite');
    expect(await target.memory.reminders()).toContainEqual(expect.objectContaining({ triggerAt: 1_800_000_000_000 }));
    expect(await target.manager.checkProspective({ now: 1, scopes: [alice], queryEmbedding: [1, 2, 3] })).toMatchObject([
      { ...alice, heard: true, cueEmbedding: expect.any(Array) },
    ]);
    await facade.forgotten!.markForgotten(subject);
    await facade.export(path.join(dir, 'after.sqlite'), { format: 'sqlite' });
    expect(await pg.all('SELECT content FROM copy_prospective_items')).toEqual([{ content: 'wide' }]);
  });

  it('keeps the reminders of a mind separate from the Brain', async () => {
    const shared = await open();
    const mind = await open('mind');
    await shared.memory.remind({ ...due, content: 'saved' });
    await mind.memory.remind({ ...due, content: 'local' });
    expect((await mind.memory.reminders()).map((item) => item.content)).toEqual(['local']);
    expect(await shared.brain.all('SELECT content FROM prospective_items')).toEqual([{ content: 'saved' }]);
  });
});
