/**
 * @fileoverview Integration tests for the Memory I/O subsystem.
 *
 * Tests cover:
 * 1. JSON round-trip (export → import, verify data matches)
 * 2. JSON dedup (import same data twice, verify skipped > 0)
 * 3. Markdown export (verify files created with correct front-matter)
 * 4. Markdown import (create .md files, import, verify traces in DB)
 * 5. Obsidian export (verify [[wikilinks]] and #tags in files)
 * 6. Obsidian import (verify knowledge_edges created from [[wikilinks]])
 * 7. SQLite export (verify file copied / created)
 * 8. SQLite import (export brain A, import into brain B, verify data merged)
 * 9. ChatGPT import (mock conversations.json, verify traces created)
 * 10. CSV import (create a .csv file, import, verify traces in DB)
 * 11. Trace files read and written as data (content that opens with a
 *     front-matter block comes back whole from an export and an import; a
 *     block marked as JavaScript is never evaluated)
 *
 * @module memory/io/__tests__/io.test
 */

import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import matter from 'gray-matter';
import { Brain } from '../../retrieval/store/Brain.js';
import {
  JsonExporter,
  JsonImporter,
  MarkdownExporter,
  MarkdownImporter,
  ObsidianExporter,
  ObsidianImporter,
  ChatGptImporter,
  CsvImporter,
} from '../index.js';

// SqliteExporter/Importer are not barrel-exported (they require better-sqlite3 native module).
// Import directly for tests that have better-sqlite3 available.
import { SqliteExporter } from '../SqliteExporter.js';
import { SqliteImporter } from '../SqliteImporter.js';

// ---------------------------------------------------------------------------
// Test infrastructure helpers
// ---------------------------------------------------------------------------

/** All temp directories / db paths created during the test run. */
const cleanupPaths: string[] = [];

/**
 * Create a unique temp directory for this test. Registered for cleanup in
 * `afterEach`.
 */
function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-io-test-'));
  cleanupPaths.push(d);
  return d;
}

/**
 * Return a unique temp .sqlite path (file not yet created).
 */
function tempDb(): string {
  const p = path.join(
    os.tmpdir(),
    `agentos-io-brain-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`,
  );
  cleanupPaths.push(p);
  return p;
}

/** All `Brain` instances opened during the test. */
const openBrains: Brain[] = [];

/**
 * Open a `Brain` at `dbPath` and register it for cleanup.
 */
async function openBrain(dbPath?: string): Promise<Brain> {
  const p = dbPath ?? tempDb();
  if (!cleanupPaths.includes(p)) cleanupPaths.push(p);
  const brain = await Brain.openSqlite(p);
  openBrains.push(brain);
  return brain;
}

/**
 * Insert a minimal memory trace directly via SQL.
 * Returns the inserted trace ID.
 */
async function seedTrace(
  brain: Brain,
  overrides: {
    id?: string;
    type?: string;
    scope?: string;
    content?: string;
    strength?: number;
    tags?: string[];
  } = {},
): Promise<string> {
  const id = overrides.id ?? `mt_test_${Math.random().toString(36).slice(2)}`;
  await brain.run(
    `INSERT INTO memory_traces
         (brain_id, id, type, scope, content, embedding, strength, created_at, last_accessed,
          retrieval_count, tags, emotions, metadata, deleted)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL, 0, ?, '{}', '{}', 0)`,
    [
      brain.brainId,
      id,
      overrides.type ?? 'episodic',
      overrides.scope ?? 'user',
      overrides.content ?? 'Test memory content',
      overrides.strength ?? 0.85,
      Date.now(),
      JSON.stringify(overrides.tags ?? []),
    ],
  );
  return id;
}

// ---------------------------------------------------------------------------
// Lifecycle hooks
// ---------------------------------------------------------------------------

afterEach(async () => {
  // Close all open brains.
  while (openBrains.length > 0) {
    const b = openBrains.pop()!;
    try { await b.close(); } catch { /* already closed */ }
  }

  // Remove temp files + directories.
  while (cleanupPaths.length > 0) {
    const p = cleanupPaths.pop()!;
    try {
      if (fs.existsSync(p)) {
        const stat = fs.statSync(p);
        if (stat.isDirectory()) {
          fs.rmSync(p, { recursive: true, force: true });
        } else {
          for (const suffix of ['', '-wal', '-shm']) {
            const f = p + suffix;
            if (fs.existsSync(f)) fs.unlinkSync(f);
          }
        }
      }
    } catch { /* best-effort */ }
  }
});

// ---------------------------------------------------------------------------
// 1. JSON round-trip
// ---------------------------------------------------------------------------

