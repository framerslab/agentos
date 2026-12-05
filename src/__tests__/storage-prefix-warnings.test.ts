import { randomUUID } from 'node:crypto';
import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { expect, it, vi } from 'vitest';
import { GraphRAGEngine } from '../cognition/rag/graphrag/GraphRAGEngine.js';
import { createProvenancePack } from '../extensions/packs/provenance-pack.js';
import { SqlTelephonyCallStore } from '../io/channels/telephony/TelephonyCallStore.js';
import { profiles } from '../safety/provenance/index.js';

const url = process.env.AGENTOS_TEST_POSTGRES_URL;

async function warnOnDefaultTables(db: StorageAdapter) {
  const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
  const provenance = profiles.custom(profiles.mutableDev(), { anchorIntervalMs: 0 });
  const engine = new GraphRAGEngine({ persistenceAdapter: db });
  const scopedGraph = new GraphRAGEngine({ persistenceAdapter: db });
  const list = [
    createProvenancePack(provenance, db, 'fixture'),
    createProvenancePack(provenance, db, 'fixture', 'audit_'),
  ];
  const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    await engine.initialize({ engineId: 'fixture' });
    await engine.shutdown();
    await engine.initialize({ engineId: 'fixture' });
    await scopedGraph.initialize({ engineId: 'fixture', tablePrefix: 'notes_' });
    for (const pack of list) await pack.descriptors[0]?.onActivate?.({ logger });
    await list[0].descriptors[0]?.onDeactivate?.({ logger });
    await list[0].descriptors[0]?.onActivate?.({ logger });
    new SqlTelephonyCallStore(db);
    new SqlTelephonyCallStore(db, 'calls_fixture');

    expect(consoleWarn.mock.calls.map(([message]) => message)).toEqual(expect.arrayContaining([
      'GraphRAGEngine uses a generic table prefix. Set tablePrefix to separate its tables.',
      'SqlTelephonyCallStore uses the default table prefix. Set a prefix to separate its tables.',
    ]));
    expect(consoleWarn.mock.calls.filter(([message]) => typeof message === 'string' && message.includes('separate its tables.'))).toHaveLength(2);
    expect(logger.warn.mock.calls.map(([message]) => message)).toEqual([
      'Provenance uses unprefixed tables. Set a prefix to separate its tables.',
    ]);
  } finally {
    await engine.shutdown();
    await scopedGraph.shutdown();
    for (const pack of list) await pack.descriptors[0]?.onDeactivate?.({ logger });
    consoleWarn.mockRestore();
  }
}

it('warns for generic storage namespaces on SQLite', async () => {
  const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  try {
    await warnOnDefaultTables(db);
  } finally {
    await db.close();
  }
});

it.skipIf(!url)('warns for generic storage namespaces on Postgres', async () => {
  const segment = `agentos_warnings_${randomUUID().replaceAll('-', '')}`;
  const db = createPostgresAdapter({ connectionString: url!, segment });
  const admin = createPostgresAdapter({ connectionString: url! });
  await db.open();
  try {
    await warnOnDefaultTables(db);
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
