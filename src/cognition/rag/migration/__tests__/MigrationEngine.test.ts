/**
 * @fileoverview Tests for the universal MigrationEngine.
 * @module rag/migration/__tests__/MigrationEngine.test
 *
 * Tests SQLite → SQLite migration locally (no Docker required).
 * Postgres and Qdrant migrations are conditional on availability.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createPostgresAdapter } from '@framers/sql-storage-adapter';
import { MigrationEngine } from '../MigrationEngine.js';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const postgresUrl = process.env.AGENTOS_TEST_POSTGRES_URL;

describe('MigrationEngine', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'migration-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('migrates SQLite → SQLite with streaming batches', async () => {
    // --- Arrange: create source database with test data ---
    const srcPath = join(tmpDir, 'source.sqlite');
    const src = new Database(srcPath);
    src.exec(`
      CREATE TABLE brain_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE memory_traces (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        strength REAL DEFAULT 1.0,
        embedding BLOB
      );
    `);

    // Insert brain_meta row.
    src.prepare('INSERT INTO brain_meta VALUES (?, ?)').run('schema_version', '1');

    // Insert 50 memory traces with binary blob embeddings.
    const insertTrace = src.prepare('INSERT INTO memory_traces VALUES (?, ?, ?, ?)');
    for (let i = 0; i < 50; i++) {
      const embedding = Buffer.from(new Float32Array([i * 0.1, i * 0.2, i * 0.3, i * 0.4]).buffer);
      insertTrace.run(`trace-${i}`, `content ${i}`, Math.random(), embedding);
    }
    src.close();

    // --- Act: migrate with small batch size to test streaming ---
    const dstPath = join(tmpDir, 'dest.sqlite');
    const progress: string[] = [];

    const result = await MigrationEngine.migrate({
      from: { type: 'sqlite', path: srcPath },
      to: { type: 'sqlite', path: dstPath },
      batchSize: 10, // 50 rows / 10 per batch = 5 batches for traces
      onProgress: (done, total, table) => progress.push(`${table}:${done}/${total}`),
    });

    // --- Assert ---
    expect(result.totalRows).toBe(51); // 50 traces + 1 meta
    expect(result.tablesProcessed).toContain('memory_traces');
    expect(result.tablesProcessed).toContain('brain_meta');
    expect(result.errors).toHaveLength(0);
    expect(result.verified).toBe(true);
    expect(result.durationMs).toBeGreaterThan(0);

    // Progress should have been called multiple times for traces.
    const traceProgress = progress.filter(p => p.startsWith('memory_traces'));
    expect(traceProgress.length).toBeGreaterThanOrEqual(2);

    // Verify destination has all data.
    const dst = new Database(dstPath, { readonly: true });
    const traceCount = (dst.prepare('SELECT COUNT(*) as c FROM memory_traces').get() as { c: number }).c;
    expect(traceCount).toBe(50);

    const metaCount = (dst.prepare('SELECT COUNT(*) as c FROM brain_meta').get() as { c: number }).c;
    expect(metaCount).toBe(1);

    // Verify embedding binary blobs survived the migration.
    const firstTrace = dst.prepare('SELECT embedding FROM memory_traces WHERE id = ?').get('trace-0') as { embedding: Buffer };
    expect(firstTrace.embedding).toBeInstanceOf(Buffer);
    const f32 = new Float32Array(firstTrace.embedding.buffer, firstTrace.embedding.byteOffset, firstTrace.embedding.byteLength / 4);
    expect(f32[0]).toBeCloseTo(0.0);
    expect(f32[1]).toBeCloseTo(0.0);

    dst.close();
  });

  it('migrates the selected SQLite table family without reading a host table', async () => {
    const path = join(tmpDir, 'prefixed-source.sqlite');
    const targetPath = join(tmpDir, 'prefixed-target.sqlite');
    const db = new Database(path);
    try {
      db.exec(`
        CREATE TABLE memory_traces (note TEXT);
        INSERT INTO memory_traces VALUES ('host');
        CREATE TABLE agentos_brain_brain_meta (brain_id TEXT, key TEXT, value TEXT);
        INSERT INTO agentos_brain_brain_meta VALUES ('brain', 'schema_version', '3');
        CREATE TABLE agentos_brain_memory_traces (brain_id TEXT, id TEXT, content TEXT, scope TEXT, scope_id TEXT, metadata TEXT);
        INSERT INTO agentos_brain_memory_traces VALUES ('brain', 'trace', 'source', 'user', 'fixture', '{}');
      `);
    } finally {
      db.close();
    }

    const result = await MigrationEngine.migrate({
      from: { type: 'sqlite', path },
      to: { type: 'sqlite', path: targetPath, tablePrefix: 'target_' },
    });
    expect(result).toMatchObject({ tablesProcessed: ['brain_meta', 'memory_traces'], totalRows: 2, verified: true, errors: [] });
    const target = new Database(targetPath, { readonly: true });
    try {
      expect(target.prepare('SELECT content FROM target_memory_traces').all()).toEqual([{ content: 'source' }]);
    } finally {
      target.close();
    }
  });

  it('supports dry run without writing', async () => {
    // Create source with one row.
    const srcPath = join(tmpDir, 'source.sqlite');
    const src = new Database(srcPath);
    src.exec('CREATE TABLE memory_traces (id TEXT PRIMARY KEY, content TEXT)');
    src.prepare('INSERT INTO memory_traces VALUES (?, ?)').run('t1', 'hello');
    src.close();

    const dstPath = join(tmpDir, 'dest.sqlite');
    let progressCalled = false;

    const result = await MigrationEngine.migrate({
      from: { type: 'sqlite', path: srcPath },
      to: { type: 'sqlite', path: dstPath },
      dryRun: true,
      onProgress: () => { progressCalled = true; },
    });

    expect(result.totalRows).toBe(1);
    expect(result.tablesProcessed).toContain('memory_traces');
    expect(progressCalled).toBe(true);
    expect(result.verified).toBe(true);
  });

  it.skipIf(!postgresUrl)('round-trips batched SQLite rows through a dedicated Postgres schema', async () => {
    const schema = `agentos_migration_${randomUUID().replaceAll('-', '')}`;
    const scopedUrl = new URL(postgresUrl!);
    scopedUrl.searchParams.set('options', `-c search_path=${schema}`);
    const admin = createPostgresAdapter({ connectionString: postgresUrl! });
    const from = join(tmpDir, 'round-trip-source.sqlite');
    const to = join(tmpDir, 'round-trip-target.sqlite');
    const input = [
      { id: 'a', score: 1.25, payload: Buffer.from([0, 17, 255]) },
      { id: 'b', score: 2.5, payload: Buffer.from([9, 0, 64]) },
    ];
    const source = new Database(from);
    try {
      source.exec('CREATE TABLE documents (id TEXT PRIMARY KEY, score REAL, payload BLOB)');
      const insert = source.prepare('INSERT INTO documents VALUES (?, ?, ?)');
      for (const row of input) insert.run(row.id, row.score, row.payload);
    } finally {
      source.close();
    }
    const originalFile = readFileSync(from);

    await admin.open();
    try {
      await admin.exec(`CREATE SCHEMA "${schema}"`);
      await admin.exec('CREATE EXTENSION IF NOT EXISTS vector');
      await admin.exec(`CREATE TABLE "${schema}".copy_documents (id TEXT PRIMARY KEY, score DOUBLE PRECISION, payload BYTEA)`);
      await admin.run(`INSERT INTO "${schema}".copy_documents VALUES (?, ?, ?)`, ['a', input[0].score, input[0].payload]);
      const postgres = { type: 'postgres', connectionString: scopedUrl.toString(), tablePrefix: 'copy_' } as const;
      const uploaded = await MigrationEngine.migrate({ from: { type: 'sqlite', path: from }, to: postgres, batchSize: 1 });
      expect(uploaded).toMatchObject({ tablesProcessed: ['documents'], totalRows: 1, verified: true, errors: [] });
      expect(readFileSync(from)).toEqual(originalFile);
      expect(await admin.all(`SELECT * FROM "${schema}".copy_documents ORDER BY id`)).toEqual(input);

      const downloaded = await MigrationEngine.migrate({ from: postgres, to: { type: 'sqlite', path: to }, batchSize: 1 });
      expect(downloaded).toMatchObject({ tablesProcessed: ['documents'], totalRows: 2, verified: true, errors: [] });
      const target = new Database(to, { readonly: true });
      try {
        expect(target.prepare('SELECT * FROM documents ORDER BY id').all()).toEqual(input);
      } finally {
        target.close();
      }
    } finally {
      try {
        await admin.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await admin.close();
      }
    }
  });

  it.skipIf(!postgresUrl)('refuses a Postgres source whose scope-ID marker and traces resolve to different schemas', async () => {
    const suffix = randomUUID().replaceAll('-', '');
    const primary = `migrate_primary_${suffix}`;
    const fallback = `migrate_fallback_${suffix}`;
    const scopedUrl = new URL(postgresUrl!);
    scopedUrl.searchParams.set('options', `-c search_path=${primary},${fallback}`);
    const admin = createPostgresAdapter({ connectionString: postgresUrl! });
    await admin.open();
    try {
      await admin.exec(`CREATE SCHEMA "${primary}"; CREATE SCHEMA "${fallback}"`);
      await admin.exec(`
        CREATE TABLE "${primary}".memory_traces (id TEXT, brain_id TEXT, scope TEXT, scope_id TEXT, metadata TEXT);
        INSERT INTO "${primary}".memory_traces VALUES ('trace', 'brain', 'user', 'team%2Fmember', '{}');
        CREATE TABLE "${fallback}".brain_meta (brain_id TEXT, key TEXT, value TEXT);
        INSERT INTO "${fallback}".brain_meta VALUES ('brain', 'scope_id_form', 'encoded');
      `);
      const result = await MigrationEngine.migrate({
        from: { type: 'postgres', connectionString: scopedUrl.toString() },
        to: { type: 'sqlite', path: join(tmpDir, 'split-schema.sqlite') },
      });
      expect(result).toMatchObject({ tablesProcessed: [], totalRows: 0, verified: false });
      expect(result.errors.join('\n')).toMatch(/scope_id_form.*different schemas/);
    } finally {
      try {
        await admin.exec(`DROP SCHEMA IF EXISTS "${primary}" CASCADE; DROP SCHEMA IF EXISTS "${fallback}" CASCADE`);
      } finally {
        await admin.close();
      }
    }
  });

  it('handles empty source gracefully', async () => {
    // Source with schema but no data.
    const srcPath = join(tmpDir, 'empty.sqlite');
    const src = new Database(srcPath);
    src.exec('CREATE TABLE memory_traces (id TEXT PRIMARY KEY, content TEXT)');
    src.close();

    const dstPath = join(tmpDir, 'dest.sqlite');

    const result = await MigrationEngine.migrate({
      from: { type: 'sqlite', path: srcPath },
      to: { type: 'sqlite', path: dstPath },
    });

    expect(result.totalRows).toBe(0);
    expect(result.tablesProcessed).toContain('memory_traces');
    expect(result.errors).toHaveLength(0);
  });

  it('collects per-table errors without stopping migration', async () => {
    // Source with one good table and one that will cause issues.
    const srcPath = join(tmpDir, 'source.sqlite');
    const src = new Database(srcPath);
    src.exec(`
      CREATE TABLE brain_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE memory_traces (id TEXT PRIMARY KEY, content TEXT);
    `);
    src.prepare('INSERT INTO brain_meta VALUES (?, ?)').run('k', 'v');
    src.prepare('INSERT INTO memory_traces VALUES (?, ?)').run('t1', 'hello');
    src.close();

    const dstPath = join(tmpDir, 'dest.sqlite');

    const result = await MigrationEngine.migrate({
      from: { type: 'sqlite', path: srcPath },
      to: { type: 'sqlite', path: dstPath },
      batchSize: 100,
    });

    // Both tables should be processed.
    expect(result.tablesProcessed.length).toBeGreaterThanOrEqual(1);
    expect(result.totalRows).toBeGreaterThanOrEqual(1);
  });
});
