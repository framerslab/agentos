/**
 * @file MarkdownWorkingMemory.types.test.ts
 * Each constructor form compiles without a type argument and gives result
 * types that follow the backend: a value typed as the `KeyValueStore`
 * interface, a store with extra members (what `createSqlKeyValueStore`
 * returns) and a file path. The typecheck job runs these assertions; the test
 * runner only loads the file.
 */
import type { KeyValueStore } from '@framers/sql-storage-adapter/kv';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { MarkdownWorkingMemory, type WriteResult } from '../MarkdownWorkingMemory.js';

declare const store: KeyValueStore;
declare const closable: KeyValueStore & { close(): void };
declare const path: string;

// Never called: the assertions below are type assertions the typecheck job runs.
const _types = () => {
  const plain = new MarkdownWorkingMemory(store, 'notes');
  expectTypeOf(plain).toEqualTypeOf<MarkdownWorkingMemory<KeyValueStore>>();
  expectTypeOf(plain.read()).toEqualTypeOf<Promise<string>>();
  expectTypeOf(plain.write('# Notes')).toEqualTypeOf<Promise<WriteResult>>();
  expectTypeOf(plain.estimateTokens()).toEqualTypeOf<Promise<number>>();
  expectTypeOf(plain.getFilePath()).toEqualTypeOf<undefined>();

  const sql = new MarkdownWorkingMemory(closable, 'notes', 12, '# Template');
  expectTypeOf(sql.read()).toEqualTypeOf<Promise<string>>();
  expectTypeOf(sql.write('# Notes')).toEqualTypeOf<Promise<WriteResult>>();

  const file = new MarkdownWorkingMemory(path, '# Template', 12);
  expectTypeOf(file).toEqualTypeOf<MarkdownWorkingMemory<string>>();
  expectTypeOf(file.read()).toEqualTypeOf<string>();
  expectTypeOf(file.write('# Notes')).toEqualTypeOf<WriteResult>();
  expectTypeOf(file.estimateTokens()).toEqualTypeOf<number>();
  expectTypeOf(file.getFilePath()).toEqualTypeOf<string>();

  // @ts-expect-error A file path takes no fourth argument.
  new MarkdownWorkingMemory(path, 'notes', 12, '# Template');
  // @ts-expect-error A store needs its key.
  new MarkdownWorkingMemory(store);
};

describe('MarkdownWorkingMemory constructor types', () => {
  it('loads the type assertions', () => {
    expect(_types).toBeTypeOf('function');
  });
});
