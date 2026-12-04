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
  await db.exec(DDL_ARCHIVED_TRACES.replaceAll('BIGINT', 'INTEGER'));
  await db.exec(DDL_ARCHIVE_ACCESS_LOG.replaceAll('BIGINT', 'INTEGER'));

  const archive = new SqlStorageMemoryArchive(db, features, 'archive-test');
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
  await archive.store({ ...trace, traceId: 'legacy-trace', createdAt: 10, archivedAt: 20 });
  await archive.initialize();
  await archive.store(trace);
  expect(await archive.list()).toMatchObject([
    { traceId: 'legacy-trace', archivedAt: 20 },
    { traceId: trace.traceId, archivedAt: trace.archivedAt },
  ]);

  const accessedAt = trace.archivedAt + 1000;
  const now = vi.spyOn(Date, 'now').mockReturnValue(accessedAt);
  try {
    const reads = await Promise.all([archive.rehydrate(trace.traceId), archive.rehydrate(trace.traceId)]);
    expect(reads).toMatchObject([
      { verbatimContent, archivedAt: trace.archivedAt },
      { verbatimContent, archivedAt: trace.archivedAt },
    ]);
  } finally {
    now.mockRestore();
  }
  expect(await archive.lastAccessedAt(trace.traceId)).toBe(accessedAt);
  expect(await db.all('SELECT trace_id FROM archive_access_log')).toEqual([{ trace_id: trace.traceId }]);
  await archive.initialize();
  expect(await archive.list()).toHaveLength(2);
}

it('preserves legacy archives and coalesces simultaneous accesses on SQLite', async () => {
  const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  try {
    await roundTrip(db);
  } finally {
    await db.close();
  }
});

it.skipIf(!postgresUrl)('widens populated Postgres archives and coalesces simultaneous accesses', async () => {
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
