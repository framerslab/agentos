import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertLibraryBrowserGraph, ENTRY, here, outside, reach } from './browserGraph.js';

describe('the library\'s browser entry', () => {
  it('reaches only the library\'s key-value package and its local dependencies', () => {
    assertLibraryBrowserGraph();
  });

  it('finds the Node module behind an import written without an extension', () => {
    // BM25Index reaches node:module through StopWordFilter, whose import of naturalInterop has no extension.
    const reached = reach(resolve(here, '../../rag/search/BM25Index.ts'));
    expect(outside(reached)).toContain(`${resolve(here, '../../nlp/naturalInterop.ts')}: node:module`);
  });

  it('reaches no Node module from FuzzyIndex, which reads words by the library\'s word rule', () => {
    const reached = reach(resolve(here, '../../rag/search/FuzzyIndex.ts'));
    expect([...reached.keys()]).toContain(resolve(here, '../tokens.ts'));
    expect(outside(reached)).toEqual([]);
  });

  it('names what a page needs', async () => {
    const entry = await import('../browser.js');
    expect(Object.keys(entry).sort()).toEqual(
      expect.arrayContaining(['FuzzyIndex', 'LexicalIndex', 'chunkTurns', 'countWords', 'foldText', 'lexicalTokens', 'snippetAround', 'withinOneEdit']),
    );
  });

  it('names the readers of an HTML page and a CSV file', async () => {
    const entry = await import('../browser.js');
    expect(Object.keys(entry)).toEqual(expect.arrayContaining(['readCsv', 'readHtml']));
  });

  it('names the tag grammar, whose module reaches the word rule and the fuzzy index alone', async () => {
    const entry = await import('../browser.js');
    expect(Object.keys(entry)).toEqual(
      expect.arrayContaining([
        'TAG_MAX_CHARS',
        'TAGS_MAX',
        'TAG_SUGGESTIONS_MAX',
        'isTag',
        'normalizeTag',
        'tagKey',
        'canonicalTag',
        'classifyLegacyTag',
        'compareCodePoints',
        'tagKeysOf',
        'tagVocabulary',
        'preferredTagOrder',
        'resolveTag',
        'renameTag',
        'mergeTags',
      ]),
    );
    const tags = resolve(here, '../tags.ts');
    const reached = reach(tags);
    expect(reached.get(tags)?.sort()).toEqual(['../rag/search/FuzzyIndex.js', './tokens.js']);
    expect(outside(reached)).toEqual([]);
    expect([...reach(ENTRY).keys()]).toContain(tags);
  });

  it('names a page\'s storage: the key-value store over IndexedDB, in memory or over a SQL table, the outbox and the comparison of lists', async () => {
    const entry = await import('../browser.js');
    expect(Object.keys(entry).sort()).toEqual(
      expect.arrayContaining([
        'IndexedDbKeyValueStore',
        'MemoryKeyValueStore',
        'Outbox',
        'createSqlKeyValueStore',
        'idb',
        'namespaced',
        'openIndexedDbStore',
        'reconcileList',
      ]),
    );
  });
});
