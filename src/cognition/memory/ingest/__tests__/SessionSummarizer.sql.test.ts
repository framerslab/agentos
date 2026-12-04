import { randomUUID } from 'node:crypto';
import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { createSqlKeyValueStore } from '@framers/sql-storage-adapter/kv';
import { expect, it, vi } from 'vitest';
import { resetLoggerFactory, setLoggerFactory } from '../../../../core/logging/loggerFactory.js';
import { SessionSummarizer } from '../SessionSummarizer.js';

const url = process.env.AGENTOS_TEST_POSTGRES_URL;

async function roundTrip(adapter: StorageAdapter) {
  const table = 'agentos_session_summaries';
  const invoker = vi.fn(async () => ({ text: 'Session summary', tokensIn: 9, tokensOut: 2, model: 'fixture' }));
  const settings = { modelId: 'fixture', invoker };
  const first = new SessionSummarizer({ ...settings, cache: await createSqlKeyValueStore(adapter, { table }) });
  expect(await first.summarize('original', 'session content')).toBe('Session summary');
  expect(first.stats).toMatchObject({ hits: 0, misses: 1, writes: 1 });

  const second = new SessionSummarizer({ ...settings, cache: await createSqlKeyValueStore(adapter, { table }) });
  expect(await second.summarize('reopened', 'session content')).toBe('Session summary');
  expect(second.stats).toMatchObject({ hits: 1, misses: 0, writes: 0 });
  expect(invoker).toHaveBeenCalledTimes(1);

  const cache = await createSqlKeyValueStore(adapter, { table });
  const failure = Object.assign(new Error('fixture input must stay out of logs'), { code: 'ETIMEDOUT' });
  vi.spyOn(cache, 'get').mockRejectedValueOnce(failure);
  vi.spyOn(cache, 'set').mockRejectedValueOnce(failure);
  const warn = vi.fn();
  setLoggerFactory(() => ({ info: vi.fn(), warn, error: vi.fn() }));
  try {
    const unavailable = new SessionSummarizer({ ...settings, cache });
    expect(await unavailable.summarize('unavailable', 'another fixture')).toBe('Session summary');
    expect(warn).toHaveBeenCalledWith('Could not read the session summary cache.', expect.objectContaining({ code: 'ETIMEDOUT' }));
    expect(warn).toHaveBeenCalledWith('Could not write the session summary cache.', expect.objectContaining({ code: 'ETIMEDOUT' }));
    expect(JSON.stringify(warn.mock.calls)).not.toContain(failure.message);
  } finally {
    resetLoggerFactory();
  }
}

it('shares a session-summary cache on SQLite', async () => {
  const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  try {
    await roundTrip(db);
  } finally {
    await db.close();
  }
});

it.skipIf(!url)('shares a session-summary cache on Postgres', async () => {
  const segment = `agentos_summary_${randomUUID().replaceAll('-', '')}`;
  const db = createPostgresAdapter({ connectionString: url!, segment });
  const admin = createPostgresAdapter({ connectionString: url! });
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
