import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { createSqlKeyValueStore } from '@framers/sql-storage-adapter/kv';
import { expect, it } from 'vitest';
import { attachMemoryWiki } from '../../../../memory/io/attachMemoryWiki.js';
import { Memory } from '../../../../memory/io/facade/Memory.js';
import { WikiMemoryStore } from '../WikiMemoryStore.js';
import { serializePage } from '../WikiPageCodec.js';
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

async function edgeCases(adapter: StorageAdapter): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'wiki-sql-edges-'));
  try {
    expect(() => new WikiMemoryStore({ agentId: 'edges', port })).toThrow('requires an adapter or a folder');
    const folderOnly = new WikiMemoryStore({ memoryDir: join(dir, 'unused'), agentId: 'edges', port });
    await expect(folderOnly.importFromFolder(dir)).rejects.toThrow('A wiki adapter is required for import.');
    await expect(folderOnly.exportToFolder(dir)).rejects.toThrow('A wiki adapter is required for export.');

    // A failed table open is not kept: the next call opens the tables again.
    let refuse = true;
    const flaky = new Proxy(adapter, {
      get(target, key) {
        if (key === 'exec' && refuse) return async () => { throw new Error('Fixture refusal.'); };
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const wiki = new WikiMemoryStore({ adapter: flaky, agentId: 'edges', port });
    await expect(wiki.readMetaWatermark()).rejects.toThrow('Fixture refusal.');
    refuse = false;
    expect(await wiki.readMetaWatermark()).toBeNull();
    await wiki.writeMetaWatermark('2026-02-01T00:00:00.000Z');
    expect(await new WikiMemoryStore({ adapter, agentId: 'edges', port }).readMetaWatermark()).toBe('2026-02-01T00:00:00.000Z');
    await wiki.writePage(page);
    expect(await wiki.pageOrigin(page.id)).toBe('operator');
    expect(await wiki.pageOrigin('concepts/absent')).toBeNull();
    await expect(wiki.pageOrigin('../outside')).rejects.toMatchObject({ code: 'INVALID_WIKI_PAGE_ID' });

    const source = join(dir, 'source');
    await mkdir(source);
    const file = new WikiMemoryStore({ memoryDir: source, agentId: 'conflicts', port });
    await file.writePage(page);
    await file.index();
    await file.writeMetaWatermark('2026-01-02T00:00:00.000Z');
    const catalog = await file.getCatalog();
    const writeNotes = (text: string) =>
      writeFile(join(source, 'index.md'), withMigratedText(catalog, `${MIGRATED_START_MARKER}\n${text}\n${MIGRATED_END_MARKER}`));
    await writeNotes('Legacy fixture notes.');
    await writeFile(join(source, 'concepts', 'compiled.md'), serializePage({ ...page, id: 'concepts/compiled', sources: ['fixture-trace'] }));

    const target = new WikiMemoryStore({ adapter, agentId: 'conflicts', port });
    await target.importFromFolder(source, { reuseIndex: true });
    expect(await target.readPage(page.id)).toMatchObject(page);
    expect(await target.pageOrigin('concepts/compiled')).toBeNull();

    // Each conflict rolls the whole import back, so a page added to the source since is not copied either.
    await writeFile(join(source, 'concepts', 'later.md'), serializePage({ ...page, id: 'concepts/later' }));
    await writeNotes('Different notes.');
    await expect(target.importFromFolder(source, { reuseIndex: true }))
      .rejects.toThrow('Migrated wiki notes already exist with different content.');
    expect(await target.readPage('concepts/later')).toBeNull();
    await writeNotes('Legacy fixture notes.');

    await target.writeMetaWatermark('2026-03-01T00:00:00.000Z');
    await expect(target.importFromFolder(source, { reuseIndex: true }))
      .rejects.toThrow('The destination wiki has a different compile watermark.');
    expect(await target.readPage('concepts/later')).toBeNull();
    await target.writeMetaWatermark('2026-01-02T00:00:00.000Z');

    await file.writeMetaWatermark('2026-04-01T00:00:00.000Z');
    await expect(target.importFromFolder(source, { reuseIndex: true }))
      .rejects.toThrow('The destination wiki has a different recall index.');
    expect(await target.readPage('concepts/later')).toBeNull();

    await writeFile(join(source, '.meta', 'index.json'), '{');
    await expect(target.importFromFolder(source, { reuseIndex: true })).rejects.toThrow('The source wiki index cannot be read.');

    const foreign = join(dir, 'foreign');
    await mkdir(foreign);
    const other = new WikiMemoryStore({ memoryDir: foreign, agentId: 'someone-else', port });
    await other.writePage(page);
    await other.index();
    const fresh = new WikiMemoryStore({ adapter, agentId: 'fresh', port });
    await expect(fresh.importFromFolder(foreign, { reuseIndex: true }))
      .rejects.toThrow('The source wiki index belongs to a different operator scope.');
    expect(await fresh.readPage(page.id)).toBeNull();

    // A folder never compiled has no watermark; once the destination has one, a second import is refused.
    const quietSource = join(dir, 'quiet');
    await mkdir(quietSource);
    const quietFile = new WikiMemoryStore({ memoryDir: quietSource, agentId: 'quiet', port });
    await quietFile.writePage(page);
    await quietFile.index();
    const quiet = new WikiMemoryStore({ adapter, agentId: 'quiet', port });
    await quiet.importFromFolder(quietSource, { reuseIndex: true });
    await quiet.importFromFolder(quietSource, { reuseIndex: true });
    expect(await quiet.readMetaWatermark()).toBeNull();
    await quiet.writeMetaWatermark('2026-05-01T00:00:00.000Z');
    await expect(quiet.importFromFolder(quietSource, { reuseIndex: true }))
      .rejects.toThrow('The destination wiki has a different compile watermark.');
    expect(await quiet.readMetaWatermark()).toBe('2026-05-01T00:00:00.000Z');

    const elsewhere = join(dir, 'elsewhere');
    const linked = join(dir, 'linked');
    await mkdir(elsewhere);
    await mkdir(linked);
    await symlink(elsewhere, join(linked, 'concepts'));
    await expect(target.exportToFolder(linked)).rejects.toThrow('The export cannot write through a linked folder.');
    expect(await readdir(elsewhere)).toEqual([]);

    const managed = new WikiMemoryStore({ adapter, agentId: 'managed', port, managedCompilation: true });
    await managed.checkManagedPageIds();
    const rows = await createSqlKeyValueStore(adapter, { table: 'agentos_wiki_pages' });
    await rows.set('managed/operator/memory-md', serializePage({ ...page, id: 'operator/memory-md' }));
    await expect(managed.checkManagedPageIds()).rejects.toMatchObject({ code: 'WIKI_STORE_INVALID' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function withPostgres(run: (adapter: StorageAdapter, segment: string) => Promise<void>): Promise<void> {
  const segment = `agentos_wiki_${randomUUID().replaceAll('-', '')}`;
  const adapter = createPostgresAdapter({ connectionString: url!, segment });
  const admin = createPostgresAdapter({ connectionString: url! });
  await adapter.open();
  try {
    await run(adapter, segment);
  } finally {
    await adapter.close();
    await admin.open();
    try {
      await admin.exec(`DROP SCHEMA IF EXISTS "${segment}" CASCADE`);
    } finally {
      await admin.close();
    }
  }
}

/** Runs each transaction's work, calls `ready`, and commits only once `release` settles. */
function holdCommit(adapter: StorageAdapter, ready: () => void, release: Promise<void>): StorageAdapter {
  return new Proxy(adapter, {
    get(target, key) {
      if (key === 'transaction') {
        return <T>(fn: (tx: StorageAdapter) => Promise<T>) => target.transaction(async (tx) => {
          const result = await fn(tx);
          ready();
          await release;
          return result;
        });
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** Calls `sent` whenever a statement of one of the adapter's transactions is sent. */
function watchTransactions(adapter: StorageAdapter, sent: () => void): StorageAdapter {
  const watched = (tx: StorageAdapter): StorageAdapter => new Proxy(tx, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (key !== 'run' && key !== 'get' && key !== 'all' && key !== 'exec') return value.bind(target);
      return (...args: unknown[]) => {
        sent();
        return Reflect.apply(value, target, args);
      };
    },
  });
  return new Proxy(adapter, {
    get(target, key) {
      if (key === 'transaction') {
        return <T>(fn: (tx: StorageAdapter) => Promise<T>) => target.transaction((tx) => fn(watched(tx)));
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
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
  await withPostgres(roundTrip);
});

it('refuses conflicting and unreadable imports on SQLite, and retries a failed table open', async () => {
  const adapter = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  try {
    await edgeCases(adapter);
  } finally {
    await adapter.close();
  }
});

it.skipIf(!url)('refuses conflicting and unreadable imports on Postgres, and retries a failed table open', async () => {
  await withPostgres(edgeCases);
});

it.skipIf(!url)('refuses the second of two concurrent Postgres imports of different copies of a page', async () => {
  await withPostgres(async (adapter, segment) => {
    const dir = await mkdtemp(join(tmpdir(), 'wiki-sql-race-'));
    const other = createPostgresAdapter({ connectionString: url!, segment });
    await other.open();
    try {
      const [firstSource, secondSource] = await Promise.all(['first', 'second'].map(async (name) => {
        const folder = join(dir, name);
        await mkdir(folder);
        await new WikiMemoryStore({ memoryDir: folder, agentId: 'race', port }).writePage({ ...page, body: `The ${name} copy.\n` });
        return folder;
      }));
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let copied!: () => void;
      const firstCopied = new Promise<void>((resolve) => { copied = resolve; });

      // The first import has copied its page and holds its transaction open when the second begins, and commits
      // 100 ms after the second sends its first statement: a second import that read the page at once would find
      // it absent and overwrite the first copy once that commits.
      const first = new WikiMemoryStore({ adapter: holdCommit(adapter, copied, released), agentId: 'race', port });
      const winner = first.importFromFolder(firstSource);
      await firstCopied;
      const second = new WikiMemoryStore({ adapter: watchTransactions(other, () => setTimeout(release, 100)), agentId: 'race', port });
      const loser = second.importFromFolder(secondSource);
      const fallback = setTimeout(release, 5_000);
      void loser.catch(() => undefined).then(release);

      await expect(winner).resolves.toBeUndefined();
      await expect(loser).rejects.toThrow('A wiki page already exists with different content.');
      clearTimeout(fallback);
      expect(await new WikiMemoryStore({ adapter, agentId: 'race', port }).readPage(page.id)).toMatchObject({ body: 'The first copy.\n' });
    } finally {
      await other.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
