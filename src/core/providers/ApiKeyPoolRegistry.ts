/**
 * @module core/providers/ApiKeyPoolRegistry
 *
 * Singleton registry for API key pools keyed by environment variable name and key string.
 * Providers that look up the same variable and key string get the same
 * instance, so key standing is consistent across the process.
 */

import { createLogger } from '../logging/index.js';
import { ApiKeyPool, type ApiKeyPoolConfig } from './ApiKeyPool.js';

const pools = new Map<string, Map<string, ApiKeyPool>>();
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
  let pool = byKey.get(keys);
  if (!pool) {
    pool = new ApiKeyPool(keys, typeof config === 'function' ? config() : config);
    byKey.set(keys, pool);
  } else if (config && typeof config !== 'function' && !ignoredConfigLogged.has(envVar)) {
    ignoredConfigLogged.add(envVar);
    createLogger('key-pool').warn('key_pool.registry_config_ignored', { envVar });
  }
  return pool;
}

/** Reset all pools. For testing only. */
export function resetAllPools(): void {
  for (const byKey of pools.values()) {
    for (const pool of byKey.values()) pool.stopRechecks();
  }
  pools.clear();
  ignoredConfigLogged.clear();
}
