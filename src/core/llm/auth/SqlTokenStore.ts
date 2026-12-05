import { readdir } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { createSqlKeyValueStore, namespaced } from '@framers/sql-storage-adapter/kv';
import { FileTokenStore, fileTokenName } from './FileTokenStore.js';
import { SealedTokenStore, type SealingKeys } from './SealedTokenStore.js';

/** Selects the sealed grant table and the account namespace within it. */
export interface SqlTokenStoreOptions {
  /** The stable tenant and account namespace of the grants. */
  namespace: string;
  /** The key used to seal values and any keys kept for opening earlier values. */
  keys: SealingKeys;
  /** The SQL key-value table. Defaults to agentos_oauth_tokens. */
  table?: string;
}

/** Opens a sealed OAuth token store on the host's SQLite or Postgres adapter. */
export async function createSqlTokenStore(adapter: StorageAdapter, options: SqlTokenStoreOptions): Promise<SealedTokenStore> {
  if (typeof options.namespace !== 'string' || options.namespace.trim() === '') {
    throw new Error('a nonempty store namespace is required');
  }
  const values = await createSqlKeyValueStore(adapter, { table: options.table ?? 'agentos_oauth_tokens' });
  const scoped = namespaced(values, `oauth/${encodeURIComponent(options.namespace)}/`);
  return new SealedTokenStore({
    async get(key) {
      return (await scoped.get<string>(key)) ?? null;
    },
    async set(key, value) {
      await scoped.set(key, value);
    },
    async delete(key) {
      await scoped.delete(key);
    },
  }, options.keys, options);
}

/**
 * Copies and verifies refreshable grants before the destination store is used by an OAuth flow.
 * Supply original provider IDs when their file names lose characters during sanitization.
 */
export async function importFileTokens(
  directory: string,
  store: SealedTokenStore,
  options: { providerIds?: readonly string[] } = {},
): Promise<{ imported: number; skipped: number }> {
  const providers = new Map<string, string>();
  for (const id of options.providerIds ?? []) {
    const name = fileTokenName(id);
    const existing = providers.get(name);
    if (existing !== undefined && existing !== id) {
      throw new Error('Provider IDs share a legacy grant filename.');
    }
    providers.set(name, id);
  }
  const files = await readdir(directory, { withFileTypes: true });
  const source = new FileTokenStore(directory);
  const result = { imported: 0, skipped: 0 };
  for (const file of files) {
    if (!file.isFile() || !/^[A-Za-z0-9_-]+\.json$/.test(file.name)) continue;
    const provider = options.providerIds === undefined ? file.name.slice(0, -5) : providers.get(file.name);
    if (provider === undefined) {
      result.skipped++;
      continue;
    }
    const token = await source.load(provider);
    if (!token?.refreshToken || await store.load(provider)) {
      result.skipped++;
      continue;
    }
    await store.save(provider, token);
    const copied = await store.load(provider);
    if (copied?.refreshToken !== token.refreshToken || !isDeepStrictEqual(copied.metadata, token.metadata)) {
      throw new Error('Could not verify a copied OAuth grant.');
    }
    result.imported++;
  }
  return result;
}
