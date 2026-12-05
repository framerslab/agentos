import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { createSqlKeyValueStore } from '@framers/sql-storage-adapter/kv';
import { expect, it, vi } from 'vitest';
import { BrowserOAuthFlow, type BrowserOAuthConfig } from '../BrowserOAuthFlow.js';
import { FileTokenStore } from '../FileTokenStore.js';
import { OpenAIOAuthFlow } from '../OpenAIOAuthFlow.js';
import { createSqlTokenStore, importFileTokens } from '../SqlTokenStore.js';
import type { OAuthTokenSet } from '../types.js';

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

it('lets the OpenAI and browser flows reuse a live access token over a sealed SQL grant until the grant changes', async () => {
  const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  let issued = 0;
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ access_token: `access-${++issued}`, expires_in: 3600 }));
  try {
    const store = await createSqlTokenStore(db, { namespace: 'flows', keys: { current: { id: 'fixture', key: randomBytes(32) } } });
    await store.save('openai', { accessToken: '', expiresAt: 0, refreshToken: 'refresh-openai' });
    const openai = new OpenAIOAuthFlow({ tokenStore: store });
    expect(await openai.getAccessToken()).toBe('access-1');
    expect(await openai.getAccessToken()).toBe('access-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // another grant written to the store drops the token the flow holds
    await store.save('openai', { accessToken: '', expiresAt: 0, refreshToken: 'refresh-replaced' });
    expect(await openai.getAccessToken()).toBe('access-2');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    let refreshes = 0;
    class FixtureFlow extends BrowserOAuthFlow {
      readonly providerId = 'fixture';
      protected getConfig(): BrowserOAuthConfig {
        return { displayName: 'Fixture', authorizationEndpoint: 'https://auth.example.test/authorize', tokenEndpoint: 'https://auth.example.test/token', scopes: [], clientId: 'fixture-client' };
      }
      protected async exchangeCode(): Promise<OAuthTokenSet> {
        throw new Error('not used by this fixture');
      }
      protected async refreshTokens(): Promise<OAuthTokenSet> {
        refreshes++;
        return { accessToken: `browser-${refreshes}`, expiresAt: Date.now() + 3_600_000 };
      }
    }
    await store.save('fixture', { accessToken: '', expiresAt: 0, refreshToken: 'refresh-browser', metadata: { scope: 'fixture' } });
    const browser = new FixtureFlow({ tokenStore: store });
    expect(await browser.getAccessToken()).toBe('browser-1');
    expect(await browser.getAccessToken()).toBe('browser-1');
    expect(refreshes).toBe(1);
    expect(await store.load('fixture')).toEqual({ accessToken: '', expiresAt: 0, refreshToken: 'refresh-browser', metadata: { scope: 'fixture' } });
    await store.clear('fixture');
    await expect(browser.getAccessToken()).rejects.toThrow('No fixture OAuth tokens found');
  } finally {
    fetchMock.mockRestore();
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
