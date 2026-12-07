import { randomUUID } from 'node:crypto';
import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { describe, expect, it, vi } from 'vitest';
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
  const kindless = { get: db.get.bind(db), all: db.all.bind(db), run: db.run.bind(db), exec: db.exec.bind(db), transaction: db.transaction.bind(db) };
  const explicitLegacy = new PersonalityMutationStore(db, { tablePrefix: '' });
  const legacyId = await explicitLegacy.record(mutation);
  expect((await new PersonalityMutationStore(db).loadForAgent('a1')).map(({ id }) => id)).toEqual([legacyId]);
  await db.exec('CREATE VIEW agentos_personality_mutations AS SELECT * FROM personality_mutations');
  expect((await new PersonalityMutationStore(kindless).loadForAgent('a1')).map(({ id }) => id)).toEqual([legacyId]);
  await db.exec('DROP VIEW agentos_personality_mutations');

  const explicitPrefixed = new PersonalityMutationStore(db, { tablePrefix: 'agentos_' });
  const prefixedId = await explicitPrefixed.record(mutation);
  await expect(new PersonalityMutationStore(db).loadForAgent('a1')).rejects.toThrow('Set tablePrefix explicitly');

  const cycle = 'prefix-isolation';
  expect(await explicitPrefixed.decayForAgent('a1', 0.1, cycle)).toEqual({ decayed: 1, pruned: 0 });
  expect(await explicitLegacy.decayForAgent('a1', 0.1, cycle)).toEqual({ decayed: 1, pruned: 0 });
  expect(await explicitPrefixed.decayForAgent('a1', 0.1, cycle)).toMatchObject({ skipped: true });
  await db.exec('DROP TABLE personality_mutations; DROP TABLE personality_decay_cycles');
  expect((await new PersonalityMutationStore(db).loadForAgent('a1')).map(({ id }) => id)).toEqual([prefixedId]);
  const fromJson = new PersonalityMutationStore(kindless, JSON.parse('{"tablePrefix":null}'));
  expect((await fromJson.loadForAgent('a1')).map(({ id }) => id)).toEqual([prefixedId]);

  await db.exec('CREATE TABLE personality_decay_cycles (agent_id TEXT, cycle_id TEXT)');
  await db.run('INSERT INTO personality_decay_cycles VALUES (?, ?)', ['a1', 'previous-cycle']);
  await expect(new PersonalityMutationStore(db).decayForAgent('a1', 0.1, 'previous-cycle')).rejects.toThrow('Set tablePrefix explicitly');
}

async function exerciseConcurrentInitialization(db: StorageAdapter): Promise<void> {
  const exec = db.exec.bind(db);
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const schema = vi.spyOn(db, 'exec').mockImplementationOnce(async (sql) => {
    enter();
    await hold;
    await exec(sql);
  });
  const reads = vi.spyOn(db, 'get');
  const writing = new PersonalityMutationStore(db, { tablePrefix: 'agentos_' }).record(mutation);
  await entered;
  const readsBefore = reads.mock.calls.length;
  const detecting = new PersonalityMutationStore(db).loadForAgent('a1');
  await Promise.resolve();
  const searchedBeforeCreation = reads.mock.calls.length !== readsBefore;
  release();
  try {
    await Promise.all([writing, detecting]);
    expect(searchedBeforeCreation).toBe(false);
    expect(await db.get("SELECT 1 FROM agentos_personality_mutations WHERE agent_id = 'a1'")).toBeTruthy();
  } finally {
    schema.mockRestore();
    reads.mockRestore();
  }
  await db.exec('DROP TABLE agentos_personality_mutations; DROP TABLE agentos_personality_decay_cycles');
}

describe('personality mutation table prefixes', () => {
  it('keeps legacy tables and isolates prefixed mutations and decay cycles on SQLite', async () => {
    const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
    try {
      await exerciseConcurrentInitialization(db);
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
      await exerciseConcurrentInitialization(db);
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