describe('JsonExporter + JsonImporter', () => {
  it('writes a replayed export beside its target and moves it into place, and leaves nothing beside it when the move fails', async () => {
    const brain = await openBrain();
    await seedTrace(brain, { content: 'Words of the staged export.' });
    const exporter = new JsonExporter(brain);
    const text = await exporter.exportToString();
    const dir = tempDir();
    const target = path.join(dir, 'backup.json');
    fs.writeFileSync(target, 'the earlier backup');
    await exporter.writeExport(target, text);
    // The earlier file is replaced whole, and no staged file is left beside it.
    expect(fs.readFileSync(target, 'utf8')).toBe(text);
    expect(fs.readdirSync(dir)).toEqual(['backup.json']);
    if (process.platform !== 'win32') {
      // A new file is the owner's alone; a file it replaces keeps its own permission bits.
      const fresh = path.join(dir, 'fresh.json');
      await exporter.writeExport(fresh, text);
      expect(fs.statSync(fresh).mode & 0o777).toBe(0o600);
      fs.chmodSync(target, 0o640);
      await exporter.writeExport(target, text);
      expect(fs.statSync(target).mode & 0o777).toBe(0o640);
      fs.rmSync(fresh);
    }
    // A target the move cannot replace (a folder that holds a file): the call throws, and the folder and the earlier
    // backup are as they were, with no staged file beside them.
    const taken = path.join(dir, 'taken');
    fs.mkdirSync(taken);
    fs.writeFileSync(path.join(taken, 'inside.txt'), 'kept');
    await expect(exporter.writeExport(taken, text)).rejects.toThrow();
    expect(fs.readdirSync(dir).sort()).toEqual(['backup.json', 'taken']);
    expect(fs.readFileSync(path.join(taken, 'inside.txt'), 'utf8')).toBe('kept');
  });

  it('round-trips memory traces through JSON', async () => {
    const sourceBrain = await openBrain();
    const traceId = await seedTrace(sourceBrain, {
      content: 'A unique episodic memory about the JSON round-trip test.',
      tags: ['json', 'test'],
    });

    const dir = tempDir();
    const jsonPath = path.join(dir, 'export.json');

    const exporter = new JsonExporter(sourceBrain);
    await exporter.export(jsonPath);

    expect(fs.existsSync(jsonPath)).toBe(true);

    const raw = fs.readFileSync(jsonPath, 'utf8');
    const payload = JSON.parse(raw) as { traces: { id: string; content: string }[] };

    expect(payload.traces).toBeDefined();
    expect(Array.isArray(payload.traces)).toBe(true);

    const exported = payload.traces.find((t) => t.id === traceId);
    expect(exported).toBeDefined();
    expect(exported!.content).toBe('A unique episodic memory about the JSON round-trip test.');

    // Import into a fresh brain.
    const targetBrain = await openBrain();
    const importer = new JsonImporter(targetBrain);
    const result = await importer.import(jsonPath);

    expect(result.errors).toHaveLength(0);
    expect(result.imported).toBeGreaterThan(0);

    // Verify the trace exists in the target brain.
    const row = await targetBrain.get<{ content: string }>(
      'SELECT content FROM memory_traces WHERE id = ?',
      [traceId],
    );

    expect(row).toBeDefined();
    expect(row!.content).toBe('A unique episodic memory about the JSON round-trip test.');
  });

  it('includes embeddings as base64 when includeEmbeddings = true', async () => {
    const brain = await openBrain();
    // Insert a trace with a fake embedding BLOB.
    const id = `mt_embed_test`;
    const fakeEmbedding = Buffer.alloc(8, 0x42); // 8 bytes of 0x42
    await brain.run(
      `INSERT INTO memory_traces
           (brain_id, id, type, scope, content, embedding, strength, created_at,
            retrieval_count, tags, emotions, metadata, deleted)
         VALUES (?, ?, 'semantic', 'user', 'embedding test', ?, 1.0, ?, 0, '[]', '{}', '{}', 0)`,
      [brain.brainId, id, fakeEmbedding, Date.now()],
    );

    const dir = tempDir();
    const jsonPath = path.join(dir, 'export-with-embeddings.json');

    await new JsonExporter(brain).export(jsonPath, { includeEmbeddings: true });

    const payload = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as {
      traces: Array<{ id: string; embedding?: string }>;
    };

    const trace = payload.traces.find((t) => t.id === id);
    expect(trace?.embedding).toBeDefined();
    expect(typeof trace!.embedding).toBe('string');

    // Decode and verify.
    const decoded = Buffer.from(trace!.embedding!, 'base64');
    expect(decoded.equals(fakeEmbedding)).toBe(true);
  });

  it('round-trips brain meta, documents, chunks, images, conversations, and messages through JSON strings', async () => {
    const sourceBrain = await openBrain();
    const traceId = await seedTrace(sourceBrain, {
      id: 'mt_json_chunk_1',
      content: 'Chunk-backed trace',
    });
    const sBrainId = sourceBrain.brainId;
    await sourceBrain.run(
      `INSERT OR REPLACE INTO brain_meta (brain_id, key, value) VALUES (?, 'last_sync', '1234567890')`,
      [sBrainId],
    );
    await sourceBrain.run(
      `INSERT INTO documents
         (brain_id, id, path, format, title, content_hash, chunk_count, metadata, ingested_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [sBrainId, 'doc_json_1', '/tmp/notes.md', 'markdown', 'Notes', 'hash-1', 3, '{"source":"test"}', Date.now()],
    );
    await sourceBrain.run(
      `INSERT INTO conversations
         (brain_id, id, title, created_at, updated_at, metadata)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [sBrainId, 'conv_json_1', 'Import Export', Date.now(), Date.now(), '{"channel":"test"}'],
    );
    await sourceBrain.run(
      `INSERT INTO document_chunks
         (brain_id, id, document_id, trace_id, content, chunk_index, page_number, embedding)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [sBrainId, 'chunk_json_1', 'doc_json_1', traceId, 'Chunk content', 0, 2, Buffer.from([1, 2, 3, 4])],
    );
    await sourceBrain.run(
      `INSERT INTO document_images
         (brain_id, id, document_id, chunk_id, data, mime_type, caption, page_number, embedding)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [sBrainId, 'img_json_1', 'doc_json_1', 'chunk_json_1', Buffer.from([0xde, 0xad, 0xbe, 0xef]), 'image/png', 'Diagram', 2, Buffer.from([5, 6, 7, 8])],
    );
    await sourceBrain.run(
      `INSERT INTO messages
         (brain_id, id, conversation_id, role, content, created_at, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [sBrainId, 'msg_json_1', 'conv_json_1', 'user', 'Hello export', Date.now(), '{"turn":1}'],
    );

    const payload = await new JsonExporter(sourceBrain).exportToString({ includeEmbeddings: true });

    const targetBrain = await openBrain();
    const result = await new JsonImporter(targetBrain).importFromString(payload);

    expect(result.errors).toHaveLength(0);

    const meta = await targetBrain.get<{ value: string }>(
      `SELECT value FROM brain_meta WHERE key = 'last_sync'`,
    );
    const document = await targetBrain.get<{ title: string }>(
      `SELECT title FROM documents WHERE id = ?`,
      ['doc_json_1'],
    );
    const chunk = await targetBrain.get<{ content: string; embedding_hex: string }>(
      `SELECT content, hex(embedding) AS embedding_hex FROM document_chunks WHERE id = ?`,
      ['chunk_json_1'],
    );
    const image = await targetBrain.get<{ caption: string; data_hex: string; embedding_hex: string }>(
      `SELECT caption, hex(data) AS data_hex, hex(embedding) AS embedding_hex
       FROM document_images
       WHERE id = ?`,
      ['img_json_1'],
    );
    const conversation = await targetBrain.get<{ title: string }>(
      `SELECT title FROM conversations WHERE id = ?`,
      ['conv_json_1'],
    );
    const message = await targetBrain.get<{ role: string; content: string }>(
      `SELECT role, content FROM messages WHERE id = ?`,
      ['msg_json_1'],
    );

    expect(meta?.value).toBe('1234567890');
    expect(document?.title).toBe('Notes');
    expect(chunk?.content).toBe('Chunk content');
    expect(chunk?.embedding_hex).toBe('01020304');
    expect(image?.caption).toBe('Diagram');
    expect(image?.data_hex).toBe('DEADBEEF');
    expect(image?.embedding_hex).toBe('05060708');
    expect(conversation?.title).toBe('Import Export');
    expect(message?.role).toBe('user');
    expect(message?.content).toBe('Hello export');
  });

  // -------------------------------------------------------------------------
  // 2. JSON dedup
  // -------------------------------------------------------------------------

  it('skips duplicate traces on second import', async () => {
    const sourceBrain = await openBrain();
    await seedTrace(sourceBrain, { content: 'Dedup test trace — unique content here.' });

    const dir = tempDir();
    const jsonPath = path.join(dir, 'export.json');

    await new JsonExporter(sourceBrain).export(jsonPath);

    const targetBrain = await openBrain();
    const importer = new JsonImporter(targetBrain);

    const first = await importer.import(jsonPath);
    expect(first.imported).toBeGreaterThan(0);
    expect(first.skipped).toBe(0);

    const second = await importer.import(jsonPath);
    expect(second.skipped).toBeGreaterThan(0);
    expect(second.imported).toBe(0);
  });

  it('stores a node or edge whose properties or metadata are not an object with an object that names its import hash', async () => {
    const brain = await openBrain();
    const payload = JSON.stringify({
      traces: [],
      nodes: [
        { id: 'kn_array', type: 'concept', label: 'Array node', properties: '["x"]', created_at: 1 },
        { id: 'kn_null', type: 'concept', label: 'Null node', properties: 'null', created_at: 1 },
      ],
      edges: [
        { id: 'ke_array', source_id: 'kn_array', target_id: 'kn_null', type: 'related_to', metadata: '["x"]', created_at: 1 },
        { id: 'ke_null', source_id: 'kn_null', target_id: 'kn_array', type: 'related_to', metadata: 'null', created_at: 1 },
      ],
    });
    /** Whether a stored JSON column holds an object that names an import hash. */
    const hashed = (json: string): boolean => {
      const parsed: unknown = JSON.parse(json);
      return parsed !== null && typeof parsed === 'object' && typeof (parsed as { import_hash?: unknown }).import_hash === 'string';
    };
    const importer = new JsonImporter(brain);

    expect(await importer.importFromString(payload)).toMatchObject({ imported: 4, errors: [] });
    const nodes = await brain.all<{ id: string; properties: string }>('SELECT id, properties FROM knowledge_nodes ORDER BY id');
    expect(nodes.map((node) => [node.id, hashed(node.properties)])).toEqual([
      ['kn_array', true],
      ['kn_null', true],
    ]);
    const edges = await brain.all<{ id: string; metadata: string }>('SELECT id, metadata FROM knowledge_edges ORDER BY id');
    expect(edges.map((edge) => [edge.id, hashed(edge.metadata)])).toEqual([
      ['ke_array', true],
      ['ke_null', true],
    ]);
    // A second import finds each node and edge by its import hash.
    expect(await importer.importFromString(payload)).toMatchObject({ imported: 0, skipped: 4, errors: [] });
  });

  it("reports a trace record that is not an object as an error, and imports the file's other records", async () => {
    const brain = await openBrain();
    const payload = JSON.stringify({ traces: [null, { id: 'mt_kept', content: 'Kept words.', created_at: 1 }] });

    const result = await new JsonImporter(brain).importFromString(payload);

    expect(result).toMatchObject({ imported: 1, skipped: 0 });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('Trace import error');
    expect((await brain.all<{ id: string }>('SELECT id FROM memory_traces')).map((row) => row.id)).toEqual(['mt_kept']);
  });

  it('returns an error for invalid JSON file', async () => {
    const dir = tempDir();
    const badPath = path.join(dir, 'bad.json');
    fs.writeFileSync(badPath, 'not-json');

    const brain = await openBrain();
    const result = await new JsonImporter(brain).import(badPath);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('returns an error when traces array is missing', async () => {
    const dir = tempDir();
    const badPath = path.join(dir, 'no-traces.json');
    fs.writeFileSync(badPath, JSON.stringify({ meta: {}, nodes: [] }));

    const brain = await openBrain();
    const result = await new JsonImporter(brain).import(badPath);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0]).toMatch(/traces/);
  });
});

// ---------------------------------------------------------------------------
// 3. Markdown export
// ---------------------------------------------------------------------------

describe('MarkdownExporter', () => {
  it('creates one .md file per trace in {scope}/{type}/ folder', async () => {
    const brain = await openBrain();
    const id1 = await seedTrace(brain, {
      content: 'First episodic trace',
      type: 'episodic',
      scope: 'user',
      tags: ['react', 'debugging'],
    });
    const id2 = await seedTrace(brain, {
      content: 'A semantic trace',
      type: 'semantic',
      scope: 'user',
    });

    const outDir = tempDir();
    const exporter = new MarkdownExporter(brain);
    await exporter.export(outDir);

    const file1 = path.join(outDir, 'user', 'episodic', `${id1}.md`);
    const file2 = path.join(outDir, 'user', 'semantic', `${id2}.md`);

    expect(fs.existsSync(file1)).toBe(true);
    expect(fs.existsSync(file2)).toBe(true);
  });

  it('writes correct YAML front-matter fields', async () => {
    const brain = await openBrain();
    const id = await seedTrace(brain, {
      content: 'Memory with front-matter check',
      type: 'procedural',
      scope: 'persona',
      strength: 0.72,
      tags: ['jest', 'vitest'],
    });

    const outDir = tempDir();
    await new MarkdownExporter(brain).export(outDir);

    const filePath = path.join(outDir, 'persona', 'procedural', `${id}.md`);
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = matter(raw);

    expect(parsed.data['id']).toBe(id);
    expect(parsed.data['type']).toBe('procedural');
    expect(parsed.data['scope']).toBe('persona');
    expect(parsed.data['strength']).toBe(0.72);
    expect(parsed.data['tags']).toEqual(['jest', 'vitest']);
    expect(parsed.content.trim()).toContain('Memory with front-matter check');
  });
});

// ---------------------------------------------------------------------------
// 4. Markdown import
// ---------------------------------------------------------------------------

describe('MarkdownImporter', () => {
  it('inserts traces from .md files into the database', async () => {
    const dir = tempDir();

    // Create a synthetic vault.
    const noteDir = path.join(dir, 'user', 'episodic');
    fs.mkdirSync(noteDir, { recursive: true });

    const noteContent = matter.stringify('This is an imported trace from Markdown.', {
      id: 'mt_md_import_001',
      type: 'episodic',
      scope: 'user',
      strength: 0.9,
      tags: ['imported', 'test'],
      createdAt: 1711234567890,
    });

    fs.writeFileSync(path.join(noteDir, 'mt_md_import_001.md'), noteContent, 'utf8');

    const brain = await openBrain();
    const importer = new MarkdownImporter(brain);
    const result = await importer.import(dir);

    expect(result.errors).toHaveLength(0);
    expect(result.imported).toBe(1);

    const row = await brain.get<{ content: string; strength: number }>(
      'SELECT content, strength FROM memory_traces WHERE id = ?',
      ['mt_md_import_001'],
    );

    expect(row).toBeDefined();
    expect(row!.content).toContain('This is an imported trace from Markdown.');
    expect(row!.strength).toBe(0.9);
  });

  it('skips duplicate Markdown files on second import', async () => {
    const dir = tempDir();
    const noteDir = path.join(dir, 'user', 'episodic');
    fs.mkdirSync(noteDir, { recursive: true });

    const noteContent = matter.stringify('Dedup check content in Markdown.', {
      type: 'episodic',
      scope: 'user',
    });

    fs.writeFileSync(path.join(noteDir, 'note.md'), noteContent, 'utf8');

    const brain = await openBrain();
    const importer = new MarkdownImporter(brain);

    const first = await importer.import(dir);
    expect(first.imported).toBe(1);

    const second = await importer.import(dir);
    expect(second.skipped).toBe(1);
    expect(second.imported).toBe(0);
  });

  it('handles non-existent directory gracefully', async () => {
    const brain = await openBrain();
    const importer = new MarkdownImporter(brain);
    const result = await importer.import('/tmp/does-not-exist-agentos-io-test');
    // Should return 0 imported and 0 errors (walk returns empty for missing dir).
    expect(result.imported).toBe(0);
    expect(result.skipped).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 5. Obsidian export
// ---------------------------------------------------------------------------

describe('ObsidianExporter', () => {
  it('includes #tags in the exported file body', async () => {
    const brain = await openBrain();
    const id = await seedTrace(brain, {
      content: 'Obsidian note with tags',
      tags: ['philosophy', 'ai-safety'],
      scope: 'user',
      type: 'semantic',
    });

    const outDir = tempDir();
    await new ObsidianExporter(brain).export(outDir);

    const filePath = path.join(outDir, 'user', 'semantic', `${id}.md`);
    const raw = fs.readFileSync(filePath, 'utf8');

    expect(raw).toContain('#philosophy');
    expect(raw).toContain('#ai-safety');
  });

  it('includes [[wikilinks]] for related knowledge nodes', async () => {
    const brain = await openBrain();

    // Create source trace.
    const traceId = await seedTrace(brain, {
      content: 'Trace linked to a knowledge node',
      scope: 'user',
      type: 'episodic',
    });

    // Create two knowledge nodes — source and target — then link them.
    // `knowledge_edges` requires both source_id and target_id to be in
    // `knowledge_nodes`, so we create a "source" node representing this trace.
    const sourceNodeId = `kn_src_${Math.random().toString(36).slice(2)}`;
    const targetNodeId = `kn_tgt_${Math.random().toString(36).slice(2)}`;

    const bId = brain.brainId;
    await brain.run(
      `INSERT INTO knowledge_nodes (brain_id, id, type, label, properties, confidence, source, created_at)
         VALUES (?, ?, 'trace', ?, '{}', 1.0, '{}', ?)`,
      [bId, sourceNodeId, `trace:${traceId}`, Date.now()],
    );

    await brain.run(
      `INSERT INTO knowledge_nodes (brain_id, id, type, label, properties, confidence, source, created_at)
         VALUES (?, ?, 'concept', 'Python Programming', '{}', 1.0, '{}', ?)`,
      [bId, targetNodeId, Date.now()],
    );

    // Edge: source trace node → target concept node.
    // The ObsidianExporter joins on source_id = traceId — we use source_id = traceId
    // to match the SQL query in ObsidianExporter which filters by source_id.
    // Since ObsidianExporter queries `WHERE ke.source_id = ?` using traceId,
    // we need to insert with source_id = traceId. But FK requires source_id in
    // knowledge_nodes. So we insert the source node with id = traceId.
    // Let's create a node whose id equals the traceId so the FK + query both work.
    const traceNodeId = traceId; // reuse trace ID as node ID for test simplicity
    await brain.run(
      `INSERT OR IGNORE INTO knowledge_nodes (brain_id, id, type, label, properties, confidence, source, created_at)
         VALUES (?, ?, 'trace', ?, '{}', 1.0, '{}', ?)`,
      [bId, traceNodeId, `trace:${traceId}`, Date.now()],
    );

    await brain.run(
      `INSERT INTO knowledge_edges (brain_id, id, source_id, target_id, type, weight, bidirectional, metadata, created_at)
         VALUES (?, ?, ?, ?, 'related_to', 1.0, 0, '{}', ?)`,
      [
        bId,
        `ke_test_${Math.random().toString(36).slice(2)}`,
        traceNodeId,   // source: knowledge node whose id = traceId
        targetNodeId,  // target: Python Programming concept node
        Date.now(),
      ],
    );

    const outDir = tempDir();
    await new ObsidianExporter(brain).export(outDir);

    const filePath = path.join(outDir, 'user', 'episodic', `${traceId}.md`);
    const raw = fs.readFileSync(filePath, 'utf8');

    expect(raw).toContain('[[Python Programming]]');
  });
});

// ---------------------------------------------------------------------------
// 6. Obsidian import
// ---------------------------------------------------------------------------

describe('ObsidianImporter', () => {
  it('creates knowledge_edges from [[wikilinks]]', async () => {
    const dir = tempDir();
    const noteDir = path.join(dir, 'user', 'episodic');
    fs.mkdirSync(noteDir, { recursive: true });

    // Note with a wikilink to "Machine Learning".
    const noteContent = matter.stringify(
      'This note references [[Machine Learning]] as a key topic.',
      { type: 'episodic', scope: 'user' },
    );

    fs.writeFileSync(path.join(noteDir, 'trace-with-wikilink.md'), noteContent, 'utf8');

    const brain = await openBrain();
    const importer = new ObsidianImporter(brain);
    const result = await importer.import(dir);

    expect(result.errors).toHaveLength(0);
    expect(result.imported).toBe(1);

    // Verify that a knowledge_node for "Machine Learning" was created.
    const node = await brain.get<{ id: string; label: string }>(
      `SELECT id, label FROM knowledge_nodes WHERE label = ?`,
      ['Machine Learning'],
    );

    expect(node).toBeDefined();
    expect(node!.label).toBe('Machine Learning');

    // Verify that a knowledge_edge was created.
    const edge = await brain.get<{ id: string }>(
      `SELECT id FROM knowledge_edges WHERE target_id = ? AND type = 'related_to'`,
      [node!.id],
    );

    expect(edge).toBeDefined();
  });

  it('round-trips imported wikilinks back out through Obsidian export', async () => {
    const dir = tempDir();
    const noteDir = path.join(dir, 'user', 'episodic');
    fs.mkdirSync(noteDir, { recursive: true });

    const noteContent = matter.stringify(
      'This note references [[Machine Learning]] as a key topic.',
      { type: 'episodic', scope: 'user' },
    );

    fs.writeFileSync(path.join(noteDir, 'trace-with-wikilink.md'), noteContent, 'utf8');

    const brain = await openBrain();
    await new ObsidianImporter(brain).import(dir);

    const trace = await brain.get<{ id: string }>(
      'SELECT id FROM memory_traces ORDER BY created_at DESC LIMIT 1',
    );

    expect(trace).toBeDefined();

    const outDir = tempDir();
    await new ObsidianExporter(brain).export(outDir);

    const filePath = path.join(outDir, 'user', 'episodic', `${trace!.id}.md`);
    const raw = fs.readFileSync(filePath, 'utf8');
    expect(raw).toContain('[[Machine Learning]]');
  });

  it('extracts inline #tags and merges them into the trace', async () => {
    const dir = tempDir();
    const noteDir = path.join(dir, 'user', 'semantic');
    fs.mkdirSync(noteDir, { recursive: true });

    const noteContent = matter.stringify(
      'This note uses inline tags: #typescript #testing',
      { type: 'semantic', scope: 'user' },
    );

    fs.writeFileSync(path.join(noteDir, 'tagged-note.md'), noteContent, 'utf8');

    const brain = await openBrain();
    const result = await new ObsidianImporter(brain).import(dir);

    expect(result.imported).toBe(1);

    // Find the trace and check its tags.
    const trace = await brain.get<{ id: string; tags: string }>(
      'SELECT id, tags FROM memory_traces ORDER BY created_at DESC LIMIT 1',
    );

    expect(trace).toBeDefined();
    const tags = JSON.parse(trace!.tags) as string[];
    expect(tags).toContain('typescript');
    expect(tags).toContain('testing');
  });

  it('handles multiple wikilinks in one note', async () => {
    const dir = tempDir();
    const noteDir = path.join(dir, 'user', 'episodic');
    fs.mkdirSync(noteDir, { recursive: true });

    const noteContent = matter.stringify(
      'Mentions [[React]] and [[TypeScript]] and [[Node.js]].',
      { type: 'episodic', scope: 'user' },
    );

    fs.writeFileSync(path.join(noteDir, 'multi-wiki.md'), noteContent, 'utf8');

    const brain = await openBrain();
    await new ObsidianImporter(brain).import(dir);

    const countRow = await brain.get<{ c: number }>(
      `SELECT COUNT(*) as c FROM knowledge_edges`,
    );
    const edgeCount = countRow?.c ?? 0;

    // 3 wikilinks = 3 edges.
    expect(edgeCount).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// 7. SQLite export
// ---------------------------------------------------------------------------

describe('SqliteExporter', () => {
  it('creates a backup SQLite file at the given path', async () => {
    const brain = await openBrain();
    await seedTrace(brain, { content: 'Data to backup' });

    const outPath = path.join(tempDir(), 'backup.sqlite');
    await new SqliteExporter(brain).export(outPath);

    expect(fs.existsSync(outPath)).toBe(true);
    const stat = fs.statSync(outPath);
    expect(stat.size).toBeGreaterThan(0);
  });

  it('backup is a valid SQLite file readable by Brain', async () => {
    const brain = await openBrain();
    await seedTrace(brain, { content: 'Backup read test' });

    const outPath = path.join(tempDir(), 'backup-readable.sqlite');
    await new SqliteExporter(brain).export(outPath);

    // Open the backup as a separate brain and verify data is present.
    const backupBrain = await openBrain(outPath);

    const row = await backupBrain.get<{ content: string }>(
      'SELECT content FROM memory_traces WHERE content = ? LIMIT 1',
      ['Backup read test'],
    );

    expect(row).toBeDefined();
    expect(row!.content).toBe('Backup read test');
  });
});

// ---------------------------------------------------------------------------
// 8. SQLite import
// ---------------------------------------------------------------------------

describe('SqliteImporter', () => {
  it('merges traces from brain A into brain B', async () => {
    const brainA = await openBrain();
    const idA = await seedTrace(brainA, {
      content: 'Trace from brain A for SQLite merge',
    });

    // Export A to a file.
    const backupPath = path.join(tempDir(), 'brain-a.sqlite');
    await new SqliteExporter(brainA).export(backupPath);

    // Import into brand-new brain B.
    const brainB = await openBrain();
    const importer = new SqliteImporter(brainB);
    const result = await importer.import(backupPath);

    expect(result.errors).toHaveLength(0);
    expect(result.imported).toBeGreaterThan(0);

    const row = await brainB.get<{ content: string }>(
      'SELECT content FROM memory_traces WHERE id = ?',
      [idA],
    );

    expect(row).toBeDefined();
    expect(row!.content).toBe('Trace from brain A for SQLite merge');
  });

  it('skips duplicate traces on second import (tag union)', async () => {
    const brainA = await openBrain();
    await seedTrace(brainA, {
      content: 'Duplicate SQLite import check',
      tags: ['original-tag'],
    });

    const backupPath = path.join(tempDir(), 'brain-a-dup.sqlite');
    await new SqliteExporter(brainA).export(backupPath);

    const brainB = await openBrain();
    const importer = new SqliteImporter(brainB);

    const first = await importer.import(backupPath);
    expect(first.imported).toBeGreaterThan(0);

    const second = await importer.import(backupPath);
    expect(second.skipped).toBeGreaterThan(0);
    expect(second.imported).toBe(0);
  });

  it('returns an error for a non-existent source file', async () => {
    const brainB = await openBrain();
    const result = await new SqliteImporter(brainB).import('/tmp/no-such-file-agentos.sqlite');
    expect(result.errors.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 9. ChatGPT import
// ---------------------------------------------------------------------------

describe('ChatGptImporter', () => {
  /** Build a minimal ChatGPT conversations.json payload. */
  function buildMockConversations(): object[] {
    return [
      {
        title: 'Discussion about TypeScript generics',
        create_time: 1711234567.89,
        update_time: 1711234600.0,
        mapping: {
          'root-node': {
            id: 'root-node',
            message: null,
            parent: null,
            children: ['user-msg-1'],
          },
          'user-msg-1': {
            id: 'user-msg-1',
            message: {
              author: { role: 'user' },
              content: { parts: ['How do TypeScript generics work?'] },
              create_time: 1711234567.89,
            },
            parent: 'root-node',
            children: ['assistant-msg-1'],
          },
          'assistant-msg-1': {
            id: 'assistant-msg-1',
            message: {
              author: { role: 'assistant' },
              content: {
                parts: [
                  'TypeScript generics allow you to write reusable, type-safe code...',
                ],
              },
              create_time: 1711234580.0,
            },
            parent: 'user-msg-1',
            children: [],
          },
        },
      },
    ];
  }

  it('imports conversations and creates episodic traces', async () => {
    const dir = tempDir();
    const jsonPath = path.join(dir, 'conversations.json');

    fs.writeFileSync(jsonPath, JSON.stringify(buildMockConversations()), 'utf8');

    const brain = await openBrain();
    const importer = new ChatGptImporter(brain);
    const result = await importer.import(jsonPath);

    expect(result.errors).toHaveLength(0);
    expect(result.imported).toBeGreaterThan(0);

    // Verify the trace content contains [user] + [assistant].
    const trace = await brain.get<{ content: string; type: string }>(
      `SELECT content, type FROM memory_traces
         WHERE content LIKE '%TypeScript generics%'
         LIMIT 1`,
    );

    expect(trace).toBeDefined();
    expect(trace!.type).toBe('episodic');
    expect(trace!.content).toContain('[user]: How do TypeScript generics work?');
    expect(trace!.content).toContain('[assistant]: TypeScript generics allow');
  });

  it('creates a conversations row for each conversation', async () => {
    const dir = tempDir();
    const jsonPath = path.join(dir, 'conversations.json');

    fs.writeFileSync(jsonPath, JSON.stringify(buildMockConversations()), 'utf8');

    const brain = await openBrain();
    await new ChatGptImporter(brain).import(jsonPath);

    const convo = await brain.get<{ title: string }>(
      `SELECT title FROM conversations WHERE title = ? LIMIT 1`,
      ['Discussion about TypeScript generics'],
    );

    expect(convo).toBeDefined();
    expect(convo!.title).toBe('Discussion about TypeScript generics');
  });

  it('deduplicates traces on second import', async () => {
    const dir = tempDir();
    const jsonPath = path.join(dir, 'conversations.json');
    fs.writeFileSync(jsonPath, JSON.stringify(buildMockConversations()), 'utf8');

    const brain = await openBrain();
    const importer = new ChatGptImporter(brain);

    const first = await importer.import(jsonPath);
    expect(first.imported).toBeGreaterThan(0);

    const second = await importer.import(jsonPath);
    // The conversation's row is found again, and its pair is a duplicate.
    expect(second.skipped).toBeGreaterThan(0);
  });

  it('a later import of one conversation adds no conversations row, and files the pairs it adds under the row', async () => {
    const dir = tempDir();
    const jsonPath = path.join(dir, 'conversations.json');
    fs.writeFileSync(jsonPath, JSON.stringify(buildMockConversations()), 'utf8');

    const brain = await openBrain();
    const importer = new ChatGptImporter(brain);
    expect(await importer.import(jsonPath)).toMatchObject({ imported: 1, skipped: 0, errors: [] });
    expect(await importer.import(jsonPath)).toMatchObject({ imported: 0, skipped: 1, errors: [] });

    // A later export of the same conversation: a question asked since, and a later update time.
    const later = buildMockConversations() as Array<{
      update_time: number;
      mapping: Record<string, { children?: string[] } & Record<string, unknown>>;
    }>;
    later[0]!.update_time = 1711240000;
    later[0]!.mapping['assistant-msg-1']!.children = ['user-msg-2'];
    later[0]!.mapping['user-msg-2'] = {
      id: 'user-msg-2',
      message: {
        author: { role: 'user' },
        content: { parts: ['And generic constraints?'] },
        create_time: 1711239000,
      },
      parent: 'assistant-msg-1',
      children: [],
    };
    fs.writeFileSync(jsonPath, JSON.stringify(later), 'utf8');
    expect(await importer.import(jsonPath)).toMatchObject({ imported: 1, skipped: 1, errors: [] });

    const rows = await brain.all<{ id: string; title: string; updated_at: number }>(
      'SELECT id, title, updated_at FROM conversations WHERE brain_id = ?',
      [brain.brainId],
    );
    expect(rows.map((row) => row.title)).toEqual(['Discussion about TypeScript generics']);
    expect(Number(rows[0]!.updated_at)).toBe(1711240000000);
    const traces = await brain.all<{ metadata: string }>(
      'SELECT metadata FROM memory_traces WHERE brain_id = ? ORDER BY created_at',
      [brain.brainId],
    );
    expect(traces.map((trace) => (JSON.parse(trace.metadata) as { conversation_id: string }).conversation_id)).toEqual([
      rows[0]!.id,
      rows[0]!.id,
    ]);
  });

  it("finds a conversation's row by the export's id for it, through a rename and without a creation time", async () => {
    const dir = tempDir();
    const jsonPath = path.join(dir, 'conversations.json');
    const brain = await openBrain();
    const importer = new ChatGptImporter(brain);
    const rowsOf = () =>
      brain.all<{ id: string; title: string; updated_at: number }>(
        'SELECT id, title, updated_at FROM conversations WHERE brain_id = ? ORDER BY title',
        [brain.brainId],
      );

    // The export names the conversation by its id; a later export carries the title it was renamed to.
    const named = buildMockConversations() as Array<Record<string, unknown>>;
    named[0]!.conversation_id = 'conv-generics';
    named[0]!.id = 'conv-generics';
    fs.writeFileSync(jsonPath, JSON.stringify(named), 'utf8');
    expect(await importer.import(jsonPath)).toMatchObject({ imported: 1, skipped: 0, errors: [] });
    named[0]!.title = 'Generics, renamed';
    named[0]!.update_time = 1711240000;
    fs.writeFileSync(jsonPath, JSON.stringify(named), 'utf8');
    expect(await importer.import(jsonPath)).toMatchObject({ imported: 0, skipped: 1, errors: [] });
    const renamed = await rowsOf();
    expect(renamed.map((row) => [row.title, Number(row.updated_at)])).toEqual([['Generics, renamed', 1711240000000]]);

    // A conversation the export gives no creation time is found again by its id alone.
    const undated = buildMockConversations() as Array<Record<string, unknown>>;
    undated[0]!.conversation_id = 'conv-undated';
    undated[0]!.title = 'Undated';
    delete undated[0]!.create_time;
    delete undated[0]!.update_time;
    const mapping = undated[0]!.mapping as Record<string, { message?: { content?: { parts?: string[] } } | null }>;
    mapping['user-msg-1']!.message!.content!.parts = ['What is a mapped type?'];
    fs.writeFileSync(jsonPath, JSON.stringify(undated), 'utf8');
    expect(await importer.import(jsonPath)).toMatchObject({ imported: 1, skipped: 0, errors: [] });
    expect(await importer.import(jsonPath)).toMatchObject({ imported: 0, skipped: 1, errors: [] });
    expect((await rowsOf()).map((row) => row.title)).toEqual(['Generics, renamed', 'Undated']);
  });

  it('keeps one row for a conversation whose row another import writes while this import runs', async () => {
    const dir = tempDir();
    const jsonPath = path.join(dir, 'conversations.json');
    const named = buildMockConversations() as Array<Record<string, unknown>>;
    named[0]!.conversation_id = 'conv-generics';
    fs.writeFileSync(jsonPath, JSON.stringify(named), 'utf8');

    // Another import of the file runs to its end just before this import writes the conversation's row.
    const brain = await openBrain();
    let other: ReturnType<ChatGptImporter['import']> | undefined;
    const meanwhile = new Proxy(brain, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (property === 'run') {
          return async (...args: Parameters<Brain['run']>) => {
            if (!other && /^\s*INSERT\b[\s\S]*\bconversations\b/i.test(args[0])) {
              other = new ChatGptImporter(brain).import(jsonPath);
              await other;
            }
            return target.run(...args);
          };
        }
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });

    expect(await new ChatGptImporter(meanwhile).import(jsonPath)).toMatchObject({ imported: 0, skipped: 1, errors: [] });
    expect(await other).toMatchObject({ imported: 1, skipped: 0, errors: [] });
    const rows = await brain.all<{ id: string }>('SELECT id FROM conversations WHERE brain_id = ?', [brain.brainId]);
    expect(rows).toHaveLength(1);
    const traces = await brain.all<{ metadata: string }>('SELECT metadata FROM memory_traces WHERE brain_id = ?', [
      brain.brainId,
    ]);
    expect(traces.map((trace) => (JSON.parse(trace.metadata) as { conversation_id: string }).conversation_id)).toEqual([
      rows[0]!.id,
    ]);
  });

  it("stores a message pair once when another import stores it between this import's check for it and its write", async () => {
    const dir = tempDir();
    const jsonPath = path.join(dir, 'conversations.json');
    fs.writeFileSync(jsonPath, JSON.stringify(buildMockConversations()), 'utf8');

    // Another import of the file runs to its end just before this import writes the pair it found no duplicate of.
    const brain = await openBrain();
    let other: ReturnType<ChatGptImporter['import']> | undefined;
    const meanwhile = new Proxy(brain, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (property === 'run') {
          return async (...args: Parameters<Brain['run']>) => {
            if (!other && /^\s*INSERT\b[\s\S]*\bmemory_traces\b/i.test(args[0])) {
              other = new ChatGptImporter(brain).import(jsonPath);
              await other;
            }
            return target.run(...args);
          };
        }
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });

    expect(await new ChatGptImporter(meanwhile).import(jsonPath)).toMatchObject({ imported: 0, skipped: 1, errors: [] });
    expect(await other).toMatchObject({ imported: 1, skipped: 0, errors: [] });
    const traces = await brain.all<{ content: string }>('SELECT content FROM memory_traces WHERE brain_id = ?', [
      brain.brainId,
    ]);
    expect(traces.map((trace) => trace.content)).toEqual([
      '[user]: How do TypeScript generics work?\n[assistant]: TypeScript generics allow you to write reusable, type-safe code...',
    ]);
    expect(await brain.all('SELECT id FROM conversations WHERE brain_id = ?', [brain.brainId])).toHaveLength(1);
  });

  it('stores each pair again at each import with deduplication off', async () => {
    const dir = tempDir();
    const jsonPath = path.join(dir, 'conversations.json');
    fs.writeFileSync(jsonPath, JSON.stringify(buildMockConversations()), 'utf8');
    const brain = await openBrain();
    const importer = new ChatGptImporter(brain);
    expect(await importer.import(jsonPath, { dedup: false })).toMatchObject({ imported: 1, skipped: 0, errors: [] });
    expect(await importer.import(jsonPath, { dedup: false })).toMatchObject({ imported: 1, skipped: 0, errors: [] });
    expect(await brain.all('SELECT id FROM memory_traces WHERE brain_id = ?', [brain.brainId])).toHaveLength(2);
    expect(await brain.all('SELECT id FROM conversations WHERE brain_id = ?', [brain.brainId])).toHaveLength(1);
  });

  it('takes no row it did not name: two conversations of one title and creation time keep apart, and the rows of that title and time stay as they were', async () => {
    const dir = tempDir();
    const jsonPath = path.join(dir, 'conversations.json');
    const brain = await openBrain();
    // Two rows of the title and creation time under names the import does not give, as other conversations' rows can be.
    for (const id of ['cv_a1', 'cv_b2']) {
      await brain.run(
        'INSERT INTO conversations (brain_id, id, title, created_at, updated_at, metadata) VALUES (?, ?, ?, ?, ?, ?)',
        [brain.brainId, id, 'Same title', 1711234567000, 1711234567000, '{"source":"chatgpt_export"}'],
      );
    }
    const conversation = (exportId: string, question: string) => ({
      conversation_id: exportId,
      title: 'Same title',
      create_time: 1711234567,
      update_time: 1711234600,
      mapping: {
        [`${exportId}-q`]: {
          id: `${exportId}-q`,
          parent: null,
          children: [],
          message: { author: { role: 'user' }, content: { parts: [question] }, create_time: 1711234567 },
        },
      },
    });
    fs.writeFileSync(
      jsonPath,
      JSON.stringify([conversation('conv-x', 'First question?'), conversation('conv-y', 'Second question?')]),
      'utf8',
    );
    expect(await new ChatGptImporter(brain).import(jsonPath)).toMatchObject({ imported: 2, skipped: 0, errors: [] });

    const rows = await brain.all<{ id: string; title: string; updated_at: number; metadata: string }>(
      'SELECT id, title, updated_at, metadata FROM conversations WHERE brain_id = ? ORDER BY id',
      [brain.brainId],
    );
    expect(rows).toHaveLength(4);
    expect(
      rows
        .filter((row) => row.id === 'cv_a1' || row.id === 'cv_b2')
        .map((row) => [row.id, row.title, Number(row.updated_at), row.metadata]),
    ).toEqual([
      ['cv_a1', 'Same title', 1711234567000, '{"source":"chatgpt_export"}'],
      ['cv_b2', 'Same title', 1711234567000, '{"source":"chatgpt_export"}'],
    ]);
    const filedUnder = (
      await brain.all<{ metadata: string }>('SELECT metadata FROM memory_traces WHERE brain_id = ? ORDER BY content', [
        brain.brainId,
      ])
    ).map((trace) => (JSON.parse(trace.metadata) as { conversation_id: string }).conversation_id);
    expect(new Set(filedUnder).size).toBe(2);
    expect(filedUnder.filter((id) => id === 'cv_a1' || id === 'cv_b2')).toEqual([]);
  });

  it("finds a conversation's row in a brain a JSON export of it was imported into, whatever spacing the row's metadata holds", async () => {
    const dir = tempDir();
    const jsonPath = path.join(dir, 'conversations.json');
    const named = buildMockConversations() as Array<Record<string, unknown>>;
    named[0]!.conversation_id = 'conv-generics';
    fs.writeFileSync(jsonPath, JSON.stringify(named), 'utf8');
    const first = await openBrain();
    expect(await new ChatGptImporter(first).import(jsonPath)).toMatchObject({ imported: 1, skipped: 0, errors: [] });

    // The brain's JSON export, its conversation's metadata written again with spaces, imported into another brain.
    const payload = JSON.parse(await new JsonExporter(first).exportToString()) as {
      conversations: Array<{ metadata: string }>;
    };
    expect(payload.conversations).toHaveLength(1);
    for (const row of payload.conversations) row.metadata = JSON.stringify(JSON.parse(row.metadata), null, 2);
    const second = await openBrain();
    expect((await new JsonImporter(second).importFromString(JSON.stringify(payload))).errors).toEqual([]);

    // The conversation, renamed since, imported into that brain.
    named[0]!.title = 'Generics, renamed';
    named[0]!.update_time = 1711240000;
    fs.writeFileSync(jsonPath, JSON.stringify(named), 'utf8');
    expect(await new ChatGptImporter(second).import(jsonPath)).toMatchObject({ imported: 0, skipped: 1, errors: [] });
    const rows = await second.all<{ title: string }>('SELECT title FROM conversations WHERE brain_id = ?', [
      second.brainId,
    ]);
    expect(rows.map((row) => row.title)).toEqual(['Generics, renamed']);
  });

  it('handles empty conversations.json gracefully', async () => {
    const dir = tempDir();
    const jsonPath = path.join(dir, 'conversations.json');
    fs.writeFileSync(jsonPath, '[]', 'utf8');

    const brain = await openBrain();
    const result = await new ChatGptImporter(brain).import(jsonPath);

    expect(result.imported).toBe(0);
    expect(result.skipped).toBe(0);
    expect(result.errors).toHaveLength(0);
  });

  it('returns an error for invalid JSON file', async () => {
    const dir = tempDir();
    const jsonPath = path.join(dir, 'conversations.json');
    fs.writeFileSync(jsonPath, 'not-json', 'utf8');

    const brain = await openBrain();
    const result = await new ChatGptImporter(brain).import(jsonPath);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('returns an error when top level is not an array', async () => {
    const dir = tempDir();
    const jsonPath = path.join(dir, 'conversations.json');
    fs.writeFileSync(jsonPath, JSON.stringify({ title: 'oops' }), 'utf8');

    const brain = await openBrain();
    const result = await new ChatGptImporter(brain).import(jsonPath);
    expect(result.errors.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 10. CSV import
// ---------------------------------------------------------------------------

describe('CsvImporter', () => {
  it('imports traces from a CSV file with a content column', async () => {
    const dir = tempDir();
    const csvPath = path.join(dir, 'memories.csv');

    fs.writeFileSync(
      csvPath,
      [
        'content,type,scope,tags',
        '"Alpha note about butterflies",semantic,user,"nature|insects"',
        '"Beta note about alpacas",episodic,persona,"animals"',
      ].join('\n'),
      'utf8',
    );

    const brain = await openBrain();
    const result = await new CsvImporter(brain).import(csvPath);

    expect(result.errors).toHaveLength(0);
    expect(result.imported).toBe(2);

    const rows = await brain.all<{ content: string; type: string; scope: string; tags: string }>(
      `SELECT content, type, scope, tags
         FROM memory_traces
         ORDER BY content`,
    );

    expect(rows).toHaveLength(2);
    expect(rows[0]?.content).toBe('Alpha note about butterflies');
    expect(rows[0]?.type).toBe('semantic');
    expect(rows[0]?.scope).toBe('user');
    expect(rows[0]?.tags).toContain('nature');
  });

  it('deduplicates repeated CSV imports by content hash', async () => {
    const dir = tempDir();
    const csvPath = path.join(dir, 'dedup.csv');

    fs.writeFileSync(
      csvPath,
      [
        'content,type',
        '"Repeated fact about dark mode",semantic',
      ].join('\n'),
      'utf8',
    );

    const brain = await openBrain();
    const importer = new CsvImporter(brain);

    const first = await importer.import(csvPath);
    const second = await importer.import(csvPath);

    expect(first.imported).toBe(1);
    expect(second.skipped).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 11. Trace files read and written as data
// ---------------------------------------------------------------------------

describe('trace files read and written as data', () => {
  /** A global the block below would set if it were evaluated. */
  const EVALUATED = '__agentosTraceFrontMatterEvaluated';

  /** A front-matter block marked as JavaScript. Evaluated, it would set the global and give the type `semantic`. */
  const MARKED_BLOCK = `---js\n{ type: (globalThis.${EVALUATED} = true) && 'semantic' }\n---\n`;

  /** The columns of a trace that a Markdown file carries. */
  interface FileBackedRow {
    id: string;
    type: string;
    scope: string;
    content: string;
    strength: number;
    tags: string;
  }

  afterEach(() => {
    Reflect.deleteProperty(globalThis, EVALUATED);
  });

  it('MarkdownExporter and MarkdownImporter keep content that opens with a front-matter block', async () => {
    const dashes = '---\nA rule opens this note.\n---\nThe review moved to Thursday.';
    const marked = `${MARKED_BLOCK}The review moved to Thursday, as agreed.`;

    const source = await openBrain();
    const dashesId = await seedTrace(source, {
      id: 'mt_opens_with_dashes',
      content: dashes,
      type: 'semantic',
      scope: 'user',
      strength: 0.6,
      tags: ['notes'],
    });
    const markedId = await seedTrace(source, {
      id: 'mt_opens_with_marked_block',
      content: marked,
      type: 'episodic',
      scope: 'user',
      strength: 0.4,
      tags: ['notes'],
    });

    const outDir = tempDir();
    await new MarkdownExporter(source).export(outDir);
    expect(Reflect.get(globalThis, EVALUATED)).toBeUndefined();

    // Each file is the trace's own front matter, then the content as it was stored.
    const dashesFile = fs.readFileSync(path.join(outDir, 'user', 'semantic', `${dashesId}.md`), 'utf8');
    expect(dashesFile.startsWith(`---\nid: ${dashesId}\n`)).toBe(true);
    expect(dashesFile.endsWith(`\n---\n${dashes}\n`)).toBe(true);
    const markedFile = fs.readFileSync(path.join(outDir, 'user', 'episodic', `${markedId}.md`), 'utf8');
    expect(markedFile.startsWith(`---\nid: ${markedId}\n`)).toBe(true);
    expect(markedFile.endsWith(`\n---\n${marked}\n`)).toBe(true);

    const target = await openBrain();
    const result = await new MarkdownImporter(target).import(outDir);
    expect(Reflect.get(globalThis, EVALUATED)).toBeUndefined();
    expect(result.errors).toHaveLength(0);
    expect(result.imported).toBe(2);

    // The fields come from each trace's own front matter, and the content comes back whole.
    const rows = await target.all<FileBackedRow>(
      'SELECT id, type, scope, content, strength, tags FROM memory_traces ORDER BY id',
    );
    expect(rows).toEqual([
      { id: dashesId, type: 'semantic', scope: 'user', content: dashes, strength: 0.6, tags: '["notes"]' },
      { id: markedId, type: 'episodic', scope: 'user', content: marked, strength: 0.4, tags: '["notes"]' },
    ]);
  });

  it('MarkdownImporter evaluates no front matter marked as JavaScript, and reads no fields from it', async () => {
    const dir = tempDir();
    const noteDir = path.join(dir, 'user', 'episodic');
    fs.mkdirSync(noteDir, { recursive: true });
    fs.writeFileSync(path.join(noteDir, 'marked.md'), `${MARKED_BLOCK}The review moved to Thursday.\n`, 'utf8');

    const brain = await openBrain();
    const result = await new MarkdownImporter(brain).import(dir);
    expect(Reflect.get(globalThis, EVALUATED)).toBeUndefined();
    expect(result.errors).toHaveLength(0);
    expect(result.imported).toBe(1);

    // The block gives no fields, so the trace takes the importer's defaults and the text after the block.
    const row = await brain.get<Pick<FileBackedRow, 'type' | 'scope' | 'content' | 'strength' | 'tags'>>(
      'SELECT type, scope, content, strength, tags FROM memory_traces',
    );
    expect(row).toEqual({
      type: 'episodic',
      scope: 'user',
      content: 'The review moved to Thursday.',
      strength: 1,
      tags: '[]',
    });
  });

  it('ObsidianExporter and ObsidianImporter keep content that opens with a front-matter block', async () => {
    const marked = `${MARKED_BLOCK}The review moved to Thursday.`;

    const source = await openBrain();
    const id = await seedTrace(source, {
      id: 'mt_obsidian_marked_block',
      content: marked,
      type: 'episodic',
      scope: 'user',
      strength: 0.4,
      tags: ['notes'],
    });

    const outDir = tempDir();
    await new ObsidianExporter(source).export(outDir);
    expect(Reflect.get(globalThis, EVALUATED)).toBeUndefined();

    // The trace's own front matter, then the content as it was stored, then its tags.
    const file = fs.readFileSync(path.join(outDir, 'user', 'episodic', `${id}.md`), 'utf8');
    expect(file.startsWith(`---\nid: ${id}\n`)).toBe(true);
    expect(file.endsWith(`\n---\n${marked}\n\n#notes\n`)).toBe(true);

    const target = await openBrain();
    const result = await new ObsidianImporter(target).import(outDir);
    expect(Reflect.get(globalThis, EVALUATED)).toBeUndefined();
    expect(result.errors).toHaveLength(0);
    expect(result.imported).toBe(1);

    const rows = await target.all<FileBackedRow>(
      'SELECT id, type, scope, content, strength, tags FROM memory_traces',
    );
    expect(rows).toEqual([
      { id, type: 'episodic', scope: 'user', content: `${marked}\n\n#notes`, strength: 0.4, tags: '["notes"]' },
    ]);
  });
});
