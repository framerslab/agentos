/**
 * @fileoverview `revisioned` mode over an in-memory SQLite store: an update keeps the rows it names as they were, a
 * delete marks the rows it names and leaves them, however the statement is written and its values are bound.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { resolveStorageAdapter, withHooks, type StorageAdapter, type StorageParameters } from '@framers/sql-storage-adapter';
import { profiles } from '../config/PolicyProfiles.js';
import { createProvenanceHooks } from '../enforcement/ProvenanceStorageHooks.js';
import { predicateOf } from '../enforcement/predicateOf.js';
import { RevisionManager } from '../enforcement/RevisionManager.js';
import { TombstoneManager } from '../enforcement/TombstoneManager.js';
import { getProvenanceSchema } from '../schema/provenance-schema.js';

const rows = [
  { id: 'n1', box: 'a', body: 'one' },
  { id: 'n2', box: 'a', body: 'two' },
  { id: 'n3', box: 'b', body: 'three' },
];

let db: StorageAdapter;
let revisions: RevisionManager;
let tombstones: TombstoneManager;

beforeEach(async () => {
  const store = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3', 'sqljs'], quiet: true });
  // Without a ledger a kept row names no event.
  await store.exec('PRAGMA foreign_keys = OFF');
  await store.exec(getProvenanceSchema());
  await store.exec('CREATE TABLE notes (id TEXT PRIMARY KEY, box TEXT, body TEXT)');
  for (const { id, box, body } of rows) await store.run('INSERT INTO notes (id, box, body) VALUES (?, ?, ?)', [id, box, body]);
  revisions = new RevisionManager(store);
  tombstones = new TombstoneManager(store);
  db = withHooks(store, createProvenanceHooks(profiles.revisionedVerified(), undefined, revisions, tombstones) as never);
});

const bodies = async () => (await db.all<{ body: string }>('SELECT body FROM notes ORDER BY id')).map((row) => row.body);

describe('an update of a protected table', () => {
  it.each<[string, string, StorageParameters, string[]]>([
    ['on one line', 'UPDATE notes SET body = ? WHERE id = ?', ['new', 'n1'], ['n1']],
    ['over several lines', `
      UPDATE notes
         SET body = ?
       WHERE box = ?
         AND id <> ?`, ['new', 'a', 'n1'], ['n2']],
    ['with a subquery before its own WHERE', `UPDATE notes
         SET body = COALESCE((SELECT 'new' FROM notes WHERE id = ?), ?)
       WHERE id = ?`, ['n3', 'none', 'n1'], ['n1']],
    ['with "where" in a literal and a comment', `UPDATE notes SET body = 'new', box = 'where; to?' -- where it was; before?
       WHERE id = ?`, ['n2'], ['n2']],
    ['with a question mark in a literal of the clause', "UPDATE notes SET body = ? WHERE id = ?\n AND box <> '?'", ['new', 'n3'], ['n3']],
    ['with no value in the clause', "UPDATE notes SET body = ? WHERE id = 'n1'", ['new'], ['n1']],
    ['with numbered values', `UPDATE notes SET body = $3
       WHERE box = $1 AND id = $2`, ['a', 'n2', 'new'], ['n2']],
    ['with names in brackets', 'UPDATE notes SET [body] = ? WHERE [id] = ? OR [box] = ?', ['new', 'n1', 'b'], ['n1', 'n3']],
    ['with named values', 'UPDATE notes SET body = @body WHERE id = @id', { body: 'new', id: 'n3' }, ['n3']],
  ])('%s keeps the rows it changes as they were', async (_name, statement, parameters, changed) => {
    await db.run(statement, parameters);

    expect(await bodies()).toEqual(rows.map((row) => (changed.includes(row.id) ? 'new' : row.body)));
    for (const row of rows) {
      const kept = await revisions.getRevisions('notes', row.id);
      expect(kept.map((revision) => JSON.parse(String(revision.snapshot)))).toEqual(changed.includes(row.id) ? [row] : []);
    }
  });

  it('keeps them inside a transaction too', async () => {
    await db.transaction(async (trx) => {
      await trx.run('UPDATE notes SET body = ?\n WHERE id = ?', ['new', 'n1']);
    });

    expect(await bodies()).toEqual(['new', 'two', 'three']);
    expect(await revisions.getRevisions('notes', 'n1')).toHaveLength(1);
  });

  it.each<[string, string, StorageParameters]>([
    ['under an alias', 'UPDATE notes AS n SET body = ? WHERE n.id = ?', ['new', 'n1']],
    ['from its WITH', `WITH picked AS (SELECT id FROM notes WHERE box = ?)
       UPDATE notes SET body = ? WHERE id IN (SELECT id FROM picked)`, ['a', 'new']],
  ])('does not run when its clause names rows %s, which the lookup cannot read', async (_name, statement, parameters) => {
    await expect(db.run(statement, parameters)).rejects.toThrow();
    expect(await bodies()).toEqual(['one', 'two', 'three']);
  });

  it('keeps the row of the schema the statement names', async () => {
    await db.exec("ATTACH DATABASE ':memory:' AS archive");
    await db.exec('CREATE TABLE archive.notes (id TEXT PRIMARY KEY, box TEXT, body TEXT)');
    await db.exec("INSERT INTO archive.notes (id, box, body) VALUES ('n1', 'a', 'old')");
    await db.run('UPDATE archive.notes SET body = ? WHERE id = ?', ['new', 'n1']);

    const kept = await revisions.getRevisions('archive.notes', 'n1');
    expect(kept.map((revision) => JSON.parse(String(revision.snapshot)))).toEqual([{ id: 'n1', box: 'a', body: 'old' }]);
    expect(await bodies()).toEqual(['one', 'two', 'three']);
  });
});

describe('a delete from a protected table', () => {
  it.each<[string, string, StorageParameters, string[]]>([
    ['with a comment that holds a semicolon', `DELETE FROM notes
       WHERE box = ?
         -- keep the first; it is pinned
         AND id <> ?`, ['a', 'n1'], ['n2']],
    ['with a limited subquery', `DELETE FROM notes WHERE box = ? AND id NOT IN (
         SELECT id FROM notes WHERE box = ? ORDER BY id LIMIT ?
       )`, ['a', 'a', 1], ['n2']],
    ['with an order and a limit', 'DELETE FROM notes WHERE box = ? ORDER BY id DESC LIMIT ?', ['a', 1], ['n2']],
  ])('%s marks the rows it names and leaves them', async (_name, statement, parameters, marked) => {
    await db.run(statement, parameters);

    expect((await tombstones.getTombstones('notes')).map((tombstone) => tombstone.recordId)).toEqual(marked);
    expect(await bodies()).toEqual(['one', 'two', 'three']);
  });
});

describe('the predicate of a statement', () => {
  it.each<[string, unknown, ReturnType<typeof predicateOf>]>([
    ['UPDATE t SET a = ? WHERE id = ?\nRETURNING id', [1, 2], { clause: 'id = ?', params: [2] }],
    ['DELETE FROM t WHERE(id = ?) ORDER BY id LIMIT ?', [1, 2], { clause: '(id = ?) ORDER BY id LIMIT ?', params: [1, 2] }],
    ['DELETE FROM t WHERE a = ? RETURNING id, ? ORDER BY id LIMIT ?;', [1, 2, 3], { clause: 'a = ?  ORDER BY id LIMIT ?', params: [1, 3] }],
    ['DELETE FROM t WHERE flag$limit = 1 AND a$returning = 2', undefined, { clause: 'flag$limit = 1 AND a$returning = 2', params: [] }],
    ["UPDATE t SET a = $$don't$$, b = $q$ $$ it's where$q$ WHERE id = $1", [1], { clause: 'id = $1', params: [1] }],
    ["UPDATE t SET a = E'it\\'s where' WHERE id = 1", undefined, { clause: 'id = 1', params: [] }],
    ["UPDATE t SET a = E'a''b\\'c where' WHERE id = 1", undefined, { clause: 'id = 1', params: [] }],
    ['UPDATE t SET a = 1 /* SQLite /* ends it here */ WHERE id = 1', undefined, { clause: 'id = 1', params: [] }],
    ["UPDATE t SET a = 1 /* outer /* inner */\nWHERE id = 1 AND '*/' <> ''", undefined, { clause: "id = 1 AND '*/' <> ''", params: [] }],
    ['DELETE FROM notes WHERE notes.returning = 1 AND notes . limit = 2', undefined, { clause: 'notes.returning = 1 AND notes . limit = 2', params: [] }],
    ['DELETE FROM notes WHERE id = 1 RETURNING notes.limit, notes.order', undefined, { clause: 'id = 1', params: [] }],
    ['UPDATE t SET "where" = ?, `where` = ? WHERE id = ?; SELECT 1', [1, 2, 3], { clause: 'id = ?', params: [3] }],
    ["UPDATE t SET a = 'it''s where' /* where? */ WHERE b = 'x''y'", [], { clause: "b = 'x''y'", params: [] }],
    ['UPDATE t SET a = ? WHERE tags ?? ? AND tags ?| ? AND b = ?||?', [1, 2, 3, 4, 5], { clause: 'tags ?? ? AND tags ?| ? AND b = ?||?', params: [2, 3, 4, 5] }],
    ['UPDATE t SET a = $1 WHERE b = $3 AND c = $2 AND d = $3', [1, 2, 3], { clause: 'b = $1 AND c = $2 AND d = $3', params: [3, 2, 3] }],
    ['UPDATE t SET a = ?2 WHERE id = ?1 OR up = ?1', [1, 2], { clause: 'id = ?1 OR up = ?2', params: [1, 1] }],
    ['UPDATE t SET a = ?1 WHERE id = ? AND up = ?', [1, 2, 3], { clause: 'id = ?1 AND up = ?2', params: [2, 3] }],
    ['UPDATE t SET a = 1 WHERE [limit] = ? AND t.[where] = ?', [1, 2], { clause: '[limit] = ? AND t.[where] = ?', params: [1, 2] }],
    ['UPDATE t SET a = 1 WHERE tags[1] = ? AND b = ANY(ARRAY[?, ?])', [1, 2, 3], { clause: 'tags[1] = ? AND b = ANY(ARRAY[?, ?])', params: [1, 2, 3] }],
    ['UPDATE t SET a = 1 WHERE b = ANY(ARRAY [$1, $2]) AND tags [$3] = 1', [1, 2, 3], { clause: 'b = ANY(ARRAY [$1, $2]) AND tags [$3] = 1', params: [1, 2, 3] }],
    ['UPDATE t SET a = @where WHERE b = :limit AND id = $returning', { where: 1, limit: 2, returning: 3 }, { clause: 'b = :limit AND id = $returning', params: { where: 1, limit: 2, returning: 3 } }],
    ["UPDATE t SET a = 1 WHERE b::text = 'x' RETURNING a", undefined, { clause: "b::text = 'x'", params: [] }],
    ["UPDATE t SET a = $2 WHERE data ? 'k' AND id = $1", [1, 2], { clause: "data ? 'k' AND id = $1", params: [1] }],
    ["DELETE FROM t WHERE tags ? 'urgent'", undefined, { clause: "tags ? 'urgent'", params: [] }],
    ['UPDATE t SET somewhere = ?', [1], null],
    ['UPDATE t SET a = (SELECT b FROM u WHERE id = ?)', [1], null],
    ['DELETE FROM t; DELETE FROM u WHERE id = 1', undefined, null],
    ['DELETE FROM t WHERE ', undefined, null],
  ])('%s', (statement, parameters, expected) => {
    expect(predicateOf(statement, parameters)).toEqual(expected);
  });

  it("reads a comment inside a comment as PostgreSQL's on a PostgreSQL store", () => {
    const statement = 'UPDATE t SET a = 1 /* outer /* inner */ ) */ WHERE id = $1';
    expect(predicateOf(statement, [7], 'postgres')).toEqual({ clause: 'id = $1', params: [7] });
    expect(predicateOf('UPDATE t SET a = 1 /* never /* closed */ WHERE id = 1', undefined, 'postgres')).toBeNull();
  });

  it('is found in one pass', () => {
    const start = performance.now();
    predicateOf(`UPDATE t SET a = 1 ${'/* /* */ '.repeat(20_000)}WHERE a = 1`, []);
    predicateOf(`UPDATE t SET a = 1 ${'WHERE a = ? '.repeat(20_000)}`, []);
    predicateOf(`UPDATE t SET a = 1 ${"order  '' (".repeat(20_000)}`, []);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
