import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { expect, it, vi } from 'vitest';
import { agent, type AgentOptions } from '../../agent.js';
import { reply, script } from '../../__tests__/helpers/stubProviders.js';
import {
  clearRecordedAgentOSUsage,
  getRecordedAgentOSUsage,
  importUsageLedgerJsonl,
  recordAgentOSUsage,
  SqlUsageLedger,
} from '../usageLedger.js';

vi.mock('../../../core/llm/providers/implementations/OpenAIProvider', async () => ({
  OpenAIProvider: (await import('../../__tests__/helpers/stubProviders.js')).stubProviderClass('openai'),
}));

const url = process.env.AGENTOS_TEST_POSTGRES_URL;

async function agentTotals(ledger: SqlUsageLedger): Promise<void> {
  for (const runtime of ['legacy', 'gmi'] as const) {
    const apiKey = `test-usage-${randomUUID()}`;
    script('openai', apiKey, { whole: runtime === 'legacy', replies: [reply.text('A fixture response.')] });
    const instance = agent({
      runtime, provider: 'openai', model: 'stub-model', apiKey, fallbackProviders: [], usageLedger: { ledger },
    } as unknown as AgentOptions);
    try {
      const session = instance.session(runtime);
      await session.send('A fixture input.');
      expect(await session.usage()).toMatchObject({ totalTokens: 15, calls: 1 });
      expect(await instance.usage(runtime)).toMatchObject({ totalTokens: 15, calls: 1 });
    } finally {
      await instance.close();
    }
  }
  expect(await ledger.readAll()).toHaveLength(2);
}

async function exercise(adapter: StorageAdapter) {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-sql-usage-'));
  try {
    const path = join(dir, 'usage.jsonl');
    const original = {
      recordedAt: '2025-01-01T00:00:00.000Z', sessionId: 'fixture', providerId: 'provider',
      promptTokens: 3, completionTokens: 1, totalTokens: 4, costUSD: 0.02,
    };
    const line = JSON.stringify(original);
    const source = `${line}\r\n${line}\r\npartial record\r\n`;
    await writeFile(path, source);
    const ledger = new SqlUsageLedger(adapter);
    expect(await importUsageLedgerJsonl(path, ledger)).toEqual({ imported: 2, skipped: 1 });
    expect(await importUsageLedgerJsonl(path, new SqlUsageLedger(adapter))).toEqual({ imported: 0, skipped: 3 });
    expect(await readFile(path, 'utf8')).toBe(source);
    const edited = JSON.stringify({ ...original, totalTokens: 8 });
    await writeFile(path, `${edited}\r\n${line}\r\npartial record\r\n`);
    expect(await importUsageLedgerJsonl(path, ledger)).toEqual({ imported: 0, skipped: 3 });

    // a text field of another type is not a usage event: the import skips the line and a read skips a stored row.
    // A media value that is no count is left off, and its row keeps its tokens.
    const typedPath = join(dir, 'typed-usage.jsonl');
    await writeFile(typedPath, [
      JSON.stringify({ ...original, sessionId: 'typed', modelId: { toString: null } }),
      JSON.stringify({ ...original, sessionId: 'typed', providerId: 7 }),
      JSON.stringify({ ...original, sessionId: 'typed', media: 'two images' }),
      JSON.stringify({ ...original, sessionId: 'typed', modelId: 'model' }),
    ].join('\n'));
    expect(await importUsageLedgerJsonl(typedPath, ledger)).toEqual({ imported: 2, skipped: 2 });
    await adapter.run(
      'INSERT INTO agentos_usage_events (id, recorded_at, session_id, event_json) VALUES (?, ?, ?, ?)',
      ['typed-stored', original.recordedAt, 'typed', JSON.stringify({ ...original, sessionId: 'typed', modelId: { toString: null } })],
    );
    await adapter.run(
      'INSERT INTO agentos_usage_events (id, recorded_at, session_id, event_json) VALUES (?, ?, ?, ?)',
      ['typed-media', original.recordedAt, 'typed', JSON.stringify({ ...original, sessionId: 'typed', media: { images: 'two' } })],
    );
    const typed = await getRecordedAgentOSUsage({ ledger, sessionId: 'typed' });
    expect(typed).toMatchObject({ calls: 3, totalTokens: 12 });
    expect(typed.media).toBeUndefined();
    await adapter.run('DELETE FROM agentos_usage_events WHERE session_id = ?', ['typed']);

    expect(await recordAgentOSUsage({
      providerId: 'provider', usage: { promptTokens: 7, completionTokens: 2, totalTokens: 9, costUSD: 0.03, media: { images: 2 } },
      options: { sessionId: 'fixture', ledger },
    })).toBe(true);
    expect(await recordAgentOSUsage({
      providerId: 'provider', usage: { media: { images: 1, audioClips: 2 } },
      options: { sessionId: 'fixture', ledger },
    })).toBe(true);
    await adapter.run(
      'INSERT INTO agentos_usage_events (id, recorded_at, session_id, event_json) VALUES (?, ?, ?, ?)',
      ['unrelated', original.recordedAt, 'other-session', 'unreadable fixture'],
    );
    const reopened = { ledger: new SqlUsageLedger(adapter), sessionId: 'fixture' };
    expect(await getRecordedAgentOSUsage(reopened)).toMatchObject({
      calls: 4, promptTokens: 13, completionTokens: 4, totalTokens: 17, media: { images: 3, audioClips: 2 },
    });
    expect((await getRecordedAgentOSUsage(reopened)).costUSD).toBeCloseTo(0.07);
    await clearRecordedAgentOSUsage(reopened);
    expect(await getRecordedAgentOSUsage(reopened)).toMatchObject({ calls: 0, totalTokens: 0, costUSD: 0 });
    await adapter.run('DELETE FROM agentos_usage_events WHERE id = ?', ['unrelated']);
    await agentTotals(ledger);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it('reads, imports and aggregates SQL usage events on SQLite', async () => {
  const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  try {
    await exercise(db);
  } finally {
    await db.close();
  }
});

it.skipIf(!url)('reads, imports and aggregates SQL usage events on Postgres', async () => {
  const segment = `agentos_usage_${randomUUID().replaceAll('-', '')}`;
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
