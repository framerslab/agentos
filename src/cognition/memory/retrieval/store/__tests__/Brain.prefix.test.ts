import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPostgresAdapter, createStorageFeatures, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { expect, it, vi } from 'vitest';
import { Memory } from '../../../io/facade/Memory.js';
import { SqlStorageMemoryArchive } from '../../../archive/SqlStorageMemoryArchive.js';
import { sha256 } from '../../../core/util/crossPlatformCrypto.js';
import { brainOf } from '../../../io/facade/handedBrain.js';
import { Brain } from '../Brain.js';
import { conversationScopeKey } from '../conversationScopeKey.js';
import { SqlKnowledgeGraph } from '../SqlKnowledgeGraph.js';
import { memoryGraphEdgesAmong, SqlMemoryGraph } from '../SqlMemoryGraph.js';

const postgresUrl = process.env.AGENTOS_TEST_POSTGRES_URL;
const tablePrefix = 'agentos_brain_';

async function exercisePrefix(db: StorageAdapter): Promise<void> {
  await db.exec("CREATE TABLE memory_traces (value TEXT); INSERT INTO memory_traces VALUES ('host')");
  const exec = db.exec.bind(db);
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const creation = vi.spyOn(db, 'exec').mockImplementationOnce(async (sql) => {
    enter();
    await hold;
    await exec(sql);
  });
  const explicit = Brain.openWithAdapter(db, { brainId: 'prefix-case', tablePrefix });
  await entered;
  const implicit = Brain.openWithAdapter(db, { brainId: 'prefix-case' });
  release();
  try {
    const [, selected] = await Promise.all([explicit, implicit]);
    expect(selected.tablePrefix).toBe(tablePrefix);
  } finally {
    creation.mockRestore();
  }

  const memory = await Memory.createWithAdapter(db, {
    brainId: 'prefix-case', tablePrefix, graph: true, selfImprove: false, leaveAdapterOpen: true,
  });
  const brain = brainOf(memory);
  const dir = await mkdtemp(join(tmpdir(), 'agentos-brain-prefix-'));
  try {
    const trace = await memory.remember('prefixed memory', { scope: 'user', scopeId: 'fixture' });
    expect((await memory.recall('prefixed', { scope: 'user', scopeId: 'fixture' })).map(({ trace }) => trace.id)).toEqual([trace.id]);
    expect(await db.all('SELECT value FROM memory_traces')).toEqual([{ value: 'host' }]);
    expect((await new SqlKnowledgeGraph(brain).getEntity(trace.id))?.id).toBe(trace.id);
    expect(await db.all('SELECT id FROM agentos_brain_knowledge_nodes')).toEqual([{ id: trace.id }]);

    const archive = new SqlStorageMemoryArchive(db, brain.features, brain.brainId, { tablePrefix });
    await archive.initialize();
    await archive.store({
      traceId: trace.id,
      agentId: 'fixture-agent',
      verbatimContent: trace.content,
      contentHash: await sha256(trace.content),
      traceType: 'episodic',
      emotionalContext: { valence: 0, arousal: 0, dominance: 0, intensity: 0, gmiMood: 'neutral' },
      entities: [],
      tags: [],
      createdAt: trace.createdAt,
      archivedAt: trace.createdAt + 1,
      archiveReason: 'temporal_gist',
    });
    await archive.rehydrate(trace.id);
    const lastAccess = await archive.lastAccessedAt(trace.id);

    const portablePath = join(dir, 'portable.sqlite');
    await brain.exportToSqlite(portablePath);
    const portable = await Brain.openSqlite(portablePath, { brainId: brain.brainId, tablePrefix: '' });
    try {
      expect(await portable.all('SELECT id, content FROM memory_traces')).toEqual([{ id: trace.id, content: 'prefixed memory' }]);
      expect(await portable.all('SELECT trace_id FROM archived_traces')).toEqual([{ trace_id: trace.id }]);
      expect(await portable.all('SELECT trace_id FROM archive_access_log')).toEqual([{ trace_id: trace.id }]);
      const legacy = await Brain.openSqlite(join(dir, 'legacy.sqlite'), { brainId: 'legacy' });
      try {
        await legacy.importFromSqlite(portablePath);
        expect(await legacy.all('SELECT brain_id, id FROM memory_traces')).toEqual([{ brain_id: 'legacy', id: trace.id }]);
        const importedArchive = new SqlStorageMemoryArchive(legacy.adapter, legacy.features, legacy.brainId);
        await importedArchive.initialize();
        expect(await importedArchive.list()).toMatchObject([{ traceId: trace.id, archivedAt: trace.createdAt + 1 }]);
        expect(await importedArchive.lastAccessedAt(trace.id)).toBe(lastAccess);
      } finally {
        await legacy.close();
      }
    } finally {
      await portable.close();
    }
    await expect(Brain.openWithAdapter(db, { brainId: brain.brainId })).resolves.toMatchObject({ tablePrefix });
    const scopeId = conversationScopeKey('fixture-agent', { kind: 'user', id: 'fixture-subject' });
    const wikiTrace = await memory.remember('An operator-approved note.', { scope: 'conversation', scopeId });
    const edge = {
      sourceId: trace.id,
      targetId: wikiTrace.id,
      type: 'SAME_TOPIC' as const,
      weight: 0.5,
      createdAt: Date.now(),
    };
    await new SqlMemoryGraph(brain).addEdge(edge);
    expect(await memoryGraphEdgesAmong(brain, [trace.id, wikiTrace.id])).toEqual([edge]);
    const compiledIds: string[] = [];
    memory.attachWiki({
      validateStoredDay: true,
      storeFor: () => ({ readPage: async () => null, writePage: async () => {} }),
      compiler: {
        compile: async ({ traces }) => {
          compiledIds.push(...traces.map(({ id }) => id));
          return { pagesWritten: [], tracesConsumed: traces.length, conflicts: [] };
        },
      },
    });
    expect((await memory.compileWiki({ reason: 'explicit' })).tracesConsumed).toBe(1);
    expect(compiledIds).toEqual([wikiTrace.id]);
    await db.exec('CREATE TABLE brain_meta (brain_id TEXT, key TEXT, value TEXT)');
    await expect(Brain.openWithAdapter(db, { brainId: brain.brainId })).rejects.toThrow('Set tablePrefix explicitly');
    await expect(Brain.openWithAdapter(db, { brainId: brain.brainId, tablePrefix })).resolves.toMatchObject({ tablePrefix });
  } finally {
    await rm(dir, { recursive: true, force: true });
    await memory.close();
  }
}

