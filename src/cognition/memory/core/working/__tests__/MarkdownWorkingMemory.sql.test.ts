import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { createSqlKeyValueStore } from '@framers/sql-storage-adapter/kv';
import { expect, it, vi } from 'vitest';
import { resetLoggerFactory, setLoggerFactory } from '../../../../../core/logging/loggerFactory.js';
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

  const failure = Object.assign(new Error('private fixture text'), { code: 'ETIMEDOUT' });
  vi.spyOn(store, 'set').mockRejectedValueOnce(failure);
  const warn = vi.fn();
  setLoggerFactory(() => ({ info: vi.fn(), warn, error: vi.fn() }));
  try {
    expect(await update.execute({ content: 'replacement' }, context)).toMatchObject({ success: false });
    expect(warn).toHaveBeenCalledWith('Could not save working memory.', expect.objectContaining({ code: 'ETIMEDOUT' }));
    expect(JSON.stringify(warn.mock.calls)).not.toContain(failure.message);
  } finally {
    resetLoggerFactory();
  }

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

    const directorySource = join(dir, 'directory.md');
    const unreadable = new MarkdownWorkingMemory(directorySource);
    const missingExport = join(dir, 'unwritten.md');
    await mkdir(directorySource);
    await expect(unreadable.exportMarkdown(missingExport)).rejects.toMatchObject({ code: 'EISDIR' });
    await expect(readFile(missingExport, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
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
