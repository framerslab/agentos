import { randomUUID } from 'node:crypto';
import { createPostgresAdapter, createStorageFeatures, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { expect, it, vi } from 'vitest';
import {
  DDL_ARCHIVE_ACCESS_LOG,
  DDL_ARCHIVED_TRACES,
  SqlStorageMemoryArchive,
} from '../SqlStorageMemoryArchive.js';
import type { ArchivedTrace } from '../IMemoryArchive.js';
import { sha256 } from '../../core/util/crossPlatformCrypto.js';

const postgresUrl = process.env.AGENTOS_TEST_POSTGRES_URL;

async function roundTrip(db: StorageAdapter): Promise<void> {
  const features = createStorageFeatures(db);
  const scoped = new SqlStorageMemoryArchive(db, features, 'archive-test', { tablePrefix: 'agentos_brain_' });
  const implicit = new SqlStorageMemoryArchive(db, features, 'archive-test');
  const exec = db.exec.bind(db);
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const schema = vi.spyOn(db, 'exec').mockImplementationOnce(async (sql) => {
    enter();
    await hold;
    await exec(sql);
  });
  const reads = vi.spyOn(db, 'get');
  const creating = scoped.initialize();
  await entered;
  const readsBefore = reads.mock.calls.length;
  const detecting = implicit.initialize();
  await Promise.resolve();
  const searchedBeforeCreation = reads.mock.calls.length !== readsBefore;
  release();
  try {
    await Promise.all([creating, detecting]);
    expect(searchedBeforeCreation).toBe(false);
  } finally {
    schema.mockRestore();
    reads.mockRestore();
  }

  await db.exec(DDL_ARCHIVED_TRACES.replaceAll('BIGINT', 'INTEGER'));
  await db.exec(DDL_ARCHIVE_ACCESS_LOG.replaceAll('BIGINT', 'INTEGER'));

  const legacy = new SqlStorageMemoryArchive(db, features, 'archive-test', { tablePrefix: '' });
  await legacy.initialize();
  const verbatimContent = 'Archive fixture';
  const trace: ArchivedTrace = {
    traceId: 'trace-1',
    agentId: 'agent-1',
    verbatimContent,
    contentHash: await sha256(verbatimContent),
    traceType: 'episodic',
    emotionalContext: { valence: 0, arousal: 0, dominance: 0, intensity: 0, gmiMood: 'neutral' },
    entities: [],
    tags: [],
    createdAt: 1_760_000_000_000,
    archivedAt: 1_760_000_001_000,
    archiveReason: 'temporal_gist',
  };
  await legacy.store(trace);
  expect(await legacy.list()).toMatchObject([{ traceId: trace.traceId, archivedAt: trace.archivedAt }]);
  expect(await legacy.rehydrate(trace.traceId)).toMatchObject({ verbatimContent, archivedAt: trace.archivedAt });
  expect(await legacy.lastAccessedAt(trace.traceId)).toBeGreaterThanOrEqual(trace.archivedAt);
  expect(await scoped.list()).toEqual([]);
  await scoped.store({ ...trace, traceId: 'scoped-trace' });
  expect(await implicit.list()).toMatchObject([{ traceId: 'scoped-trace' }]);
  expect(await scoped.list()).toMatchObject([{ traceId: 'scoped-trace' }]);
  expect(await legacy.list()).toMatchObject([{ traceId: trace.traceId }]);
  const detected = new SqlStorageMemoryArchive(db, features, 'archive-test');
  await expect(detected.initialize()).rejects.toThrow('Set tablePrefix explicitly');
  await db.exec('DROP TABLE archived_traces; DROP TABLE archive_access_log');
  await detected.initialize();
  expect(await detected.list()).toMatchObject([{ traceId: 'scoped-trace' }]);

  await db.exec(DDL_ARCHIVE_ACCESS_LOG);
  await expect(new SqlStorageMemoryArchive(db, features, 'archive-test').initialize()).rejects.toThrow('Set tablePrefix explicitly');
}

it('preserves archived and access times with legacy SQLite tables and isolates a prefixed archive', async () => {
  const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  try {
    await roundTrip(db);
  } finally {
    await db.close();
  }
});

it.skipIf(!postgresUrl)('preserves archived and access times with legacy integer Postgres columns and isolates a prefixed archive', async () => {
  const segment = `agentos_archive_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
  const db = createPostgresAdapter({ connectionString: postgresUrl!, segment });
  const admin = createPostgresAdapter({ connectionString: postgresUrl! });
  await db.open();
  try {
    await roundTrip(db);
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
