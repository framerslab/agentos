/**
 * @fileoverview SQLite + PostgreSQL durability, migration, concurrency, CAS retry,
 * portability, and ANSI pruning tests for RelationshipStore & Brain v3->v4.
 *
 * SQLite suites run unconditionally on every CI run.
 * PostgreSQL suites run when `AGENTOS_TEST_POSTGRES_URL` is set (matching Brain.postgres.test.ts).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PostgresAdapter,
  resolveStorageAdapter,
  type StorageAdapter,
  type StorageParameters,
} from '@framers/sql-storage-adapter';
import { Brain } from '../../src/cognition/memory/retrieval/store/Brain.js';
import { LATEST_SCHEMA_VERSION } from '../../src/cognition/memory/retrieval/store/migrations/index.js';
import { PORTABLE_TABLES, RELATIONSHIP_TABLES } from '../../src/cognition/memory/retrieval/store/portable-tables.js';
import {
  BrainRelationshipStore,
  RelationshipConcurrencyError,
  RelationshipEngine,
  SqlRelationshipStore,
} from '../../src/cognition/relationship/index.js';

const POSTGRES_URL = process.env.AGENTOS_TEST_POSTGRES_URL;
const describeIfPostgres = POSTGRES_URL ? describe : describe.skip;

const openBrains: Array<{ brain: Brain; dbPath?: string }> = [];
const openAdapters: StorageAdapter[] = [];
const tempPaths: string[] = [];

function tempSqlitePath(tag = 'rel'): string {
  const p = path.join(os.tmpdir(), `agentos-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sqlite`);
  tempPaths.push(p);
  return p;
}

function uniqueBrainId(prefix = 'rel-pg'): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function cleanupPostgresBrain(brain: Brain): Promise<void> {
  for (const table of [...PORTABLE_TABLES, ...RELATIONSHIP_TABLES].reverse()) {
    try {
      await brain.run(`DELETE FROM ${table} WHERE brain_id = ?`, [brain.brainId]);
    } catch {
      // Ignore missing tables during cleanup
    }
  }
}

afterEach(async () => {
  while (openBrains.length > 0) {
    const entry = openBrains.pop()!;
    try {
      if (entry.brain.dialect === 'postgres') {
        await cleanupPostgresBrain(entry.brain);
      }
      await entry.brain.close();
    } catch {
      // Already closed
    }
  }
  while (openAdapters.length > 0) {
    const adapter = openAdapters.pop()!;
    try {
      await adapter.close();
    } catch {
      // Already closed
    }
  }
  while (tempPaths.length > 0) {
    const p = tempPaths.pop()!;
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        if (fs.existsSync(p + suffix)) fs.unlinkSync(p + suffix);
      } catch {
        // Best-effort cleanup
      }
    }
  }
});

describe('RelationshipStore SQLite durability, v3->v4 migration, and portability', () => {
  it('upgrades an existing v3 Brain via v3ToV4, preserves existing rows, and respects tablePrefix', async () => {
    const dbPath = tempSqlitePath('v3-upgrade');
    // Seed a database at v3 by opening, inserting a trace, dropping v4 tables, and setting schema_version='3'
    const seed = await Brain.openSqlite(dbPath, { brainId: 'b-upgrade', tablePrefix: 'app_' });
    await seed.run(
      `INSERT INTO ${seed.tables.memory_traces} (
         id, brain_id, type, scope, scope_id, content, strength, created_at
       ) VALUES (?, ?, 'episodic', 'user', 'u-legacy', 'preserved v3 row', 1.0, ?)`,
      ['trace-v3-1', 'b-upgrade', 1_700_000_000_000],
    );
    await seed.exec(`DROP TABLE IF EXISTS ${seed.tables.agentos_relationship_events}`);
    await seed.exec(`DROP TABLE IF EXISTS ${seed.tables.agentos_relationships}`);
    await seed.setMeta('schema_version', '3');
    await seed.close();

    // Reopen -> v3ToV4 migration should run and upgrade to v4
    const upgraded = await Brain.openSqlite(dbPath, { brainId: 'b-upgrade', tablePrefix: 'app_' });
    openBrains.push({ brain: upgraded, dbPath });

    expect(await upgraded.getMeta('schema_version')).toBe(String(LATEST_SCHEMA_VERSION));
    expect(LATEST_SCHEMA_VERSION).toBe(4);

    // Existing v3 trace preserved
    const preserved = await upgraded.get<{ content: string }>(
      `SELECT content FROM ${upgraded.tables.memory_traces} WHERE brain_id = ? AND id = ?`,
      ['b-upgrade', 'trace-v3-1'],
    );
    expect(preserved?.content).toBe('preserved v3 row');

    // Both prefixed tables + all 4 indexes created
    const tables = await upgraded.all<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'app_agentos_relationship%'`,
    );
    expect(tables.map((r) => r.name).sort()).toEqual([
      'app_agentos_relationship_events',
      'app_agentos_relationships',
    ]);
    const indexes = await upgraded.all<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name LIKE 'app_agentos_relationship%' AND name NOT LIKE 'sqlite_autoindex_%'`,
    );
    expect(indexes).toHaveLength(4);
  });

  it('enforces CHECK constraints, NULL affection persistence, and partial unique supersession index', async () => {
    const dbPath = tempSqlitePath('checks');
    const brain = await Brain.openSqlite(dbPath, { brainId: 'b-checks' });
    openBrains.push({ brain, dbPath });

    const now = 1_700_000_000_000;
    // Invalid counterparty_kind
    await expect(
      brain.run(
        `INSERT INTO ${brain.tables.agentos_relationships}
          (brain_id, agent_id, counterparty_kind, counterparty_id, created_at, updated_at)
         VALUES ('b-checks', 'a1', 'bot', 'u1', ?, ?)`,
        [now, now],
      ),
    ).rejects.toThrow();

    // Whitespace counterparty_id
    await expect(
      brain.run(
        `INSERT INTO ${brain.tables.agentos_relationships}
          (brain_id, agent_id, counterparty_kind, counterparty_id, created_at, updated_at)
         VALUES ('b-checks', 'a1', 'user', '   ', ?, ?)`,
        [now, now],
      ),
    ).rejects.toThrow();

    // Out-of-range trust (>100)
    await expect(
      brain.run(
        `INSERT INTO ${brain.tables.agentos_relationships}
          (brain_id, agent_id, counterparty_kind, counterparty_id, trust, created_at, updated_at)
         VALUES ('b-checks', 'a1', 'user', 'u1', 150, ?, ?)`,
        [now, now],
      ),
    ).rejects.toThrow();

    // Invalid source
    await expect(
      brain.run(
        `INSERT INTO ${brain.tables.agentos_relationship_events}
          (event_id, brain_id, agent_id, counterparty_kind, counterparty_id, source, reason_code, deltas_json, created_at)
         VALUES ('e1', 'b-checks', 'a1', 'user', 'u1', 'invalid_src', 'ok', '{}', ?)`,
        [now],
      ),
    ).rejects.toThrow();

    // Oversized reason_code (>64 chars)
    await expect(
      brain.run(
        `INSERT INTO ${brain.tables.agentos_relationship_events}
          (event_id, brain_id, agent_id, counterparty_kind, counterparty_id, source, reason_code, deltas_json, created_at)
         VALUES ('e2', 'b-checks', 'a1', 'user', 'u1', 'operator', ?, '{}', ?)`,
        ['x'.repeat(65), now],
      ),
    ).rejects.toThrow();

    // NULL affection persists and reads back as null via BrainRelationshipStore
    const store = new BrainRelationshipStore(brain);
    const profEngine = new RelationshipEngine({
      brainId: brain.brainId,
      agentId: 'a1',
      config: 'professional',
      store,
    });
    const snap = await profEngine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'prof_init',
      deltas: { trust: 5 },
      nowMs: now,
    });
    expect(snap.axes.affection).toBeNull();
    profEngine.clearCache();
    const reloaded = await profEngine.getRelationship('u1');
    expect(reloaded?.axes.affection).toBeNull();
    expect(reloaded?.axes.trust).toBe(55);

    // Partial unique index blocks duplicate supersedes_event_id at the SQL level
    await brain.run(
      `INSERT INTO ${brain.tables.agentos_relationship_events}
        (event_id, brain_id, agent_id, counterparty_kind, counterparty_id, source, reason_code, deltas_json, supersedes_event_id, created_at)
       VALUES ('sup-1', 'b-checks', 'a1', 'user', 'u1', 'operator', 'fix', '{}', 'orig-1', ?)`,
      [now + 1],
    );
    await expect(
      brain.run(
        `INSERT INTO ${brain.tables.agentos_relationship_events}
          (event_id, brain_id, agent_id, counterparty_kind, counterparty_id, source, reason_code, deltas_json, supersedes_event_id, created_at)
         VALUES ('sup-2', 'b-checks', 'a1', 'user', 'u1', 'operator', 'fix', '{}', 'orig-1', ?)`,
        [now + 2],
      ),
    ).rejects.toThrow();
  });

  it('round-trips snapshots and events across Brain.exportToSqlite and Brain.importFromSqlite (fork + merge newer-wins)', async () => {
    const srcPath = tempSqlitePath('export-src');
    const dumpPath = tempSqlitePath('export-dump');
    const dstPath = tempSqlitePath('export-dst');

    const src = await Brain.openSqlite(srcPath, { brainId: 'brain-src' });
    openBrains.push({ brain: src, dbPath: srcPath });

    const srcEngine = new RelationshipEngine({
      brainId: src.brainId,
      agentId: 'a1',
      config: 'friendly',
      store: new BrainRelationshipStore(src),
    });
    await srcEngine.recordRelationshipEvent('alice', {
      source: 'operator',
      reasonCode: 'welcome',
      deltas: { trust: 15, affection: 10 },
      nowMs: 1_700_000_000_000,
    });
    await srcEngine.recordRelationshipEvent('bob', {
      source: 'operator',
      reasonCode: 'intro',
      deltas: { trust: 5 },
      nowMs: 1_700_000_000_000,
    });

    await src.exportToSqlite(dumpPath);

    // Fork into a different brainId on target
    const dst = await Brain.openSqlite(dstPath, { brainId: 'brain-fork' });
    openBrains.push({ brain: dst, dbPath: dstPath });

    // Pre-populate bob on dst with a NEWER snapshot (updated_at > src's) to prove merge keeps newer
    const dstStore = new BrainRelationshipStore(dst);
    const dstEngine = new RelationshipEngine({
      brainId: dst.brainId,
      agentId: 'a1',
      config: 'friendly',
      store: dstStore,
    });
    await dstEngine.recordRelationshipEvent('bob', {
      source: 'operator',
      reasonCode: 'newer_local',
      deltas: { trust: 35 },
      nowMs: 1_700_005_000_000,
    });

    const imported = await dst.importFromSqlite(dumpPath, { strategy: 'merge' });
    expect(imported.tablesImported.agentos_relationships).toBe(1); // alice copied; bob kept newer
    expect(imported.tablesImported.agentos_relationship_events).toBe(1); // only alice's event; bob's losing fork event skipped

    dstEngine.clearCache();
    const aliceFork = await dstEngine.getRelationship('alice');
    expect(aliceFork?.brainId).toBe('brain-fork');
    expect(aliceFork?.axes.trust).toBe(65);
    expect(aliceFork?.axes.affection).toBe(60);

    const bobFork = await dstEngine.getRelationship('bob');
    expect(bobFork?.axes.trust).toBe(85); // preserved newer target snapshot (50 + 35)
    expect(await dstEngine.getRelationshipHistory('alice')).toHaveLength(1);
    const bobHistory = await dstEngine.getRelationshipHistory('bob');
    expect(bobHistory).toHaveLength(1);
    expect(bobHistory[0]?.reasonCode).toBe('newer_local');
  });

  it('retries CAS conflicts up to MAX_CAS_RETRIES and throws RelationshipConcurrencyError on exhaustion', async () => {
    const dbPath = tempSqlitePath('cas');
    const brain = await Brain.openSqlite(dbPath, { brainId: 'b-cas' });
    openBrains.push({ brain, dbPath });

    const baseStore = new BrainRelationshipStore(brain);
    const seedEngine = new RelationshipEngine({
      brainId: brain.brainId,
      agentId: 'a1',
      config: 'friendly',
      store: baseStore,
    });
    await seedEngine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'seed',
      deltas: { trust: 5 },
      nowMs: 1_700_000_000_000,
    });

    // Proxy adapter that simulates 2 transient CAS misses then succeeds (casRetries === 2)
    let forcedMisses = 2;
    const makeConflictAdapter = (adapter: StorageAdapter): StorageAdapter => {
      const wrapTrx = (trx: StorageAdapter): StorageAdapter =>
        new Proxy(trx, {
          get(target, prop) {
            if (prop === 'run') {
              return async (sql: string, params?: StorageParameters) => {
                if (sql.includes('UPDATE ') && sql.includes('AND version = ?') && forcedMisses > 0) {
                  forcedMisses -= 1;
                  return { changes: 0 };
                }
                return target.run(sql, params);
              };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      return new Proxy(adapter, {
        get(target, prop) {
          if (prop === 'transaction') {
            return <T>(fn: (trx: StorageAdapter) => Promise<T>) => target.transaction((trx) => fn(wrapTrx(trx)));
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };

    const flakyStore = new SqlRelationshipStore(makeConflictAdapter(brain.adapter), {
      brainId: brain.brainId,
      ensureSchema: false,
    });
    const flakyEngine = new RelationshipEngine({
      brainId: brain.brainId,
      agentId: 'a1',
      config: 'friendly',
      store: flakyStore,
    });
    const recovered = await flakyEngine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'retry_ok',
      deltas: { trust: 3 },
      nowMs: 1_700_000_001_000,
    });
    expect(recovered.axes.trust).toBe(58);
    expect(flakyEngine.getMetrics().casConflictRetries).toBe(2);

    // Exhaust all retries (> 3 misses) -> throws RelationshipConcurrencyError with listed code
    forcedMisses = 10;
    const conflictErr = await flakyEngine
      .recordRelationshipEvent('u1', {
        source: 'operator',
        reasonCode: 'retry_exhaust',
        deltas: { trust: 1 },
        nowMs: 1_700_000_002_000,
      })
      .catch((e: unknown) => e);
    expect(conflictErr).toBeInstanceOf(RelationshipConcurrencyError);
    expect((conflictErr as RelationshipConcurrencyError).code).toBe('RELATIONSHIP_CAS_CONFLICT');
  });

  it('serves SQLite reads from LRU cache with cacheHits > 0 and invalidates cleanly on invalidateUser / reset / erase', async () => {
    const dbPath = tempSqlitePath('cache');
    const brain = await Brain.openSqlite(dbPath, { brainId: 'b-cache' });
    openBrains.push({ brain, dbPath });

    const now = 1_700_000_000_000;
    const engine = new RelationshipEngine({
      brainId: brain.brainId,
      agentId: 'a1',
      config: { profile: 'friendly', nowMs: () => now },
      store: new BrainRelationshipStore(brain),
    });
    await engine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'init',
      deltas: { trust: 10 },
      nowMs: now,
    });
    await engine.getRelationship('u1');
    await engine.getRelationship('u1');
    expect(engine.getMetrics().cacheHits).toBeGreaterThanOrEqual(2);

    engine.invalidateUser('u1');
    const missesBefore = engine.getMetrics().cacheMisses;
    await engine.getRelationship('u1');
    expect(engine.getMetrics().cacheMisses).toBe(missesBefore + 1);

    await engine.resetRelationship('u1');
    expect(await engine.getRelationship('u1')).toBeNull();
  });

  it('prunes 230 events via amortized ANSI cleanup to maxEventsPerPair=200 while preserving soft supersedes_event_id', async () => {
    const dbPath = tempSqlitePath('prune');
    const brain = await Brain.openSqlite(dbPath, { brainId: 'b-prune' });
    openBrains.push({ brain, dbPath });

    const store = new BrainRelationshipStore(brain);
    const engine = new RelationshipEngine({
      brainId: brain.brainId,
      agentId: 'a1',
      config: { profile: 'friendly', maxEventsPerPair: 200 },
      store,
    });

    const baseTime = 1_700_000_000_000;
    await engine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'event_0',
      deltas: { trust: 1 },
      nowMs: baseTime,
    });
    const firstEventId = (await engine.getRelationshipHistory('u1', { limit: 10 }))[0]!.eventId;

    // Insert 224 more events so firstEventId is pushed beyond newest 200
    for (let i = 1; i <= 223; i += 1) {
      await engine.recordRelationshipEvent('u1', {
        source: 'operator',
        reasonCode: `evt_${i}`,
        deltas: { trust: i % 2 === 0 ? 0.1 : -0.1 },
        nowMs: baseTime + i * 1_000,
      });
    }
    // Insert a compensating event referencing an older event (within last 200 after next prune)
    const olderStillPresent = (await engine.getRelationshipHistory('u1', { limit: 250 })).at(-1)!.eventId;
    await engine.supersedeRelationshipEvent('u1', olderStillPresent, {
      source: 'operator',
      reasonCode: 'soft_ref_fix',
      deltas: { trust: 0.2 },
      nowMs: baseTime + 225_000,
    });
    // Push to exact 250th insert so amortized prune trims down to maxEventsPerPair=200
    for (let i = 226; i <= 250; i += 1) {
      await engine.recordRelationshipEvent('u1', {
        source: 'operator',
        reasonCode: `evt_${i}`,
        deltas: { trust: 0.05 },
        nowMs: baseTime + i * 1_000,
      });
    }

    const remaining = await engine.getRelationshipHistory('u1', { limit: 500 });
    expect(remaining.length).toBe(200);
    expect(remaining.some((e) => e.eventId === firstEventId)).toBe(false);
    // Compensating row survived even though its superseded target was pruned (non-FK soft ref)
    expect(remaining.some((e) => e.supersedesEventId === olderStillPresent)).toBe(true);

    // pruneExpiredEvents deletes only rows strictly older than cutoffMs
    const cutoff = baseTime + 240_000;
    const pruned = await engine.pruneExpiredEvents(cutoff, 'u1');
    expect(pruned).toBeGreaterThan(0);
    const afterCutoff = await engine.getRelationshipHistory('u1', { limit: 500 });
    expect(afterCutoff.every((e) => e.createdAtMs >= cutoff)).toBe(true);

    // Invalid reasonCode with PII / spaces fails before SQL execution
    await expect(
      engine.recordRelationshipEvent('u1', {
        source: 'operator',
        reasonCode: 'user alice@example.com said hi',
        deltas: { trust: 1 },
      }),
    ).rejects.toThrow(TypeError);
  });

  it('runs standalone SqlRelationshipStore over raw SQLite StorageAdapter without Brain', async () => {
    const adapter = await resolveStorageAdapter({
      filePath: ':memory:',
      priority: ['better-sqlite3', 'sqljs'],
      quiet: true,
    });
    openAdapters.push(adapter);

    const store = new SqlRelationshipStore(adapter, { brainId: 'standalone-1', tablePrefix: 'custom_' });
    const engine = new RelationshipEngine({
      brainId: 'standalone-1',
      agentId: 'a-standalone',
      config: 'friendly',
      store,
    });
    const snap = await engine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'direct_sql',
      deltas: { trust: 15 },
      nowMs: 1_700_000_000_000,
    });
    expect(snap.axes.trust).toBe(65);
    expect(engine.getMetrics().persistence).toBe('sql');

    engine.clearCache();
    const loaded = await engine.getRelationship('u1');
    expect(loaded?.axes.trust).toBe(65);
  });

  it('persists hysteresis bands across SQLite reload and keeps multi-agent retention & divergent supersession merges isolated', async () => {
    const dbPath = tempSqlitePath('hysteresis-agents');
    const brain = await Brain.openSqlite(dbPath, { brainId: 'b-hyst' });
    openBrains.push({ brain, dbPath });

    const t0 = 1_700_000_000_000;
    const store = new BrainRelationshipStore(brain);
    const shortAgent = new RelationshipEngine({
      brainId: brain.brainId,
      agentId: 'agent-short',
      config: { profile: 'friendly', retentionDays: 1, nowMs: () => t0 },
      store,
    });
    const longAgent = new RelationshipEngine({
      brainId: brain.brainId,
      agentId: 'agent-long',
      config: { profile: 'friendly', retentionDays: 30, nowMs: () => t0 },
      store,
    });

    // Move trust 50 -> 66 (enters 'high') -> 64 (hysteresis retains 'high' above 63)
    await shortAgent.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'raise_high',
      deltas: { trust: 16 },
      nowMs: t0,
    });
    const afterDrop = await shortAgent.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'slight_dip',
      deltas: { trust: -2 },
      nowMs: t0 + 1_000,
    });
    expect(afterDrop.axes.trust).toBe(64);
    expect(afterDrop.bands.trust).toBe('high');

    // Fresh engine reading cold from SQLite must retain 'high' band via bands_json
    const reloaded = new RelationshipEngine({
      brainId: brain.brainId,
      agentId: 'agent-short',
      config: { profile: 'friendly', cacheTtlMs: 0, nowMs: () => t0 + 2_000 },
      store: new BrainRelationshipStore(brain),
    });
    const coldSnap = await reloaded.getRelationship('u1');
    expect(coldSnap?.axes.trust).toBe(64);
    expect(coldSnap?.bands.trust).toBe('high');

    // Multi-agent retention isolation: agent-long has 2-day-old events; agent-short prunes with 1-day cutoff + amortized 25th write
    await longAgent.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'long_old',
      deltas: { trust: 8 },
      nowMs: t0 - 2 * 86_400_000,
    });
    for (let i = 0; i < 25; i += 1) {
      await shortAgent.recordRelationshipEvent('u1', {
        source: 'operator',
        reasonCode: `short_tick_${i}`,
        deltas: { trust: 0.1 },
        nowMs: t0 + 10_000 + i * 1_000,
      });
    }
    await shortAgent.pruneExpiredEvents(t0 - 86_400_000);
    const longHistory = await longAgent.getRelationshipHistory('u1');
    expect(longHistory).toHaveLength(1);
    expect(longHistory[0]?.reasonCode).toBe('long_old');

    // Divergent fork merge where BOTH forks supersede the SAME original event differently
    const forkBasePath = tempSqlitePath('fork-base');
    const forkAPath = tempSqlitePath('fork-a');
    const forkBPath = tempSqlitePath('fork-b');
    const dumpBase = tempSqlitePath('dump-base');
    const dumpForkB = tempSqlitePath('dump-fork-b');

    const baseBrain = await Brain.openSqlite(forkBasePath, { brainId: 'b-fork-shared' });
    openBrains.push({ brain: baseBrain, dbPath: forkBasePath });
    const baseEngine = new RelationshipEngine({
      brainId: baseBrain.brainId,
      agentId: 'a-merge',
      config: 'friendly',
      store: new BrainRelationshipStore(baseBrain),
    });
    await baseEngine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'orig_evt',
      deltas: { trust: 20 },
      nowMs: t0,
    });
    const origEventId = (await baseEngine.getRelationshipHistory('u1'))[0]!.eventId;
    await baseBrain.exportToSqlite(dumpBase);

    const forkA = await Brain.openSqlite(forkAPath, { brainId: 'b-fork-a' });
    const forkB = await Brain.openSqlite(forkBPath, { brainId: 'b-fork-b' });
    openBrains.push({ brain: forkA, dbPath: forkAPath }, { brain: forkB, dbPath: forkBPath });
    await forkA.importFromSqlite(dumpBase, { strategy: 'replace' });
    await forkB.importFromSqlite(dumpBase, { strategy: 'replace' });

    const engA = new RelationshipEngine({
      brainId: forkA.brainId,
      agentId: 'a-merge',
      config: 'friendly',
      store: new BrainRelationshipStore(forkA),
    });
    const engB = new RelationshipEngine({
      brainId: forkB.brainId,
      agentId: 'a-merge',
      config: 'friendly',
      store: new BrainRelationshipStore(forkB),
    });
    // Fork A supersedes earlier (+5); Fork B supersedes later (+12) -> Fork B must win coherently
    await engA.supersedeRelationshipEvent('u1', origEventId, {
      source: 'operator',
      reasonCode: 'fix_fork_a',
      deltas: { trust: 5 },
      nowMs: t0 + 10_000,
    });
    await engB.supersedeRelationshipEvent('u1', origEventId, {
      source: 'operator',
      reasonCode: 'fix_fork_b',
      deltas: { trust: 12 },
      nowMs: t0 + 20_000,
    });
    await forkB.exportToSqlite(dumpForkB);

    await forkA.importFromSqlite(dumpForkB, { strategy: 'merge' });
    engA.clearCache();
    const mergedSnap = await engA.getRelationship('u1');
    expect(mergedSnap?.axes.trust).toBe(62); // 50 + 12
    const mergedHistory = await engA.getRelationshipHistory('u1');
    expect(mergedHistory).toHaveLength(2);
    expect(mergedHistory.some((e) => e.reasonCode === 'fix_fork_b')).toBe(true);
    expect(mergedHistory.some((e) => e.reasonCode === 'fix_fork_a')).toBe(false);
    const mergedSum = await engA.store.sumDeltasSince(forkA.brainId, 'a-merge', 'user', 'u1', 0);
    expect(mergedSum.trustDelta).toBeCloseTo(12, 5);
  });

  it('rebases consolidation cursors for import-replaced pairs while preserving unchanged pairs and handles backdated SQL watermarks', async () => {
    const destPath = tempSqlitePath('cursor-dest');
    const srcPath = tempSqlitePath('cursor-src');
    const dumpSrc = tempSqlitePath('cursor-src-dump');
    const destBrain = await Brain.openSqlite(destPath, { brainId: 'b-cursor-dest' });
    const srcBrain = await Brain.openSqlite(srcPath, { brainId: 'b-cursor-src' });
    openBrains.push(
      { brain: destBrain, dbPath: destPath },
      { brain: srcBrain, dbPath: srcPath },
    );

    const destEngine = new RelationshipEngine({
      brainId: destBrain.brainId,
      agentId: 'a-cur',
      config: 'friendly',
      store: new BrainRelationshipStore(destBrain),
    });
    const srcEngine = new RelationshipEngine({
      brainId: srcBrain.brainId,
      agentId: 'a-cur',
      config: 'friendly',
      store: new BrainRelationshipStore(srcBrain),
    });

    const t0 = 1_700_000_000_000;
    // Destination: u1 reaches version 10 (older timestamp); u2 reaches version 5 (newer timestamp)
    for (let i = 0; i < 10; i += 1) {
      await destEngine.recordRelationshipEvent('u1', {
        source: 'operator',
        reasonCode: `dest_u1_${i}`,
        deltas: { trust: 1 },
        nowMs: t0 + i * 1_000,
      });
    }
    for (let i = 0; i < 5; i += 1) {
      await destEngine.recordRelationshipEvent('u2', {
        source: 'operator',
        reasonCode: `dest_u2_${i}`,
        deltas: { trust: 2 },
        nowMs: t0 + 100_000 + i * 1_000,
      });
    }
    // Consolidate both pairs on destination so u1 cursor is at version 10 and u2 cursor is at version 5
    expect((await destEngine.consumeConsolidationDriftWindow('u1'))?.trustDelta).toBe(10);
    expect((await destEngine.consumeConsolidationDriftWindow('u2'))?.trustDelta).toBe(10);

    // Source: u1 has newer updated_at at version 2 (source wins); u2 has older updated_at at version 2 (dest wins)
    await srcEngine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'src_u1_1',
      deltas: { trust: 3 },
      nowMs: t0 + 50_000,
    });
    await srcEngine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'src_u1_2',
      deltas: { trust: 4 },
      nowMs: t0 + 60_000,
    });
    await srcEngine.recordRelationshipEvent('u2', {
      source: 'operator',
      reasonCode: 'src_u2_old',
      deltas: { trust: 1 },
      nowMs: t0 + 1_000,
    });
    await srcBrain.exportToSqlite(dumpSrc);

    // Merge import replaces u1 (version 2) and leaves u2 untouched (version 5)
    await destBrain.importFromSqlite(dumpSrc, { strategy: 'merge' });
    destEngine.clearCache();

    // Write local version 3 on u1 after merge -> must NOT be excluded by the old version-10 cursor
    await destEngine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'local_u1_v3',
      deltas: { trust: 6 },
      nowMs: t0 + 70_000,
    });
    const u1AfterMerge = await destEngine.consumeConsolidationDriftWindow('u1');
    expect(u1AfterMerge?.trustDelta).toBe(13); // 3 + 4 + 6 from the new lineage
    // u2 was NOT changed by the merge -> existing cursor stays valid and returns 0
    const u2AfterMerge = await destEngine.consumeConsolidationDriftWindow('u2');
    expect(u2AfterMerge?.trustDelta).toBe(0);

    // SQLite backdated watermark: v1 at ts=200, v2 at ts=100 -> timestamp query returns v2 eventId
    await destEngine.recordRelationshipEvent('u-bd-sql', {
      source: 'operator',
      reasonCode: 'sql_v1',
      deltas: { trust: 8 },
      nowMs: 200,
    });
    await destEngine.recordRelationshipEvent('u-bd-sql', {
      source: 'operator',
      reasonCode: 'sql_v2_backdated',
      deltas: { trust: 4 },
      nowMs: 100,
    });
    const first = await destEngine.store.sumDeltasSince(destBrain.brainId, 'a-cur', 'user', 'u-bd-sql', 0);
    expect(first.trustDelta).toBe(12);
    expect(first.lastCreatedAtMs).toBe(200);
    expect(first.lastEventId).toMatch(/^000000000002-/);
    const second = await destEngine.store.sumDeltasSince(
      destBrain.brainId,
      'a-cur',
      'user',
      'u-bd-sql',
      first.lastCreatedAtMs,
      first.lastEventId!,
    );
    expect(second.trustDelta).toBe(0);
  });

  it('rebases peer-handle consolidation cursors on cross-handle merge import and same-version reset/recreate via persisted lineage', async () => {
    const sharedPath = tempSqlitePath('lineage-shared');
    const srcPath = tempSqlitePath('lineage-src');
    const dumpSrc = tempSqlitePath('lineage-dump');

    const brainA = await Brain.openSqlite(sharedPath, { brainId: 'b-shared-lineage' });
    const brainB = await Brain.openSqlite(sharedPath, {
      brainId: 'b-shared-lineage',
      coordinationToken: {},
    });
    const srcBrain = await Brain.openSqlite(srcPath, { brainId: 'b-src-lineage' });
    openBrains.push(
      { brain: brainA, dbPath: sharedPath },
      { brain: brainB, dbPath: sharedPath },
      { brain: srcBrain, dbPath: srcPath },
    );

    const engineA = new RelationshipEngine({
      brainId: brainA.brainId,
      agentId: 'a-peer',
      config: { profile: 'friendly', cacheTtlMs: 0 },
      store: new BrainRelationshipStore(brainA),
    });
    const engineB = new RelationshipEngine({
      brainId: brainB.brainId,
      agentId: 'a-peer',
      config: { profile: 'friendly', cacheTtlMs: 0 },
      store: new BrainRelationshipStore(brainB),
    });
    const srcEngine = new RelationshipEngine({
      brainId: srcBrain.brainId,
      agentId: 'a-peer',
      config: 'friendly',
      store: new BrainRelationshipStore(srcBrain),
    });

    const t0 = 1_700_000_000_000;
    // Seed u1 (v2, older) and u2 (v2, newer) on brainA and consume both windows
    await engineA.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'a_u1_1',
      deltas: { trust: 3 },
      nowMs: t0,
    });
    await engineA.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'a_u1_2',
      deltas: { trust: 4 },
      nowMs: t0 + 1_000,
    });
    await engineA.recordRelationshipEvent('u2', {
      source: 'operator',
      reasonCode: 'a_u2_1',
      deltas: { trust: 5 },
      nowMs: t0 + 50_000,
    });
    await engineA.recordRelationshipEvent('u2', {
      source: 'operator',
      reasonCode: 'a_u2_2',
      deltas: { trust: 5 },
      nowMs: t0 + 51_000,
    });
    expect((await engineA.consumeConsolidationDriftWindow('u1'))?.trustDelta).toBe(7);
    expect((await engineA.consumeConsolidationDriftWindow('u2'))?.trustDelta).toBe(10);

    // Source has u1 at SAME version 2 with newer updated_at (wins) and u2 older (loses)
    await srcEngine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'src_u1_1',
      deltas: { trust: 10 },
      nowMs: t0 + 20_000,
    });
    await srcEngine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'src_u1_2',
      deltas: { trust: 2 },
      nowMs: t0 + 21_000,
    });
    await srcEngine.recordRelationshipEvent('u2', {
      source: 'operator',
      reasonCode: 'src_u2_old',
      deltas: { trust: 1 },
      nowMs: t0 + 1_000,
    });
    await srcBrain.exportToSqlite(dumpSrc);

    // Import runs on separate handle brainB (distinct coordinationToken) -> winning u1 gets fresh _lineage, losing u2 stays untouched
    await brainB.importFromSqlite(dumpSrc, { strategy: 'merge' });
    expect((await engineA.consumeConsolidationDriftWindow('u1'))?.trustDelta).toBe(12);
    expect((await engineA.consumeConsolidationDriftWindow('u2'))?.trustDelta).toBe(0);

    // Reset + recreate u1 back to the exact same version 2 on brainB -> persisted _lineage forces rebase on engineA
    await engineB.resetRelationship('u1');
    await engineB.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'recreated_1',
      deltas: { trust: 6 },
      nowMs: t0 + 80_000,
    });
    await engineB.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'recreated_2',
      deltas: { trust: 7 },
      nowMs: t0 + 81_000,
    });
    expect((await engineA.consumeConsolidationDriftWindow('u1'))?.trustDelta).toBe(13);

    // Retention pruning preserves _lineage and does not replay events
    await engineA.pruneExpiredEvents(t0 + 90_000, 'u1');
    await engineA.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'post_prune_v3',
      deltas: { trust: 2 },
      nowMs: t0 + 95_000,
    });
    expect((await engineA.consumeConsolidationDriftWindow('u1'))?.trustDelta).toBe(2);
  });
});

describeIfPostgres('RelationshipStore PostgreSQL durability, concurrency, cache coherence & portability', () => {
  it('supports concurrent unmarked Postgres writes, zero-TTL cross-instance coherence, Brain fork, and 230-event ANSI pruning', async () => {
    const brainAId = uniqueBrainId('rel-a');
    const brainBId = uniqueBrainId('rel-b');

    const brainA = await Brain.openPostgres(POSTGRES_URL!, { brainId: brainAId });
    const brainB = await Brain.openPostgres(POSTGRES_URL!, { brainId: brainBId });
    openBrains.push({ brain: brainA }, { brain: brainB });

    expect(await brainA.getMeta('schema_version')).toBe(String(LATEST_SCHEMA_VERSION));

    // Two engines on the same Postgres brainId with default cacheTtlMs=0 observe writes immediately
    const engine1 = new RelationshipEngine({
      brainId: brainAId,
      agentId: 'pg-agent',
      config: 'friendly',
      store: new BrainRelationshipStore(brainA),
    });
    const engine2 = new RelationshipEngine({
      brainId: brainAId,
      agentId: 'pg-agent',
      config: 'friendly',
      store: new BrainRelationshipStore(brainA),
    });

    await engine1.recordRelationshipEvent('alice', {
      source: 'operator',
      reasonCode: 'pod1_write',
      deltas: { trust: 12 },
      nowMs: 1_700_000_000_000,
    });
    const seenByPod2 = await engine2.getRelationship('alice');
    expect(seenByPod2?.axes.trust).toBe(62);
    expect(engine2.getMetrics().cacheHits).toBe(0);

    // Parallel writes on unmarked standalone PostgresAdapter exercise serializeTransactionsOn + CAS
    const rawPg = new PostgresAdapter(POSTGRES_URL!);
    await rawPg.open();
    openAdapters.push(rawPg);

    const standaloneStore = new SqlRelationshipStore(rawPg, { brainId: brainAId });
    const standaloneEngine = new RelationshipEngine({
      brainId: brainAId,
      agentId: 'pg-concurrent',
      config: 'friendly',
      store: standaloneStore,
    });

    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        standaloneEngine.recordRelationshipEvent('bob', {
          source: 'operator',
          reasonCode: `par_${i}`,
          deltas: { trust: 2 },
          nowMs: 1_700_000_000_000 + i * 1_000,
        }),
      ),
    );
    const bobSnap = await standaloneEngine.getRelationship('bob');
    expect(bobSnap?.axes.trust).toBe(66); // 50 + 8 * 2 = 66 with zero lost updates
    expect(bobSnap?.version).toBe(8);

    // Export brainA -> import into brainB (fork) on the same Postgres DB: zero PK collision on (brain_id, event_id)
    const dumpPath = tempSqlitePath('pg-fork');
    await brainA.exportToSqlite(dumpPath);
    const forkResult = await brainB.importFromSqlite(dumpPath, { strategy: 'replace' });
    expect(forkResult.tablesImported.agentos_relationships).toBeGreaterThanOrEqual(2);
    expect(forkResult.tablesImported.agentos_relationship_events).toBeGreaterThanOrEqual(9);

    const engineB = new RelationshipEngine({
      brainId: brainBId,
      agentId: 'pg-agent',
      config: 'friendly',
      store: new BrainRelationshipStore(brainB),
    });
    const forkedAlice = await engineB.getRelationship('alice');
    expect(forkedAlice?.brainId).toBe(brainBId);
    expect(forkedAlice?.axes.trust).toBe(62);

    // Amortized ANSI pruning down to maxEventsPerPair=200 on Postgres (225 = exact multiple of 25)
    const pruneEngine = new RelationshipEngine({
      brainId: brainAId,
      agentId: 'pg-prune',
      config: { profile: 'friendly', maxEventsPerPair: 200 },
      store: new BrainRelationshipStore(brainA),
    });
    const t0 = 1_700_100_000_000;
    for (let i = 0; i < 225; i += 1) {
      await pruneEngine.recordRelationshipEvent('carol', {
        source: 'operator',
        reasonCode: `pg_evt_${i}`,
        deltas: { trust: 0.05 },
        nowMs: t0 + i * 1_000,
      });
    }
    const kept = await pruneEngine.getRelationshipHistory('carol', { limit: 300 });
    expect(kept.length).toBe(200);
  });
});