async function exerciseArchiveFirst(db: StorageAdapter): Promise<void> {
  const archive = new SqlStorageMemoryArchive(db, createStorageFeatures(db), 'archive-first', { tablePrefix });
  await archive.initialize();
  const brain = await Brain.openWithAdapter(db, { brainId: 'archive-first' });
  expect(brain.tablePrefix).toBe(tablePrefix);
  const reopened = new SqlStorageMemoryArchive(db, brain.features, brain.brainId);
  await reopened.initialize();
  expect(await reopened.list()).toEqual([]);
}

async function exerciseArchiveMetadata(db: StorageAdapter): Promise<void> {
  await db.exec('CREATE TABLE agentos_brain_brain_meta (brain_id TEXT, key TEXT, value TEXT)');
  const archive = new SqlStorageMemoryArchive(db, createStorageFeatures(db), 'archive-metadata');
  await archive.initialize();
  expect(await db.all('SELECT trace_id FROM agentos_brain_archived_traces')).toEqual([]);
  await expect(db.get('SELECT trace_id FROM archived_traces')).rejects.toThrow();
}

const scenarios = [
  { behavior: 'isolates tables and exports portable names', exercise: exercisePrefix },
  { behavior: 'reopens a family first created by the archive', exercise: exerciseArchiveFirst },
  { behavior: 'opens the archive in the namespace of a Brain metadata marker', exercise: exerciseArchiveMetadata },
];

it.each(scenarios)('$behavior on SQLite', async ({ exercise }) => {
  const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  try {
    await exercise(db);
  } finally {
    await db.close();
  }
});

it.skipIf(!postgresUrl).each(scenarios)('$behavior on Postgres', async ({ exercise }) => {
  const segment = `agentos_brain_prefix_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
  const db = createPostgresAdapter({ connectionString: postgresUrl!, segment, typeParsers: { int8: 'number' } });
  const admin = createPostgresAdapter({ connectionString: postgresUrl! });
  await db.open();
  try {
    await exercise(db);
  } finally {
    await db.close();
    await admin.open();
    try {
      await admin.exec(`DROP SCHEMA IF EXISTS "${segment}" CASCADE`);
    } finally {
      await admin.close();
    }
  }
});
