/**
 * @file OperatorWikiStore.integration.test.ts
 * A host's operator pages as rows of the Memory facade, on a real SQLite file: a write files the page's chunks under
 * the operator's key, a plain index() files nothing and lists every page as skipped, and index({ force: true }) files
 * each page's chunks again from its stored row, deleting the chunks it filed before. On an adapter without
 * transactions, a page write whose chunk insert fails part way deletes the chunks it inserted before it throws.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { Memory } from '../../../../memory/io/facade/Memory.js';
import { conversationScopeKey } from '../../../../memory/retrieval/store/conversationScopeKey.js';

const dirs: string[] = [];
const memories: Memory[] = [];
const adapters: StorageAdapter[] = [];

afterEach(async () => {
  while (memories.length) await memories.pop()!.close().catch(() => undefined);
  while (adapters.length) await adapters.pop()!.close().catch(() => undefined);
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function facade(): Promise<Memory> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'operator-wiki-'));
  dirs.push(dir);
  const memory = await Memory.createSqlite(path.join(dir, 'memory.sqlite'), { graph: false, selfImprove: false, decay: false });
  memories.push(memory);
  return memory;
}

describe('OperatorWikiStore over the Memory facade', () => {
  it('files every page again on a forced index, and lists the pages as skipped without force', async () => {
    const memory = await facade();
    const key = conversationScopeKey('agent-1', { kind: 'operator' });
    const store = memory.operatorWikiStore('agent-1');
    await store.writePage({
      id: 'notes/hours', type: 'concept', summary: 'Opening hours', body: 'Open nine to five.', updated: '', sources: [], links: [],
    });
    const first = await memory.readPageRow(key, 'notes/hours');
    expect(first?.chunkIds).toHaveLength(1);
    expect(await memory.recall('nine', { scope: 'conversation', scopeId: key })).toHaveLength(1);

    expect(await store.index()).toEqual({ indexed: [], skipped: ['notes/hours'], removed: [] });

    const forced = await store.index({ force: true });
    expect(forced).toEqual({ indexed: ['notes/hours'], skipped: [], removed: first!.chunkIds });
    const again = await memory.readPageRow(key, 'notes/hours');
    expect(again?.chunkIds).toHaveLength(1);
    // The page is recalled once: the chunk filed before is gone.
    expect(await memory.recall('nine', { scope: 'conversation', scopeId: key })).toHaveLength(1);
  });
});

describe('a page row written on an adapter without transactions', () => {
  it('leaves none of its chunks behind when a chunk insert fails part way', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'page-rows-'));
    dirs.push(dir);
    const raw = await resolveStorageAdapter({ filePath: path.join(dir, 'memory.sqlite'), priority: ['better-sqlite3', 'sqljs'], quiet: true });
    adapters.push(raw);
    let inserts = 0;
    let failAt = 0;
    // The host's adapter as one without transactions reports it, its second chunk insert refused once armed.
    const adapter = new Proxy(raw, {
      get(target, prop) {
        if (prop === 'capabilities') return new Set([...target.capabilities].filter((capability) => capability !== 'transactions'));
        if (prop === 'run') {
          return async (statement: string, parameters?: unknown) => {
            if (failAt > 0 && /INSERT INTO memory_traces\b/.test(statement) && ++inserts === failAt) throw new Error('the disk is full');
            return target.run(statement, parameters as never);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const memory = await Memory.createWithAdapter(adapter, { brainId: 'pages', graph: false, selfImprove: false, decay: false });
    memories.push(memory);
    const key = conversationScopeKey('agent-1', { kind: 'user', id: 'ana' });

    failAt = 2;
    await expect(
      memory.writePageRow(key, {
        pageId: 'notes/kettle',
        content: '---\nsummary: Kettle notes\n---\nThe kettle is copper. It whistles.\n',
        contentHash: 'kettle-hash',
        chunks: [
          { text: 'The kettle is copper.', type: 'semantic' },
          { text: 'It whistles.', type: 'semantic' },
        ],
      }),
    ).rejects.toThrow('the disk is full');

    expect(await memory.readPageRow(key, 'notes/kettle')).toBeNull();
    expect(await raw.all("SELECT id FROM memory_traces WHERE tags LIKE '%page:notes/kettle%'")).toEqual([]);
  });
});
