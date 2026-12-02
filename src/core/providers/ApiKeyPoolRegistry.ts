/**
 * @module core/providers/ApiKeyPoolRegistry
 *
 * Singleton registry for API key pools keyed by environment variable name and key string.
 * Live providers that look up the same variable and key string share the
 * same instance and key standing.
 */

import { createLogger } from '../logging/index.js';
import { ApiKeyPool, type ApiKeyPoolConfig } from './ApiKeyPool.js';

const pools = new Map<string, Map<string, WeakRef<ApiKeyPool>>>();
const retiredPools = new FinalizationRegistry<{
  envVar: string;
  keys: string;
  reference: WeakRef<ApiKeyPool>;
}>(({ envVar, keys, reference }) => {
  const byKey = pools.get(envVar);
  // A later lookup may already have replaced this entry with a live pool.
  if (byKey?.get(keys) !== reference) return;
  byKey.delete(keys);
  if (byKey.size === 0) pools.delete(envVar);
});

/** The variables whose dropped later config has been logged, so each writes its warning once. */
const ignoredConfigLogged = new Set<string>();

/**
 * Get or create the shared ApiKeyPool for the variable and its key string.
 * An explicit key string supports hosts that supply their own environment.
 * The first call's config builds the pool. A later config object is ignored
 * and logged once per variable as `key_pool.registry_config_ignored`. Use a
 * config callback to supply defaults only when the pool is created.
 */
export function getKeyPool(
  envVar: string,
  config?: ApiKeyPoolConfig | (() => ApiKeyPoolConfig),
  keys: string = globalThis.process?.env[envVar] ?? '',
): ApiKeyPool {
  let byKey = pools.get(envVar);
  if (!byKey) {
    byKey = new Map();
    pools.set(envVar, byKey);
  }
  const previous = byKey.get(keys);
  let pool = previous?.deref();
  if (!pool) {
    if (previous) retiredPools.unregister(previous);
    pool = new ApiKeyPool(keys, typeof config === 'function' ? config() : config);
    const reference = new WeakRef(pool);
    byKey.set(keys, reference);
    retiredPools.register(pool, { envVar, keys, reference }, reference);
  } else if (config && typeof config !== 'function' && !ignoredConfigLogged.has(envVar)) {
    ignoredConfigLogged.add(envVar);
    createLogger('key-pool').warn('key_pool.registry_config_ignored', { envVar });
  }
  return pool;
}

/** Reset all pools. For testing only. */
export function resetAllPools(): void {
  for (const byKey of pools.values()) {
    for (const reference of byKey.values()) {
      reference.deref()?.stopRechecks();
      retiredPools.unregister(reference);
    }
  }
  pools.clear();
  ignoredConfigLogged.clear();
}
