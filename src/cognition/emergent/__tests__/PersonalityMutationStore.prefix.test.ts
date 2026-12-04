import { randomUUID } from 'node:crypto';
import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { describe, expect, it } from 'vitest';
import { PersonalityMutationStore } from '../PersonalityMutationStore.js';

const postgresUrl = process.env.AGENTOS_TEST_POSTGRES_URL;
const mutation = {
  agentId: 'a1',
  trait: 'openness',
  delta: 0.1,
  reasoning: 'fixture',
  baselineValue: 0.5,
  mutatedValue: 0.6,
};

async function exercisePrefixes(db: StorageAdapter): Promise<void> {
  const explicitLegacy = new PersonalityMutationStore(db, { tablePrefix: '' });
  const legacyId = await explicitLegacy.record(mutation);
  expect((await new PersonalityMutationStore(db).loadForAgent('a1')).map(({ id }) => id)).toEqual([legacyId]);

  const explicitPrefixed = new PersonalityMutationStore(db, { tablePrefix: 'agentos_' });
  const prefixedId = await explicitPrefixed.record(mutation);
  await expect(new PersonalityMutationStore(db).loadForAgent('a1')).rejects.toThrow('Set tablePrefix explicitly');

  const cycle = 'prefix-isolation';
  expect(await explicitPrefixed.decayForAgent('a1', 0.1, cycle)).toEqual({ decayed: 1, pruned: 0 });
  expect(await explicitLegacy.decayForAgent('a1', 0.1, cycle)).toEqual({ decayed: 1, pruned: 0 });
  expect(await explicitPrefixed.decayForAgent('a1', 0.1, cycle)).toMatchObject({ skipped: true });
  await db.exec('DROP TABLE personality_mutations; DROP TABLE personality_decay_cycles');
  expect((await new PersonalityMutationStore(db).loadForAgent('a1')).map(({ id }) => id)).toEqual([prefixedId]);
}

describe('personality mutation table prefixes', () => {
  it('keeps legacy tables and isolates prefixed mutations and decay cycles on SQLite', async () => {
    const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
    try {
      await exercisePrefixes(db);
    } finally {
      await db.close();
    }
  });

  it.skipIf(!postgresUrl)('keeps legacy tables and isolates prefixed mutations and decay cycles on Postgres', async () => {
    const segment = `agentos_personality_prefix_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
    const db = createPostgresAdapter({ connectionString: postgresUrl!, segment });
    const admin = createPostgresAdapter({ connectionString: postgresUrl! });
    await db.open();
    try {
      await exercisePrefixes(db);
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
});
