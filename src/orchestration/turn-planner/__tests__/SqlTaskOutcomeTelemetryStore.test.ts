import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveStorageAdapter,
  type StorageResolutionOptions,
} from '@framers/sql-storage-adapter';
import { describe, expect, it } from 'vitest';
import { SqlTaskOutcomeTelemetryStore } from '../SqlTaskOutcomeTelemetryStore.js';

const postgresUrl = process.env.AGENTOS_TEST_POSTGRES_URL;
const legacyEntries = [{ status: 'success', score: 1, timestamp: 123 }] as const;

async function expectWindowRoundTrip(options: StorageResolutionOptions, legacySchema: boolean): Promise<void> {
  const tableName = `agentos_telemetry_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const db = await resolveStorageAdapter(options);
  const store = new SqlTaskOutcomeTelemetryStore({ ...options, tableName });
  try {
    expect(db.kind).toBe(options.priority?.[0]);
    if (legacySchema) {
      await db.exec(`CREATE TABLE ${tableName} (
        scope_key TEXT PRIMARY KEY,
        entries_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`);
      await db.run(
        `INSERT INTO ${tableName} (scope_key, entries_json, updated_at) VALUES (?, ?, ?)`,
        ['existing', JSON.stringify(legacyEntries), 123],
      );
    }

    const timestamp = Date.now();
    const first = { status: 'partial', score: 0.5, timestamp } as const;
    const latest = { status: 'success', score: 1, timestamp: timestamp + 1 } as const;
    await store.saveWindow('current', [first]);
    await store.saveWindow('current', [latest]);

    const concurrent = new SqlTaskOutcomeTelemetryStore({ ...options, tableName });
    try {
      await concurrent.initialize();
      await Promise.all([
        store.saveWindow('contended', [first]),
        concurrent.saveWindow('contended', [latest]),
      ]);
    } finally {
      await concurrent.close();
    }
    await store.close();

    const { contended, ...windows } = await store.loadWindows();
    expect([[first], [latest]]).toContainEqual(contended);
    expect(windows).toEqual({
      ...(legacySchema ? { existing: legacyEntries } : {}),
      current: [latest],
    });
  } finally {
    try {
      await store.close();
    } finally {
      try {
        await db.exec(`DROP TABLE IF EXISTS ${tableName}`);
      } finally {
        await db.close();
      }
    }
  }
}

describe('SqlTaskOutcomeTelemetryStore', () => {
  it('overwrites a window in an existing SQLite database and preserves other windows', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agentos-telemetry-'));
    try {
      await expectWindowRoundTrip({
        filePath: join(directory, 'telemetry.sqlite'),
        priority: ['better-sqlite3'],
        quiet: true,
      }, true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(!postgresUrl)('overwrites a window in a fresh Postgres table at a millisecond timestamp', async () => {
    await expectWindowRoundTrip({
      priority: ['postgres'],
      postgres: { connectionString: postgresUrl! },
      quiet: true,
    }, false);
  });

  it.skipIf(!postgresUrl)('writes millisecond timestamps in an existing Postgres table and preserves its rows', async () => {
    await expectWindowRoundTrip({
      priority: ['postgres'],
      postgres: { connectionString: postgresUrl! },
      quiet: true,
    }, true);
  });
});
