import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { createSqlKeyValueStore } from '@framers/sql-storage-adapter/kv';
import { expect, it } from 'vitest';
import { MarkdownWorkingMemory } from '../MarkdownWorkingMemory.js';
import { ReadWorkingMemoryTool } from '../ReadWorkingMemoryTool.js';
import { UpdateWorkingMemoryTool } from '../UpdateWorkingMemoryTool.js';
import type { ToolExecutionContext } from '../../../../../core/tools/ITool.js';

const url = process.env.AGENTOS_TEST_POSTGRES_URL;

async function roundTrip(adapter: StorageAdapter) {
  const options = { table: 'agentos_working_memory' };
  const store = await createSqlKeyValueStore(adapter, options);
  const working = new MarkdownWorkingMemory(store, 'fixture', 12);
  const context: ToolExecutionContext = {} as ToolExecutionContext;
  const update = new UpdateWorkingMemoryTool(working);
  const read = new ReadWorkingMemoryTool(working);
  expect(await read.execute({}, context)).toMatchObject({ success: true, output: { content: expect.stringContaining('# Working Memory') } });
  expect(await store.get('fixture')).toBeUndefined();
  expect(await update.execute({ content: 'a'.repeat(80) }, context)).toMatchObject({ success: true, output: { truncated: true } });

  const reopened = new MarkdownWorkingMemory(await createSqlKeyValueStore(adapter, options), 'fixture', 12);
  await reopened.ensureFile();
  expect(await reopened.read()).toContain('<!-- truncated: exceeded token limit -->');
  expect(await store.get<string>('fixture')).toBe(await reopened.read());

  const dir = await mkdtemp(join(tmpdir(), 'agentos-working-memory-'));
  try {
    const source = join(dir, 'source.md');
    const target = join(dir, 'target.md');
    await writeFile(source, '# Fixture update');
    expect(await reopened.importMarkdown(source)).toMatchObject({ success: true, truncated: false });
    await reopened.exportMarkdown(target);
    expect(await readFile(target, 'utf8')).toBe('# Fixture update');
    await expect(reopened.exportMarkdown(target)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(source, 'utf8')).toBe('# Fixture update');
    await reopened.write('');
    expect(await working.read()).toBe('');

    const file = new MarkdownWorkingMemory(join(dir, 'legacy.md'), '# Legacy template');
    file.ensureFile();
    const legacyContent: string = file.read();
    expect(legacyContent).toBe('# Legacy template');
    expect(file.write('# Legacy update')).toMatchObject({ success: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it('persists working memory through a SQLite key-value store', async () => {
  const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  try {
    await roundTrip(db);
  } finally {
    await db.close();
  }
});

it.skipIf(!url)('persists working memory through a Postgres key-value store', async () => {
  const segment = `agentos_working_${randomUUID().replaceAll('-', '')}`;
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
