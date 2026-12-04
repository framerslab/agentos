import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { createSqlKeyValueStore } from '@framers/sql-storage-adapter/kv';
import { expect, it } from 'vitest';
import { FileTokenStore } from '../FileTokenStore.js';
import { createSqlTokenStore, importFileTokens } from '../SqlTokenStore.js';

const url = process.env.AGENTOS_TEST_POSTGRES_URL;

async function exercise(adapter: StorageAdapter) {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-token-store-'));
  const file = new FileTokenStore(dir);
  const config = { namespace: 'account-one', keys: { current: { id: 'fixture', key: randomBytes(32) } } };
  const token = { accessToken: 'access-fixture', refreshToken: 'refresh-fixture', expiresAt: 12, metadata: { scope: 'fixture' } };
  try {
    await file.save('provider', token);
    const store = await createSqlTokenStore(adapter, config);
    expect(await store.load('provider')).toBeNull();
    expect(await importFileTokens(dir, store)).toEqual({ imported: 1, skipped: 0 });
    expect(await importFileTokens(dir, store)).toEqual({ imported: 0, skipped: 1 });

    const reopened = await createSqlTokenStore(adapter, config);
    expect(await reopened.load('provider')).toEqual({
      accessToken: '', expiresAt: 0, refreshToken: token.refreshToken, metadata: token.metadata,
    });
    expect(await file.load('provider')).toEqual(token);
    const other = await createSqlTokenStore(adapter, { ...config, namespace: 'account-two' });
    expect(await other.load('provider')).toBeNull();

    const raw = await createSqlKeyValueStore(adapter, { table: 'agentos_oauth_tokens' });
    const [key] = await raw.keys('oauth/');
    expect(await raw.get<string>(key)).toMatch(/^v1\.fixture\./);
    expect(await raw.get<string>(key)).not.toContain(token.refreshToken);

    await file.save('custom.provider', token);
    await expect(importFileTokens(dir, store, { providerIds: ['custom.provider', 'custom_provider'] }))
      .rejects.toThrow('Provider IDs share a legacy grant filename.');
    expect(await store.load('custom.provider')).toBeNull();
    expect(await store.load('custom_provider')).toBeNull();

    expect(await importFileTokens(dir, store, { providerIds: ['custom.provider'] })).toEqual({ imported: 1, skipped: 1 });
    expect(await store.load('custom.provider')).toMatchObject({ refreshToken: token.refreshToken, metadata: token.metadata });
    expect(await store.load('custom_provider')).toBeNull();
    expect(await file.load('custom.provider')).toEqual(token);
    await reopened.clear('custom.provider');
    expect(await store.load('custom.provider')).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it('imports and reopens sealed grants on SQLite', async () => {
  const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  try {
    await exercise(db);
  } finally {
    await db.close();
  }
});

it.skipIf(!url)('imports and reopens sealed grants on Postgres', async () => {
  const segment = `agentos_oauth_${randomUUID().replaceAll('-', '')}`;
  const db = createPostgresAdapter({ connectionString: url!, segment });
  const admin = createPostgresAdapter({ connectionString: url! });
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
