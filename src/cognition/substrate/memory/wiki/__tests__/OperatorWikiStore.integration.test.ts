/**
 * @file OperatorWikiStore.integration.test.ts
 * A host's operator pages as rows of the Memory facade, on a real SQLite file: a write files the page's chunks under
 * the operator's key, a plain index() files nothing and lists every page as skipped, and index({ force: true }) files
 * each page's chunks again from its stored row, deleting the chunks it filed before.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Memory } from '../../../../memory/io/facade/Memory.js';
import { conversationScopeKey } from '../../../../memory/retrieval/store/conversationScopeKey.js';

const dirs: string[] = [];
const memories: Memory[] = [];

afterEach(async () => {
  while (memories.length) await memories.pop()!.close().catch(() => undefined);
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
