import { randomUUID } from 'node:crypto';
import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { expect, it } from 'vitest';
import { SqlHnswIndexStorage } from '../SqlHnswIndexStorage.js';

const url = process.env.AGENTOS_TEST_POSTGRES_URL;

async function roundTrip(adapter: StorageAdapter): Promise<void> {
  const first = new SqlHnswIndexStorage(adapter, 'rag', 'docs');
  const other = new SqlHnswIndexStorage(adapter, 'brain', 'docs');
  const snapshot = { bytes: Uint8Array.of(0, 1, 255), labelMap: '{"entries":[[0,"doc-1"]]}' };
  const opened = await first.read();
  expect(await first.write(opened.generation, snapshot)).toBe(true);
  expect((await other.read()).snapshot).toBeNull();

  const reopened = new SqlHnswIndexStorage(adapter, 'rag', 'docs');
  const { generation, snapshot: restored } = await reopened.read();
  expect(restored?.labelMap).toBe(snapshot.labelMap);
  expect([...restored!.bytes]).toEqual([...snapshot.bytes]);
  expect((await new SqlHnswIndexStorage(adapter, 'rag', 'other-docs').read()).snapshot).toBeNull();

  await Promise.all([
    first.write(generation, { bytes: Uint8Array.of(2), labelMap: '{"item":2}' }),
    reopened.write(generation, { bytes: Uint8Array.of(3), labelMap: '{"item":3}' }),
  ]);
  const { snapshot: last } = await first.read();
  expect(last?.bytes[0]).toBe(JSON.parse(last!.labelMap).item);
  await first.clear();
  expect(await reopened.write(generation, snapshot)).toBe(false);
  const afterErase = await new SqlHnswIndexStorage(adapter, 'rag', 'docs').read();
  expect(afterErase.snapshot).toBeNull();
  expect(afterErase.generation).not.toBe(generation);
  await reopened.write(afterErase.generation, snapshot);
  expect((await first.read()).snapshot).toMatchObject({ labelMap: snapshot.labelMap });
}

it('persists one HNSW binary and its label map atomically on SQLite', async () => {
  const adapter = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  try {
    await roundTrip(adapter);
  } finally {
    await adapter.close();
  }
});

it.skipIf(!url)('persists one HNSW binary and its label map atomically on Postgres', async () => {
  const segment = `agentos_hnsw_${randomUUID().replaceAll('-', '')}`;
  const adapter = createPostgresAdapter({ connectionString: url!, segment });
  const admin = createPostgresAdapter({ connectionString: url! });
  await adapter.open();
  try {
    await roundTrip(adapter);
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
