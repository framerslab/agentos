import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { createSqlKeyValueStore } from '@framers/sql-storage-adapter/kv';
import { expect, it } from 'vitest';
import { attachMemoryWiki } from '../../../../memory/io/attachMemoryWiki.js';
import { Memory } from '../../../../memory/io/facade/Memory.js';
import { WikiMemoryStore } from '../WikiMemoryStore.js';
import { MIGRATED_END_MARKER, MIGRATED_START_MARKER, withMigratedText } from '../wikiCatalogText.js';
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
  body: 'Reference notes.\n',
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
    await file.index();
    await file.writeMetaWatermark('2026-01-02T00:00:00.000Z');
    const sourceIndex = join(source, 'index.md');
    await writeFile(sourceIndex, withMigratedText(await file.getCatalog(), `${MIGRATED_START_MARKER}\nLegacy fixture notes.\n${MIGRATED_END_MARKER}`));
    const original = await readFile(join(source, page.id + '.md'), 'utf8');

    const wiki = new WikiMemoryStore({ adapter, agentId: 'current', port });
    await wiki.importFromFolder(source, { reuseIndex: true });
    await wiki.importFromFolder(source, { reuseIndex: true });
    expect(await readFile(join(source, page.id + '.md'), 'utf8')).toBe(original);

    const reopened = new WikiMemoryStore({ adapter, agentId: 'current', port });
    const separate = new WikiMemoryStore({ adapter, agentId: 'separate', port });
    expect(await reopened.readPage(page.id)).toMatchObject(page);
    expect(await reopened.readMetaWatermark()).toBe('2026-01-02T00:00:00.000Z');
    expect(await reopened.getCatalog()).toContain('concepts/fixtures.md');
    expect(await reopened.getCatalog()).toContain('Legacy fixture notes.');
    expect(await reopened.index()).toEqual({ indexed: [], skipped: [page.id], removed: [] });
    expect(await separate.readPage(page.id)).toBeNull();
    expect(await separate.readMetaWatermark()).toBeNull();

    await reopened.exportToFolder(target);
    await reopened.exportToFolder(target);
    const exported = new WikiMemoryStore({ memoryDir: target, agentId: 'current', port });
    expect(await readFile(join(target, page.id + '.md'), 'utf8')).toBe(original);
    expect(await exported.readPage(page.id)).toMatchObject(page);
    const rows = await createSqlKeyValueStore(adapter, { table: 'agentos_wiki_pages' });
    await rows.set('current/concepts/broken', '---\nsummary: [\n---\nBroken front matter.');
    expect(await reopened.readPage('concepts/broken')).toBeNull();
    expect(await reopened.getCatalog()).toContain('concepts/fixtures.md');
    await rows.delete('current/concepts/broken');
    await file.writePage({ ...page, id: 'concepts/another' });
    await reopened.writePage({ ...page, body: 'An edited note.' });
    await expect(reopened.importFromFolder(source)).rejects.toThrow('already exists with different content');
    expect(await reopened.readPage(page.id)).toMatchObject({ body: 'An edited note.\n' });
    expect(await reopened.readPage('concepts/another')).toBeNull();
    await expect(reopened.exportToFolder(target)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await exported.readPage(page.id)).toMatchObject(page);
    await separate.writePage({ ...page, body: 'An independent note.' });
    expect(await reopened.deletePage(page.id)).toBe(true);
    expect(await reopened.readPage(page.id)).toBeNull();
    expect(await separate.readPage(page.id)).toMatchObject({ body: 'An independent note.\n' });

    const memory = await Memory.createWithAdapter(adapter, { brainId: 'wiki-attachment', selfImprove: false, leaveAdapterOpen: true });
    try {
      const attached = await attachMemoryWiki({
        memory, operatorAdapter: adapter, agentId: 'attached', llm: async () => '', chunk: port.chunk, compile: false,
      });
      await attached.store.writePage(page);
      await expect(memory.writeOperatorPage('attached', { ...page, body: 'A hidden edit.' }))
        .rejects.toMatchObject({ code: 'WIKI_STORE_INVALID' });
      await expect(memory.deleteOperatorPage('attached', page.id)).rejects.toMatchObject({ code: 'WIKI_STORE_INVALID' });
      expect(await attached.store.readPage(page.id)).toMatchObject(page);
    } finally {
      await memory.close();
    }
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
