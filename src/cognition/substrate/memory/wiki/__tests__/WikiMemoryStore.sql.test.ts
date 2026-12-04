import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { expect, it } from 'vitest';
import { WikiMemoryStore } from '../WikiMemoryStore.js';
import type { WikiPage } from '../types.js';

const url = process.env.AGENTOS_TEST_POSTGRES_URL;
const port = {
  remember: async () => ({ id: 'fixture-trace' }),
  forget: async () => {},
  deleteTraces: async () => ({ deleted: 0 }),
  chunk: (text: string) => [{ text }],
};
const page: WikiPage = {
  id: 'concepts/fixtures',
  type: 'concept',
  summary: 'Fixture',
  body: 'Reference notes.',
  updated: '2026-01-01T00:00:00.000Z',
  sources: [],
  links: [],
};

async function roundTrip(adapter: StorageAdapter): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'wiki-sql-round-trip-'));
  try {
    const source = join(dir, 'source');
    const target = join(dir, 'target');
    await mkdir(source);
    const file = new WikiMemoryStore({ memoryDir: source, agentId: 'current', port });
    await file.writePage(page);
    const original = await readFile(join(source, page.id + '.md'), 'utf8');

    const wiki = new WikiMemoryStore({ adapter, agentId: 'current', port });
    await wiki.importFromFolder(source);
    await wiki.writeMetaWatermark('2026-01-02T00:00:00.000Z');
    expect(await readFile(join(source, page.id + '.md'), 'utf8')).toBe(original);

    const reopened = new WikiMemoryStore({ adapter, agentId: 'current', port });
    const separate = new WikiMemoryStore({ adapter, agentId: 'separate', port });
    expect(await reopened.readPage(page.id)).toMatchObject(page);
    expect(await reopened.readMetaWatermark()).toBe('2026-01-02T00:00:00.000Z');
    expect(await reopened.getCatalog()).toContain('concepts/fixtures.md');
    expect(await separate.readPage(page.id)).toBeNull();
    expect(await separate.readMetaWatermark()).toBeNull();

    await reopened.exportToFolder(target);
    await reopened.exportToFolder(target);
    const exported = new WikiMemoryStore({ memoryDir: target, agentId: 'current', port });
    expect(await exported.readPage(page.id)).toMatchObject(page);
    await file.writePage({ ...page, id: 'concepts/another' });
    await reopened.writePage({ ...page, body: 'An edited note.' });
    await expect(reopened.importFromFolder(source)).rejects.toThrow('already exists with different content');
    expect(await reopened.readPage(page.id)).toMatchObject({ body: 'An edited note.' });
    expect(await reopened.readPage('concepts/another')).toBeNull();
    await expect(reopened.exportToFolder(target)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await exported.readPage(page.id)).toMatchObject(page);
    await separate.writePage({ ...page, body: 'An independent note.' });
    expect(await reopened.deletePage(page.id)).toBe(true);
    expect(await reopened.readPage(page.id)).toBeNull();
    expect(await separate.readPage(page.id)).toMatchObject({ body: 'An independent note.' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it('round-trips an operator wiki through SQLite and a portable folder', async () => {
  const adapter = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  try {
    await roundTrip(adapter);
  } finally {
    await adapter.close();
  }
});

it.skipIf(!url)('round-trips an operator wiki through Postgres and a portable folder', async () => {
  const segment = `agentos_wiki_${randomUUID().replaceAll('-', '')}`;
  const adapter = createPostgresAdapter({ connectionString: url!, segment });
  const admin = createPostgresAdapter({ connectionString: url! });
  await adapter.open();
  try {
    await roundTrip(adapter);
  } finally {
    await adapter.close();
    await admin.open();
    try {
      await admin.exec(`DROP SCHEMA IF EXISTS "${segment}" CASCADE`);
    } finally {
      await admin.close();
    }
  }
});
