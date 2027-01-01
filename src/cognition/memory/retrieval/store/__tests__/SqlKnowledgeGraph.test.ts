/**
 * @fileoverview Tests for SqlKnowledgeGraph — IKnowledgeGraph backed by SQLite.
 *
 * Verifies entity CRUD, relation CRUD, episodic memory operations,
 * graph traversal (BFS, shortest path, neighbourhood), entity merging,
 * memory decay, statistics, and full clear.
 *
 * @module memory/store/__tests__/SqlKnowledgeGraph.test
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Brain } from '../Brain.js';
import { SqlKnowledgeGraph } from '../SqlKnowledgeGraph.js';
import { isAdapterAlias } from '../adapterAlias.js';
import {
  activeTransactionOf,
  runWithActiveTransaction,
  trackAdapterTransactions,
} from '../adapterTransactionLock.js';
import { heldBarrier, routedAdapter, withBarrier } from '../barrierSpan.js';
import { brainTableNames } from '../brain-tables.js';
import type {
  KnowledgeSource,
  EntityType,
} from '../../graph/knowledge/IKnowledgeGraph.js';
import { EntityGraphBatchInTransactionError } from '../../graph/knowledge/EntityGraphBatchInTransactionError.js';
import {
  EntityGraphBatchInTransactionError as MemoryBarrelInTransactionError,
} from '../../../index.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Generate a unique temp file path for each test. */
function tempDbPath(): string {
  return path.join(
    os.tmpdir(),
    `agentos-test-kg-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`,
  );
}

/** Default source object used across tests. */
function defaultSource(): KnowledgeSource {
  return {
    type: 'user_input',
    timestamp: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Test state
// ---------------------------------------------------------------------------

/** Tracks brains opened during each test so afterEach can close + delete them. */
const openBrains: Array<{ brain: Brain; dbPath: string }> = [];

async function createGraph(): Promise<{ graph: SqlKnowledgeGraph; brain: Brain; dbPath: string }> {
  const dbPath = tempDbPath();
  const brain = await Brain.openSqlite(dbPath);
  openBrains.push({ brain, dbPath });
  const graph = new SqlKnowledgeGraph(brain);
  return { graph, brain, dbPath };
}

afterEach(async () => {
  while (openBrains.length > 0) {
    const entry = openBrains.pop()!;
    try {
      await entry.brain.close();
    } catch {
      // Already closed.
    }
    try {
      for (const suffix of ['', '-wal', '-shm']) {
        const p = entry.dbPath + suffix;
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    } catch {
      // Best-effort cleanup.
    }
  }
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SqlKnowledgeGraph', () => {
  // =========================================================================
  // Entity CRUD
  // =========================================================================

  describe('entity CRUD', () => {
    it('upserts a new entity with generated ID', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      const entity = await graph.upsertEntity({
        type: 'person',
        label: 'Alice',
        properties: { role: 'engineer' },
        confidence: 0.95,
        source: defaultSource(),
      });

      expect(entity.id).toBeDefined();
      expect(entity.type).toBe('person');
      expect(entity.label).toBe('Alice');
      expect(entity.properties).toEqual({ role: 'engineer' });
      expect(entity.confidence).toBe(0.95);
      expect(entity.createdAt).toBeDefined();
      expect(entity.updatedAt).toBeDefined();
    });

    it('upserts an entity with a provided ID', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      const entity = await graph.upsertEntity({
        id: 'custom-id-123',
        type: 'concept',
        label: 'TypeScript',
        properties: { paradigm: 'multi' },
        confidence: 1.0,
        source: defaultSource(),
      });

      expect(entity.id).toBe('custom-id-123');
    });

    it('updates an existing entity (upsert semantics)', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      const v1 = await graph.upsertEntity({
        id: 'update-me',
        type: 'person',
        label: 'Bob',
        properties: { age: 30 },
        confidence: 0.8,
        source: defaultSource(),
      });

      const v2 = await graph.upsertEntity({
        id: 'update-me',
        type: 'person',
        label: 'Bob Updated',
        properties: { age: 31 },
        confidence: 0.9,
        source: defaultSource(),
      });

      expect(v2.id).toBe('update-me');
      expect(v2.label).toBe('Bob Updated');
      expect(v2.properties).toEqual({ age: 31 });
      expect(v2.confidence).toBe(0.9);
      // createdAt should be preserved from v1.
      expect(v2.createdAt).toBe(v1.createdAt);
    });

    it('gets an entity by ID', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      const created = await graph.upsertEntity({
        type: 'location',
        label: 'Berlin',
        properties: { country: 'Germany' },
        confidence: 1.0,
        source: defaultSource(),
      });

      const fetched = await graph.getEntity(created.id);
      expect(fetched).toBeDefined();
      expect(fetched!.id).toBe(created.id);
      expect(fetched!.label).toBe('Berlin');
    });

    it('returns undefined for non-existent entity', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      const result = await graph.getEntity('nonexistent');
      expect(result).toBeUndefined();
    });

    it('queries entities by type', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      await graph.upsertEntity({
        type: 'person',
        label: 'Alice',
        properties: {},
        confidence: 1.0,
        source: defaultSource(),
      });
      await graph.upsertEntity({
        type: 'person',
        label: 'Bob',
        properties: {},
        confidence: 1.0,
        source: defaultSource(),
      });
      await graph.upsertEntity({
        type: 'location',
        label: 'Berlin',
        properties: {},
        confidence: 1.0,
        source: defaultSource(),
      });

      const people = await graph.queryEntities({ entityTypes: ['person'] });
      expect(people).toHaveLength(2);
      expect(people.every((e) => e.type === 'person')).toBe(true);
    });

    it('queries entities by textSearch', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      await graph.upsertEntity({
        type: 'concept',
        label: 'Machine Learning',
        properties: { field: 'AI' },
        confidence: 1.0,
        source: defaultSource(),
      });
      await graph.upsertEntity({
        type: 'concept',
        label: 'Database Systems',
        properties: { field: 'CS' },
        confidence: 1.0,
        source: defaultSource(),
      });

      // textSearch is an extension — passed as part of the options object
      const results = await graph.queryEntities({ textSearch: 'machine' } as any);
      expect(results).toHaveLength(1);
      expect(results[0].label).toBe('Machine Learning');
    });

    it('deletes an entity and its relations', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      const alice = await graph.upsertEntity({
        type: 'person',
        label: 'Alice',
        properties: {},
        confidence: 1.0,
        source: defaultSource(),
      });
      const bob = await graph.upsertEntity({
        type: 'person',
        label: 'Bob',
        properties: {},
        confidence: 1.0,
        source: defaultSource(),
      });

      await graph.upsertRelation({
        sourceId: alice.id,
        targetId: bob.id,
        type: 'knows',
        label: 'knows',
        weight: 1.0,
        bidirectional: true,
        confidence: 1.0,
        source: defaultSource(),
      });

      const deleted = await graph.deleteEntity(alice.id);
      expect(deleted).toBe(true);

      // Entity should be gone.
      expect(await graph.getEntity(alice.id)).toBeUndefined();

      // Relations involving Alice should be gone.
      const relations = await graph.getRelations(alice.id);
      expect(relations).toHaveLength(0);
    });

    it('deleteEntity returns false for non-existent entity', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      const deleted = await graph.deleteEntity('nonexistent');
      expect(deleted).toBe(false);
    });
  });

  // =========================================================================
  // Relation CRUD
  // =========================================================================

  describe('relation CRUD', () => {
    it('upserts a new relation', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      const alice = await graph.upsertEntity({
        type: 'person',
        label: 'Alice',
        properties: {},
        confidence: 1.0,
        source: defaultSource(),
      });
      const bob = await graph.upsertEntity({
        type: 'person',
        label: 'Bob',
        properties: {},
        confidence: 1.0,
        source: defaultSource(),
      });

      const relation = await graph.upsertRelation({
        sourceId: alice.id,
        targetId: bob.id,
        type: 'knows',
        label: 'knows',
        weight: 0.8,
        bidirectional: true,
        confidence: 0.9,
        source: defaultSource(),
      });

      expect(relation.id).toBeDefined();
      expect(relation.sourceId).toBe(alice.id);
      expect(relation.targetId).toBe(bob.id);
      expect(relation.type).toBe('knows');
      expect(relation.weight).toBe(0.8);
      expect(relation.bidirectional).toBe(true);
      expect(relation.confidence).toBe(0.9);
    });

    it('preserves the creation time on upsert when the adapter returns milliseconds as text', async () => {
      const { graph, brain } = await createGraph();
      await graph.initialize();
      const node = { type: 'concept' as const, properties: {}, confidence: 1, source: defaultSource() };
      const a = await graph.upsertEntity({ ...node, label: 'A' });
      const b = await graph.upsertEntity({ ...node, label: 'B' });
      const link = await graph.upsertRelation({
        sourceId: a.id, targetId: b.id, type: 'related_to', label: 'related_to',
        weight: 0.5, bidirectional: true, confidence: 1, source: defaultSource(),
      });
      const get = brain.get.bind(brain);
      vi.spyOn(brain, 'get').mockImplementationOnce(async (sql, params) => {
        const row = await get<{ created_at: number }>(sql, params);
        if (!row) throw new Error('Missing stored relation');
        return { ...row, created_at: String(row.created_at) };
      });
      const updated = await graph.upsertRelation({ ...link, weight: 0.8 });
      expect(updated.createdAt).toBe(link.createdAt);
      expect(await graph.getRelations(a.id)).toMatchObject([{ createdAt: link.createdAt, weight: 0.8 }]);
    });

    it('gets relations by entity (outgoing)', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      const a = await graph.upsertEntity({
        type: 'person', label: 'A', properties: {}, confidence: 1, source: defaultSource(),
      });
      const b = await graph.upsertEntity({
        type: 'person', label: 'B', properties: {}, confidence: 1, source: defaultSource(),
      });
      const c = await graph.upsertEntity({
        type: 'person', label: 'C', properties: {}, confidence: 1, source: defaultSource(),
      });

      await graph.upsertRelation({
        sourceId: a.id, targetId: b.id, type: 'knows', label: 'knows',
        weight: 1, bidirectional: false, confidence: 1, source: defaultSource(),
      });
      await graph.upsertRelation({
        sourceId: c.id, targetId: a.id, type: 'knows', label: 'knows',
        weight: 1, bidirectional: false, confidence: 1, source: defaultSource(),
      });

      const outgoing = await graph.getRelations(a.id, { direction: 'outgoing' });
      expect(outgoing).toHaveLength(1);
      expect(outgoing[0].targetId).toBe(b.id);
    });

    it('gets relations by entity (incoming)', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      const a = await graph.upsertEntity({
        type: 'person', label: 'A', properties: {}, confidence: 1, source: defaultSource(),
      });
      const b = await graph.upsertEntity({
        type: 'person', label: 'B', properties: {}, confidence: 1, source: defaultSource(),
      });
      const c = await graph.upsertEntity({
        type: 'person', label: 'C', properties: {}, confidence: 1, source: defaultSource(),
      });

      await graph.upsertRelation({
        sourceId: a.id, targetId: b.id, type: 'knows', label: 'knows',
        weight: 1, bidirectional: false, confidence: 1, source: defaultSource(),
      });
      await graph.upsertRelation({
        sourceId: c.id, targetId: a.id, type: 'knows', label: 'knows',
        weight: 1, bidirectional: false, confidence: 1, source: defaultSource(),
      });

      const incoming = await graph.getRelations(a.id, { direction: 'incoming' });
      expect(incoming).toHaveLength(1);
      expect(incoming[0].sourceId).toBe(c.id);
    });

    it('gets relations by entity (both directions)', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      const a = await graph.upsertEntity({
        type: 'person', label: 'A', properties: {}, confidence: 1, source: defaultSource(),
      });
      const b = await graph.upsertEntity({
        type: 'person', label: 'B', properties: {}, confidence: 1, source: defaultSource(),
      });
      const c = await graph.upsertEntity({
        type: 'person', label: 'C', properties: {}, confidence: 1, source: defaultSource(),
      });

      await graph.upsertRelation({
        sourceId: a.id, targetId: b.id, type: 'knows', label: 'knows',
        weight: 1, bidirectional: false, confidence: 1, source: defaultSource(),
      });
      await graph.upsertRelation({
        sourceId: c.id, targetId: a.id, type: 'knows', label: 'knows',
        weight: 1, bidirectional: false, confidence: 1, source: defaultSource(),
      });

      const both = await graph.getRelations(a.id, { direction: 'both' });
      expect(both).toHaveLength(2);
    });

    it('deletes a relation', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      const a = await graph.upsertEntity({
        type: 'person', label: 'A', properties: {}, confidence: 1, source: defaultSource(),
      });
      const b = await graph.upsertEntity({
        type: 'person', label: 'B', properties: {}, confidence: 1, source: defaultSource(),
      });

      const rel = await graph.upsertRelation({
        sourceId: a.id, targetId: b.id, type: 'knows', label: 'knows',
        weight: 1, bidirectional: false, confidence: 1, source: defaultSource(),
      });

      const deleted = await graph.deleteRelation(rel.id);
      expect(deleted).toBe(true);

      const remaining = await graph.getRelations(a.id);
      expect(remaining).toHaveLength(0);
    });
  });

  // =========================================================================
  // Episodic Memory
  // =========================================================================

  describe('episodic memory', () => {
    it('records and retrieves a memory', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      const mem = await graph.recordMemory({
        type: 'conversation',
        summary: 'Discussed project roadmap with Alice',
        participants: ['user-1', 'agent-1'],
        importance: 0.8,
        entityIds: [],
        occurredAt: new Date().toISOString(),
      });

      expect(mem.id).toBeDefined();
      expect(mem.type).toBe('conversation');
      expect(mem.summary).toBe('Discussed project roadmap with Alice');
      expect(mem.accessCount).toBe(0);

      const fetched = await graph.getMemory(mem.id);
      expect(fetched).toBeDefined();
      expect(fetched!.summary).toBe(mem.summary);
    });

    it('returns undefined for non-existent memory', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      const result = await graph.getMemory('nonexistent');
      expect(result).toBeUndefined();
    });

    it('queries memories by type', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      await graph.recordMemory({
        type: 'conversation',
        summary: 'Chat about ML',
        participants: ['user-1'],
        importance: 0.5,
        entityIds: [],
        occurredAt: new Date().toISOString(),
      });
      await graph.recordMemory({
        type: 'task',
        summary: 'Completed deployment',
        participants: ['user-1'],
        importance: 0.9,
        entityIds: [],
        occurredAt: new Date().toISOString(),
      });

      const convos = await graph.queryMemories({ types: ['conversation'] });
      expect(convos).toHaveLength(1);
      expect(convos[0].type).toBe('conversation');
    });

    it('queries memories by timeRange', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      const old = new Date('2024-01-01T00:00:00Z');
      const recent = new Date('2025-06-01T00:00:00Z');

      await graph.recordMemory({
        type: 'conversation',
        summary: 'Old memory',
        participants: [],
        importance: 0.5,
        entityIds: [],
        occurredAt: old.toISOString(),
      });

      // Small delay to ensure different created_at timestamps
      await graph.recordMemory({
        type: 'conversation',
        summary: 'Recent memory',
        participants: [],
        importance: 0.5,
        entityIds: [],
        occurredAt: recent.toISOString(),
      });

      const all = await graph.queryMemories({});
      expect(all.length).toBeGreaterThanOrEqual(2);
    });

    it('recalls memories by keyword and updates access count', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      await graph.recordMemory({
        type: 'conversation',
        summary: 'Discussed TypeScript migration plan',
        participants: ['user-1'],
        importance: 0.7,
        entityIds: [],
        occurredAt: new Date().toISOString(),
      });
      await graph.recordMemory({
        type: 'task',
        summary: 'Fixed Python bug',
        participants: ['user-1'],
        importance: 0.5,
        entityIds: [],
        occurredAt: new Date().toISOString(),
      });

      const results = await graph.recallMemories('TypeScript');
      expect(results).toHaveLength(1);
      expect(results[0].summary).toContain('TypeScript');
      expect(results[0].accessCount).toBe(1);

      // Recall again — access count should increment.
      const results2 = await graph.recallMemories('TypeScript');
      expect(results2[0].accessCount).toBe(2);
    });
  });

  // =========================================================================
  // Graph Traversal
  // =========================================================================

  describe('graph traversal', () => {
    /**
     * Helper: create a chain A -> B -> C -> D with directed edges.
     */
    async function createChain(graph: SqlKnowledgeGraph) {
      const entities = [];
      for (const label of ['A', 'B', 'C', 'D']) {
        const e = await graph.upsertEntity({
          id: `node-${label}`,
          type: 'concept',
          label,
          properties: {},
          confidence: 1.0,
          source: defaultSource(),
        });
        entities.push(e);
      }

      // A -> B -> C -> D
      for (let i = 0; i < entities.length - 1; i++) {
        await graph.upsertRelation({
          sourceId: entities[i].id,
          targetId: entities[i + 1].id,
          type: 'precedes',
          label: 'precedes',
          weight: 1.0,
          bidirectional: false,
          confidence: 1.0,
          source: defaultSource(),
        });
      }

      return entities;
    }

    it('traverses from A with maxDepth 2 — returns A, B, C only', async () => {
      const { graph } = await createGraph();
      await graph.initialize();
      await createChain(graph);

      const result = await graph.traverse('node-A', {
        maxDepth: 2,
        direction: 'outgoing',
      });

      expect(result.root.label).toBe('A');

      // Collect all entity labels across levels.
      const allLabels = new Set<string>();
      for (const level of result.levels) {
        for (const entity of level.entities) {
          allLabels.add(entity.label);
        }
      }

      expect(allLabels.has('A')).toBe(true);
      expect(allLabels.has('B')).toBe(true);
      expect(allLabels.has('C')).toBe(true);
      expect(allLabels.has('D')).toBe(false);
    });

    it('throws for non-existent start entity', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      await expect(graph.traverse('nonexistent')).rejects.toThrow('Entity not found');
    });
  });

  // =========================================================================
  // findPath
  // =========================================================================

  describe('findPath', () => {
    it('finds shortest path A -> B -> C -> D', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      // Create chain A -> B -> C -> D
      const entities = [];
      for (const label of ['A', 'B', 'C', 'D']) {
        const e = await graph.upsertEntity({
          id: `path-${label}`,
          type: 'concept',
          label,
          properties: {},
          confidence: 1.0,
          source: defaultSource(),
        });
        entities.push(e);
      }

      for (let i = 0; i < entities.length - 1; i++) {
        await graph.upsertRelation({
          sourceId: entities[i].id,
          targetId: entities[i + 1].id,
          type: 'precedes',
          label: 'precedes',
          weight: 1.0,
          bidirectional: false,
          confidence: 1.0,
          source: defaultSource(),
        });
      }

      const path = await graph.findPath('path-A', 'path-D');
      expect(path).not.toBeNull();
      expect(path!.length).toBe(4); // A, B, C, D
      expect(path![0].entity.label).toBe('A');
      expect(path![path!.length - 1].entity.label).toBe('D');
    });

    it('returns null when no path exists', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      await graph.upsertEntity({
        id: 'island-1',
        type: 'concept',
        label: 'Island1',
        properties: {},
        confidence: 1.0,
        source: defaultSource(),
      });
      await graph.upsertEntity({
        id: 'island-2',
        type: 'concept',
        label: 'Island2',
        properties: {},
        confidence: 1.0,
        source: defaultSource(),
      });

      const path = await graph.findPath('island-1', 'island-2');
      expect(path).toBeNull();
    });
  });

  // =========================================================================
  // getNeighborhood
  // =========================================================================

  describe('getNeighborhood', () => {
    it('returns A and C as neighbours of B at depth 1', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      // Chain: A -> B -> C -> D
      const entities = [];
      for (const label of ['A', 'B', 'C', 'D']) {
        const e = await graph.upsertEntity({
          id: `nb-${label}`,
          type: 'concept',
          label,
          properties: {},
          confidence: 1.0,
          source: defaultSource(),
        });
        entities.push(e);
      }

      for (let i = 0; i < entities.length - 1; i++) {
        await graph.upsertRelation({
          sourceId: entities[i].id,
          targetId: entities[i + 1].id,
          type: 'precedes',
          label: 'precedes',
          weight: 1.0,
          bidirectional: false,
          confidence: 1.0,
          source: defaultSource(),
        });
      }

      const { entities: neighbors, relations } = await graph.getNeighborhood('nb-B', 1);

      const labels = new Set(neighbors.map((e) => e.label));
      // B itself plus its direct neighbors A and C.
      expect(labels.has('B')).toBe(true);
      expect(labels.has('A')).toBe(true);
      expect(labels.has('C')).toBe(true);
      expect(labels.has('D')).toBe(false);

      // Relations connecting the neighbourhood.
      expect(relations.length).toBeGreaterThanOrEqual(2);
    });
  });

  // =========================================================================
  // mergeEntities
  // =========================================================================

  describe('mergeEntities', () => {
    it('merges 3 entities — edges re-linked to primary', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      const primary = await graph.upsertEntity({
        id: 'merge-primary',
        type: 'person',
        label: 'Alice (primary)',
        properties: {},
        confidence: 1.0,
        source: defaultSource(),
      });
      const dup1 = await graph.upsertEntity({
        id: 'merge-dup1',
        type: 'person',
        label: 'Alice (dup 1)',
        properties: {},
        confidence: 0.7,
        source: defaultSource(),
      });
      const dup2 = await graph.upsertEntity({
        id: 'merge-dup2',
        type: 'person',
        label: 'Alice (dup 2)',
        properties: {},
        confidence: 0.5,
        source: defaultSource(),
      });

      // External entity linked to dup1 and dup2.
      const bob = await graph.upsertEntity({
        id: 'merge-bob',
        type: 'person',
        label: 'Bob',
        properties: {},
        confidence: 1.0,
        source: defaultSource(),
      });

      await graph.upsertRelation({
        sourceId: dup1.id,
        targetId: bob.id,
        type: 'knows',
        label: 'knows',
        weight: 1.0,
        bidirectional: false,
        confidence: 1.0,
        source: defaultSource(),
      });
      await graph.upsertRelation({
        sourceId: bob.id,
        targetId: dup2.id,
        type: 'knows',
        label: 'knows',
        weight: 1.0,
        bidirectional: false,
        confidence: 1.0,
        source: defaultSource(),
      });

      const merged = await graph.mergeEntities(
        [primary.id, dup1.id, dup2.id],
        primary.id,
      );

      expect(merged.id).toBe(primary.id);

      // Duplicates should be deleted.
      expect(await graph.getEntity(dup1.id)).toBeUndefined();
      expect(await graph.getEntity(dup2.id)).toBeUndefined();

      // All edges should now point to/from primary.
      const edges = await graph.getRelations(primary.id, { direction: 'both' });
      expect(edges.length).toBeGreaterThanOrEqual(1);
      for (const edge of edges) {
        expect(
          edge.sourceId === primary.id || edge.targetId === primary.id,
        ).toBe(true);
      }
    });
  });

  // =========================================================================
  // decayMemories
  // =========================================================================

  describe('decayMemories', () => {
    it('reduces confidence of memory nodes by decay factor', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      const mem = await graph.recordMemory({
        type: 'conversation',
        summary: 'Important chat',
        participants: [],
        importance: 1.0,
        entityIds: [],
        occurredAt: new Date().toISOString(),
      });

      const decayed = await graph.decayMemories(0.5);
      expect(decayed).toBe(1);

      const fetched = await graph.getMemory(mem.id);
      expect(fetched).toBeDefined();
      expect(fetched!.importance).toBeCloseTo(0.5, 2);
    });
  });

  // =========================================================================
  // getStats
  // =========================================================================

  describe('getStats', () => {
    it('returns correct counts', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      // 2 entities (non-memory).
      const a = await graph.upsertEntity({
        type: 'person', label: 'A', properties: {}, confidence: 1, source: defaultSource(),
      });
      const b = await graph.upsertEntity({
        type: 'concept', label: 'B', properties: {}, confidence: 1, source: defaultSource(),
      });

      // 1 relation.
      await graph.upsertRelation({
        sourceId: a.id, targetId: b.id, type: 'related_to', label: 'related',
        weight: 1, bidirectional: false, confidence: 1, source: defaultSource(),
      });

      // 1 memory.
      await graph.recordMemory({
        type: 'task',
        summary: 'Did a thing',
        participants: [],
        importance: 0.7,
        entityIds: [],
        occurredAt: new Date().toISOString(),
      });

      const stats = await graph.getStats();
      expect(stats.totalEntities).toBe(2);
      expect(stats.totalRelations).toBe(1);
      expect(stats.totalMemories).toBe(1);
      expect(stats.entitiesByType['person']).toBe(1);
      expect(stats.entitiesByType['concept']).toBe(1);
      expect(stats.relationsByType['related_to']).toBe(1);
      expect(stats.oldestEntry).toBeDefined();
      expect(stats.newestEntry).toBeDefined();
    });
  });

  // =========================================================================
  // clear
  // =========================================================================

  describe('clear', () => {
    it('removes all data from knowledge_nodes and knowledge_edges', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      const a = await graph.upsertEntity({
        type: 'person', label: 'A', properties: {}, confidence: 1, source: defaultSource(),
      });
      const b = await graph.upsertEntity({
        type: 'person', label: 'B', properties: {}, confidence: 1, source: defaultSource(),
      });
      await graph.upsertRelation({
        sourceId: a.id, targetId: b.id, type: 'knows', label: 'knows',
        weight: 1, bidirectional: false, confidence: 1, source: defaultSource(),
      });
      await graph.recordMemory({
        type: 'task',
        summary: 'Something',
        participants: [],
        importance: 0.5,
        entityIds: [],
        occurredAt: new Date().toISOString(),
      });

      await graph.clear();

      const stats = await graph.getStats();
      expect(stats.totalEntities).toBe(0);
      expect(stats.totalRelations).toBe(0);
      expect(stats.totalMemories).toBe(0);
    });
  });

  // =========================================================================
  // extractFromText
  // =========================================================================

  describe('extractFromText', () => {
    it('throws with LLM requirement message', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      await expect(graph.extractFromText('Some text')).rejects.toThrow(
        'extractFromText requires an LLM',
      );
    });
  });

  // =========================================================================
  // semanticSearch (keyword fallback)
  // =========================================================================

  describe('semanticSearch', () => {
    it('finds entities by keyword in label', async () => {
      const { graph } = await createGraph();
      await graph.initialize();

      await graph.upsertEntity({
        type: 'concept',
        label: 'Quantum Computing',
        properties: { field: 'physics' },
        confidence: 1.0,
        source: defaultSource(),
      });
      await graph.upsertEntity({
        type: 'concept',
        label: 'Classical Music',
        properties: { field: 'arts' },
        confidence: 1.0,
        source: defaultSource(),
      });

      const results = await graph.semanticSearch({
        query: 'quantum',
        scope: 'entities',
      });

      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results[0].type).toBe('entity');
      expect((results[0].item as any).label).toBe('Quantum Computing');
    });
  });

  // =========================================================================
  // upsertEntityGraphBatch
  // =========================================================================

  describe('upsertEntityGraphBatch', () => {
    it('inserts entities and relations in a single transaction with zero SELECT roundtrips', async () => {
      const { graph, brain } = await createGraph();
      await graph.initialize();

      const txSpy = vi.spyOn(brain, 'transaction');
      const getSpy = vi.spyOn(brain, 'get');
      const src = defaultSource();

      await graph.upsertEntityGraphBatch(
        [
          {
            id: 'aurora-project',
            type: 'concept',
            label: 'Aurora Project',
            properties: { domain: 'space' },
            embedding: [0.5, 0.25, -0.75, 1],
            confidence: 0.9,
            source: src,
            ownerId: 'owner-1',
            tags: ['alpha', 'core'],
            metadata: { origin: 'batch' },
          },
          {
            id: 'zephyr-engine',
            type: 'concept',
            label: 'Zephyr Engine',
            properties: {},
            confidence: 1,
            source: src,
          },
        ],
        [
          {
            id: 'co:user:u1:t1:aurora-project:zephyr-engine',
            sourceId: 'aurora-project',
            targetId: 'zephyr-engine',
            type: 'related_to',
            label: 'co_occurs',
            weight: 0.85,
            bidirectional: true,
            confidence: 0.95,
            source: src,
            properties: { traceId: 't1', scopeKey: 'user:u1' },
            validFrom: '2026-01-01T00:00:00.000Z',
            validTo: '2027-01-01T00:00:00.000Z',
          },
        ],
      );

      expect(txSpy).toHaveBeenCalledTimes(1);
      expect(getSpy).not.toHaveBeenCalled();

      txSpy.mockRestore();
      getSpy.mockRestore();

      const aurora = await graph.getEntity('aurora-project');
      expect(aurora).toBeDefined();
      expect(aurora!.type).toBe('concept');
      expect(aurora!.label).toBe('Aurora Project');
      expect(aurora!.properties).toEqual({ domain: 'space' });
      expect(aurora!.embedding).toEqual([0.5, 0.25, -0.75, 1]);
      expect(aurora!.confidence).toBe(0.9);
      expect(aurora!.ownerId).toBe('owner-1');
      expect(aurora!.tags).toEqual(['alpha', 'core']);
      expect(aurora!.metadata).toEqual({ origin: 'batch' });
      expect(aurora!.source).toEqual(src);
      expect(aurora!.createdAt).toBeDefined();
      expect(aurora!.updatedAt).toBeDefined();

      const rels = await graph.getRelations('aurora-project', { direction: 'both', types: ['related_to'] });
      expect(rels).toHaveLength(1);
      expect(rels[0]).toMatchObject({
        id: 'co:user:u1:t1:aurora-project:zephyr-engine',
        sourceId: 'aurora-project',
        targetId: 'zephyr-engine',
        type: 'related_to',
        label: 'co_occurs',
        weight: 0.85,
        bidirectional: true,
        confidence: 0.95,
        source: src,
        properties: { traceId: 't1', scopeKey: 'user:u1' },
        validFrom: '2026-01-01T00:00:00.000Z',
        validTo: '2027-01-01T00:00:00.000Z',
      });
    });

    it('preserves createdAt while updating mutable fields on re-upsert', async () => {
      const { graph } = await createGraph();
      await graph.initialize();
      const src1 = defaultSource();

      await graph.upsertEntityGraphBatch(
        [
          { id: 'e-1', type: 'concept', label: 'Alpha v1', properties: { rev: 1 }, confidence: 0.7, source: src1 },
          { id: 'e-2', type: 'concept', label: 'Beta v1', properties: {}, confidence: 0.7, source: src1 },
        ],
        [
          {
            id: 'r-1',
            sourceId: 'e-1',
            targetId: 'e-2',
            type: 'related_to',
            label: 'co_occurs',
            weight: 0.5,
            bidirectional: true,
            confidence: 0.8,
            source: src1,
            properties: { traceId: 't1', scopeKey: 'user:u1' },
          },
        ],
      );

      const entityV1 = await graph.getEntity('e-1');
      const [relV1] = await graph.getRelations('e-1');
      expect(entityV1).toBeDefined();
      expect(relV1).toBeDefined();

      await new Promise((resolve) => setTimeout(resolve, 15));

      const src2 = defaultSource();
      await graph.upsertEntityGraphBatch(
        [
          { id: 'e-1', type: 'concept', label: 'Alpha v2', properties: { rev: 2 }, confidence: 0.95, source: src2 },
          { id: 'e-2', type: 'concept', label: 'Beta v2', properties: {}, confidence: 0.95, source: src2 },
        ],
        [
          {
            id: 'r-1',
            sourceId: 'e-1',
            targetId: 'e-2',
            type: 'related_to',
            label: 'co_occurs',
            weight: 1.0,
            bidirectional: true,
            confidence: 1.0,
            source: src2,
            properties: { traceId: 't1', scopeKey: 'user:u1', refreshed: true },
          },
        ],
      );

      const entityV2 = await graph.getEntity('e-1');
      const [relV2] = await graph.getRelations('e-1');
      expect(entityV2!.createdAt).toBe(entityV1!.createdAt);
      expect(entityV2!.updatedAt).not.toBe(entityV1!.updatedAt);
      expect(entityV2!.label).toBe('Alpha v2');
      expect(entityV2!.properties).toEqual({ rev: 2 });
      expect(entityV2!.confidence).toBe(0.95);

      expect(relV2.createdAt).toBe(relV1.createdAt);
      expect(relV2.weight).toBe(1.0);
      expect(relV2.properties).toEqual({ traceId: 't1', scopeKey: 'user:u1', refreshed: true });
    });

    it('chunks batches with > 100 relations into multiple SQL statements inside one transaction', async () => {
      const { graph, brain } = await createGraph();
      await graph.initialize();
      const src = defaultSource();

      // 16 entities produce 16 * 15 / 2 = 120 relations (120 * 9 = 1,080 params > SQLite's 999 limit if unchunked).
      const entities = Array.from({ length: 16 }, (_, idx) => ({
        id: `ent-${String(idx).padStart(2, '0')}`,
        type: 'concept' as const,
        label: `Entity ${idx}`,
        properties: {},
        confidence: 1,
        source: src,
      }));
      const relations = [];
      for (let i = 0; i < entities.length; i++) {
        for (let j = i + 1; j < entities.length; j++) {
          relations.push({
            id: `co:user:u1:t-big:${entities[i].id}:${entities[j].id}`,
            sourceId: entities[i].id,
            targetId: entities[j].id,
            type: 'related_to' as const,
            label: 'co_occurs',
            weight: 1,
            bidirectional: true,
            confidence: 1,
            source: src,
            properties: { traceId: 't-big', scopeKey: 'user:u1' },
          });
        }
      }
      expect(relations).toHaveLength(120);

      const txSpy = vi.spyOn(brain, 'transaction');
      await graph.upsertEntityGraphBatch(entities, relations);
      expect(txSpy).toHaveBeenCalledTimes(1);
      txSpy.mockRestore();

      const stats = await graph.getStats();
      expect(stats.totalEntities).toBe(16);
      expect(stats.totalRelations).toBe(120);

      const firstEdges = await graph.getRelations('ent-00', { direction: 'both', types: ['related_to'] });
      expect(firstEdges).toHaveLength(15);
    });

    it('collapses duplicate entity and relation IDs within one batch (last-write-wins)', async () => {
      const { graph } = await createGraph();
      await graph.initialize();
      const src = defaultSource();

      await graph.upsertEntityGraphBatch(
        [
          { id: 'dup-a', type: 'concept', label: 'First A', properties: {}, confidence: 0.5, source: src },
          { id: 'dup-a', type: 'concept', label: 'Second A', properties: { latest: true }, confidence: 0.9, source: src },
          { id: 'dup-b', type: 'concept', label: 'Entity B', properties: {}, confidence: 1, source: src },
        ],
        [
          {
            id: 'dup-rel',
            sourceId: 'dup-a',
            targetId: 'dup-b',
            type: 'related_to',
            label: 'co_occurs',
            weight: 0.3,
            bidirectional: true,
            confidence: 0.5,
            source: src,
          },
          {
            id: 'dup-rel',
            sourceId: 'dup-a',
            targetId: 'dup-b',
            type: 'related_to',
            label: 'co_occurs',
            weight: 0.95,
            bidirectional: true,
            confidence: 1,
            source: src,
          },
        ],
      );

      const entityA = await graph.getEntity('dup-a');
      expect(entityA!.label).toBe('Second A');
      expect(entityA!.properties).toEqual({ latest: true });

      const rels = await graph.getRelations('dup-a');
      expect(rels).toHaveLength(1);
      expect(rels[0].weight).toBe(0.95);
    });

    it('treats empty entities and relations as a no-op without opening a transaction', async () => {
      const { graph, brain } = await createGraph();
      await graph.initialize();

      const txSpy = vi.spyOn(brain, 'transaction');
      await graph.upsertEntityGraphBatch([], []);
      expect(txSpy).not.toHaveBeenCalled();
      txSpy.mockRestore();
    });

    it('reuses an active outer Brain.transaction() without deadlocking on SQLite', async () => {
      const { graph, brain } = await createGraph();
      await graph.initialize();
      const src = defaultSource();

      await brain.transaction(async () => {
        await graph.upsertEntityGraphBatch(
          [
            { id: 'nested-a', type: 'concept', label: 'Nested A', properties: {}, confidence: 1, source: src },
            { id: 'nested-b', type: 'concept', label: 'Nested B', properties: {}, confidence: 1, source: src },
          ],
          [
            {
              id: 'co:user:u1:t-nested:nested-a:nested-b',
              sourceId: 'nested-a',
              targetId: 'nested-b',
              type: 'related_to',
              label: 'co_occurs',
              weight: 1,
              bidirectional: true,
              confidence: 1,
              source: src,
              properties: { traceId: 't-nested', scopeKey: 'user:u1' },
            },
          ],
        );
      });

      expect((await graph.getEntity('nested-a'))?.label).toBe('Nested A');
      expect(await graph.getRelations('nested-a')).toHaveLength(1);
    });

    it('rolls back partial SQLite batch writes via savepoint inside an outer Brain.transaction() while keeping outer work', async () => {
      const { graph, brain } = await createGraph();
      await graph.initialize();
      const src = defaultSource();

      await brain.transaction(async (trx) => {
        // Unrelated outer transaction work that must survive the caught batch failure.
        await trx.run(
          `INSERT INTO ${brain.tables.brain_meta} (brain_id, key, value) VALUES (?, ?, ?)
           ON CONFLICT (brain_id, key) DO UPDATE SET value = excluded.value`,
          [brain.brainId, 'outer_work', 'kept'],
        );

        // Batch writes valid entities first, then fails FK on a relation pointing at a missing target.
        // Without a SQLite savepoint, the 2 entities would remain committed when the outer tx commits.
        await expect(
          graph.upsertEntityGraphBatch(
            [
              { id: 'sp-node-1', type: 'concept', label: 'Node 1', properties: {}, confidence: 1, source: src },
              { id: 'sp-node-2', type: 'concept', label: 'Node 2', properties: {}, confidence: 1, source: src },
            ],
            [
              {
                id: 'sp-bad-edge',
                sourceId: 'sp-node-1',
                targetId: 'nonexistent-target',
                type: 'related_to',
                label: 'co_occurs',
                weight: 1,
                bidirectional: true,
                confidence: 1,
                source: src,
              },
            ],
          ),
        ).rejects.toThrow(/FOREIGN KEY|constraint/i);

        // Sibling concurrent batches on the same outer tx serialize their savepoint lifecycles cleanly.
        const [okResult, failResult] = await Promise.allSettled([
          graph.upsertEntityGraphBatch(
            [
              { id: 'sib-a', type: 'concept', label: 'Sibling A', properties: {}, confidence: 1, source: src },
              { id: 'sib-b', type: 'concept', label: 'Sibling B', properties: {}, confidence: 1, source: src },
            ],
            [
              {
                id: 'sib-rel',
                sourceId: 'sib-a',
                targetId: 'sib-b',
                type: 'related_to',
                label: 'co_occurs',
                weight: 1,
                bidirectional: true,
                confidence: 1,
                source: src,
              },
            ],
          ),
          graph.upsertEntityGraphBatch(
            [{ id: 'sib-fail-node', type: 'concept', label: 'Fail Node', properties: {}, confidence: 1, source: src }],
            [
              {
                id: 'sib-fail-rel',
                sourceId: 'sib-fail-node',
                targetId: 'missing-sibling-target',
                type: 'related_to',
                label: 'co_occurs',
                weight: 1,
                bidirectional: true,
                confidence: 1,
                source: src,
              },
            ],
          ),
        ]);
        expect(okResult.status).toBe('fulfilled');
        expect(failResult.status).toBe('rejected');
      });

      // Outer work and the succeeding sibling batch committed; failed batches left zero partial rows.
      const meta = await brain.get<{ value: string }>(
        `SELECT value FROM ${brain.tables.brain_meta} WHERE brain_id = ? AND key = ?`,
        [brain.brainId, 'outer_work'],
      );
      expect(meta?.value).toBe('kept');
      expect(await graph.getEntity('sp-node-1')).toBeUndefined();
      expect(await graph.getEntity('sp-node-2')).toBeUndefined();
      expect(await graph.getEntity('sib-fail-node')).toBeUndefined();
      expect((await graph.getEntity('sib-a'))?.label).toBe('Sibling A');
      expect(await graph.getRelations('sib-a')).toHaveLength(1);
    });

    it('preserves concurrent direct writes on the outer Brain.transaction() handle when a batch savepoint rolls back', async () => {
      const { graph, brain } = await createGraph();
      await graph.initialize();
      const src = defaultSource();

      await brain.transaction(async (trx) => {
        // Order A: direct write starts first; failing batch starts while the direct write is in flight.
        const directBefore = trx.run(
          `INSERT INTO ${brain.tables.brain_meta} (brain_id, key, value) VALUES (?, ?, ?)
           ON CONFLICT (brain_id, key) DO UPDATE SET value = excluded.value`,
          [brain.brainId, 'direct_before', 'survived'],
        );
        const failAfterDirect = graph.upsertEntityGraphBatch(
          [{ id: 'race-node-1', type: 'concept', label: 'Race 1', properties: {}, confidence: 1, source: src }],
          [
            {
              id: 'race-bad-edge-1',
              sourceId: 'race-node-1',
              targetId: 'missing-race-target-1',
              type: 'related_to',
              label: 'co_occurs',
              weight: 1,
              bidirectional: true,
              confidence: 1,
              source: src,
            },
          ],
        );
        const [resBefore, resFail1] = await Promise.allSettled([directBefore, failAfterDirect]);
        expect(resBefore.status).toBe('fulfilled');
        expect(resFail1.status).toBe('rejected');

        // Order B: failing batch opens its SAVEPOINT first (advance a microtask so SAVEPOINT is active),
        // then a direct write on `trx` starts while the savepoint is open before the FK failure rolls it back.
        const failBeforeDirect = graph.upsertEntityGraphBatch(
          [{ id: 'race-node-2', type: 'concept', label: 'Race 2', properties: {}, confidence: 1, source: src }],
          [
            {
              id: 'race-bad-edge-2',
              sourceId: 'race-node-2',
              targetId: 'missing-race-target-2',
              type: 'related_to',
              label: 'co_occurs',
              weight: 1,
              bidirectional: true,
              confidence: 1,
              source: src,
            },
          ],
        );
        await Promise.resolve();
        const directDuring = trx.run(
          `INSERT INTO ${brain.tables.brain_meta} (brain_id, key, value) VALUES (?, ?, ?)
           ON CONFLICT (brain_id, key) DO UPDATE SET value = excluded.value`,
          [brain.brainId, 'direct_during', 'survived'],
        );
        const [resFail2, resDuring] = await Promise.allSettled([failBeforeDirect, directDuring]);
        expect(resFail2.status).toBe('rejected');
        expect(resDuring.status).toBe('fulfilled');
      });

      // Both direct writes must be committed; neither rolled-back batch may leave partial nodes.
      const beforeRow = await brain.get<{ value: string }>(
        `SELECT value FROM ${brain.tables.brain_meta} WHERE brain_id = ? AND key = ?`,
        [brain.brainId, 'direct_before'],
      );
      const duringRow = await brain.get<{ value: string }>(
        `SELECT value FROM ${brain.tables.brain_meta} WHERE brain_id = ? AND key = ?`,
        [brain.brainId, 'direct_during'],
      );
      expect(beforeRow?.value).toBe('survived');
      expect(duringRow?.value).toBe('survived');
      expect(await graph.getEntity('race-node-1')).toBeUndefined();
      expect(await graph.getEntity('race-node-2')).toBeUndefined();
    });

    it('keeps a Brain.run write made while a batch savepoint is open when that savepoint rolls back', async () => {
      const { graph, brain } = await createGraph();
      await graph.initialize();
      const src = defaultSource();

      // Hold the batch right after its SAVEPOINT so a write through Brain.run (as MemoryStore.store writes its
      // durable trace row) is sent while the savepoint is open, from the transaction's own async context.
      let markSavepointOpen!: () => void;
      const savepointOpen = new Promise<void>((resolve) => {
        markSavepointOpen = resolve;
      });
      let releaseBatch!: () => void;
      const batchReleased = new Promise<void>((resolve) => {
        releaseBatch = resolve;
      });

      await brain.transaction(async () => {
        const activeTrx = activeTransactionOf(brain.adapter)!;
        const origTrxRun = activeTrx.run.bind(activeTrx);
        const trxRunSpy = vi.spyOn(activeTrx, 'run').mockImplementation(async (sql, params) => {
          const result = await origTrxRun(sql, params);
          if (/^SAVEPOINT agentos_sp_\d+$/.test(sql)) {
            markSavepointOpen();
            await batchReleased;
          }
          return result;
        });
        try {
          const failingBatch = graph.upsertEntityGraphBatch(
            [{ id: 'held-node', type: 'concept', label: 'Held', properties: {}, confidence: 1, source: src }],
            [
              {
                id: 'held-bad-edge',
                sourceId: 'held-node',
                targetId: 'missing-held-target',
                type: 'related_to',
                label: 'co_occurs',
                weight: 1,
                bidirectional: true,
                confidence: 1,
                source: src,
              },
            ],
          );
          await savepointOpen;
          const sideWrite = brain.run(
            `INSERT INTO ${brain.tables.brain_meta} (brain_id, key, value) VALUES (?, ?, ?)
             ON CONFLICT (brain_id, key) DO UPDATE SET value = excluded.value`,
            [brain.brainId, 'side_write', 'kept'],
          );
          // Give a write that does not wait for the savepoint the time to reach SQLite while it is open.
          await new Promise<void>((resolve) => setTimeout(resolve, 25));
          releaseBatch();
          await expect(failingBatch).rejects.toThrow(/FOREIGN KEY|constraint/i);
          await sideWrite;
        } finally {
          trxRunSpy.mockRestore();
        }
      });

      const sideRow = await brain.get<{ value: string }>(
        `SELECT value FROM ${brain.tables.brain_meta} WHERE brain_id = ? AND key = ?`,
        [brain.brainId, 'side_write'],
      );
      expect(sideRow?.value).toBe('kept');
      expect(await graph.getEntity('held-node')).toBeUndefined();
    });

    it('does not deadlock on sql.js inside a transaction the host opened on the adapter', async () => {
      const dbPath = tempDbPath();
      const brain = await Brain.openSqlite(dbPath, { brainId: 'sqljs-host-tx', priority: ['sqljs'] });
      openBrains.push({ brain, dbPath });
      expect(brain.adapter.kind).toBe('sqljs');
      const graph = new SqlKnowledgeGraph(brain);
      await graph.initialize();
      const src = defaultSource();

      // The host opens the transaction on the adapter itself, so no Brain.transaction() is active: the batch must not
      // queue a transaction of its own behind the one it runs inside.
      const hostWrite = brain.adapter.transaction(async () => {
        await graph.upsertEntityGraphBatch(
          [
            { id: 'host-a', type: 'concept', label: 'Host A', properties: {}, confidence: 1, source: src },
            { id: 'host-b', type: 'concept', label: 'Host B', properties: {}, confidence: 1, source: src },
          ],
          [
            {
              id: 'co:user:u1:t-host:host-a:host-b',
              sourceId: 'host-a',
              targetId: 'host-b',
              type: 'related_to',
              label: 'co_occurs',
              weight: 1,
              bidirectional: true,
              confidence: 1,
              source: src,
              properties: { traceId: 't-host', scopeKey: 'user:u1' },
            },
          ],
        );
      });
      const outcome = await Promise.race([
        hostWrite.then(() => 'committed'),
        new Promise<string>((resolve) => setTimeout(() => resolve('deadlocked'), 2_000)),
      ]);
      expect(outcome).toBe('committed');
      expect((await graph.getEntity('host-a'))?.label).toBe('Host A');
      expect(await graph.getRelations('host-a')).toHaveLength(1);
    });

    it('rejects with EntityGraphBatchInTransactionError when a PostgreSQL batch fails inside the caller transaction', async () => {
      const executed: string[] = [];
      const physicalAdapter: any = {
        kind: 'postgres',
        run: vi.fn(async (sql: string) => {
          executed.push(`pool: ${sql}`);
          return { changes: 1 };
        }),
        transaction: vi.fn(async (fn: (trx: any) => Promise<any>) => fn(physicalAdapter)),
      };
      const view = routedAdapter(physicalAdapter);
      const mockBrain = {
        brainId: 'pg-brain',
        tables: brainTableNames(),
        adapter: view,
        features: {
          dialect: { name: 'postgres' },
          blobCodec: { encode: (v: number[]) => Buffer.from(new Float32Array(v).buffer) },
        },
        transaction: vi.fn(async (fn: (trx: any) => Promise<any>) => view.transaction(fn)),
      } as unknown as Brain;
      const pgGraph = new SqlKnowledgeGraph(mockBrain);
      const src = defaultSource();
      const callerTrx: any = {
        kind: 'postgres',
        run: vi.fn(async (sql: string) => {
          executed.push(`caller: ${sql}`);
          if (sql.includes('INSERT INTO') && sql.includes('knowledge_nodes')) {
            throw new Error('canceling statement due to lock timeout');
          }
          return { changes: 1 };
        }),
      };

      let failure: unknown;
      await runWithActiveTransaction(view, callerTrx, async (trx) => {
        try {
          await pgGraph.upsertEntityGraphBatch(
            [{ id: 'pg-locked', type: 'concept', label: 'PG Locked', properties: {}, confidence: 1, source: src }],
            [],
          );
        } catch (error) {
          failure = error;
        }
        // The caller's transaction stays usable after the batch rolled back to its savepoint.
        await trx.run('INSERT INTO caller_work (id) VALUES (1)');
      });

      expect(failure).toBeInstanceOf(EntityGraphBatchInTransactionError);
      const inTxErr = failure as EntityGraphBatchInTransactionError;
      expect(inTxErr.recovered).toBe(true);
      expect(inTxErr.recoveryError).toBeUndefined();
      expect(inTxErr.cause).toBeInstanceOf(Error);
      expect(inTxErr.message).toContain('lock timeout');
      expect(executed.some((sql) => sql.startsWith('pool:'))).toBe(false);
      expect(executed[0]).toMatch(/^caller: SAVEPOINT agentos_sp_\d+$/);
      expect(executed[2]).toMatch(/^caller: ROLLBACK TO SAVEPOINT agentos_sp_\d+$/);
      expect(executed[3]).toMatch(/^caller: RELEASE SAVEPOINT agentos_sp_\d+$/);
      expect(executed[4]).toBe('caller: INSERT INTO caller_work (id) VALUES (1)');
    });

    it('refuses a Brain.run write queued behind a SQLite savepoint when the outer transaction rejects', async () => {
      const { graph, brain } = await createGraph();
      await graph.initialize();
      const src = defaultSource();

      let markSavepointOpen!: () => void;
      const savepointOpen = new Promise<void>((resolve) => {
        markSavepointOpen = resolve;
      });
      let releaseBatch!: () => void;
      const batchReleased = new Promise<void>((resolve) => {
        releaseBatch = resolve;
      });
      let sideWriteReachedAdapter = false;
      const rawAdapterRun = brain.adapter.run.bind(brain.adapter);
      const adapterRunSpy = vi.spyOn(brain.adapter, 'run').mockImplementation(async (sql, params) => {
        if (Array.isArray(params) && (params as readonly unknown[]).includes('aborted_side_write')) {
          sideWriteReachedAdapter = true;
        }
        const result = await rawAdapterRun(sql, params);
        if (/^SAVEPOINT agentos_sp_\d+$/.test(sql)) {
          markSavepointOpen();
          await batchReleased;
        }
        return result;
      });

      let markQueued!: () => void;
      const sideWriteQueued = new Promise<void>((resolve) => {
        markQueued = resolve;
      });
      let queuedSideWrite!: Promise<unknown>;
      let pendingBatch!: Promise<void>;
      let restoreExtraTrxSpy: (() => void) | undefined;
      try {
        const txPromise = brain.transaction(async () => {
          const activeTrx = activeTransactionOf(brain.adapter)!;
          if (activeTrx !== brain.adapter) {
            const origTrxRun = activeTrx.run.bind(activeTrx);
            const spy = vi.spyOn(activeTrx, 'run').mockImplementation(async (sql, params) => {
              const result = await origTrxRun(sql, params);
              if (/^SAVEPOINT agentos_sp_\d+$/.test(sql)) {
                markSavepointOpen();
                await batchReleased;
              }
              return result;
            });
            restoreExtraTrxSpy = () => spy.mockRestore();
          }
          pendingBatch = graph.upsertEntityGraphBatch(
            [{ id: 'abort-sp-node', type: 'concept', label: 'Abort SP', properties: {}, confidence: 1, source: src }],
            [],
          );
          await savepointOpen;
          // Queue a Brain.run write behind the held savepoint, then reject the outer transaction.
          queuedSideWrite = brain.run(
            `INSERT INTO ${brain.tables.brain_meta} (brain_id, key, value) VALUES (?, ?, ?)
             ON CONFLICT (brain_id, key) DO UPDATE SET value = excluded.value`,
            [brain.brainId, 'aborted_side_write', 'should-not-run'],
          );
          // Attach rejection handler immediately so Node does not emit an unhandledRejection.
          queuedSideWrite.catch(() => undefined);
          markQueued();
          throw new Error('abort-outer-tx');
        });
        txPromise.catch(() => undefined);

        await sideWriteQueued;
        // Allow the thrown error to unwind into runWithActiveTransaction's finally block (session.closed = true).
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        releaseBatch();

        await expect(txPromise).rejects.toThrow('abort-outer-tx');
        await expect(queuedSideWrite).rejects.toThrow(/has settled|refused/i);
        await pendingBatch.catch(() => undefined);
      } finally {
        restoreExtraTrxSpy?.();
        adapterRunSpy.mockRestore();
      }

      expect(sideWriteReachedAdapter).toBe(false);
      const sideRow = await brain.get<{ value: string }>(
        `SELECT value FROM ${brain.tables.brain_meta} WHERE brain_id = ? AND key = ?`,
        [brain.brainId, 'aborted_side_write'],
      );
      expect(sideRow).toBeNull();
    });

    it('marks EntityGraphBatchInTransactionError as unrecovered when SAVEPOINT creation or ROLLBACK TO SAVEPOINT fails on PostgreSQL', async () => {
      const makePgGraph = () => {
        const poolCalls: string[] = [];
        const physicalAdapter: any = {
          kind: 'postgres',
          run: vi.fn(async (sql: string) => {
            poolCalls.push(sql);
            return { changes: 1 };
          }),
          transaction: vi.fn(async (fn: (trx: any) => Promise<any>) => fn(physicalAdapter)),
        };
        const view = routedAdapter(physicalAdapter);
        const mockBrain = {
          brainId: 'pg-unrecovered',
          tables: brainTableNames(),
          adapter: view,
          features: {
            dialect: { name: 'postgres' },
            blobCodec: { encode: (v: number[]) => Buffer.from(new Float32Array(v).buffer) },
          },
          transaction: vi.fn(async (fn: (trx: any) => Promise<any>) => view.transaction(fn)),
        } as unknown as Brain;
        return { pgGraph: new SqlKnowledgeGraph(mockBrain), view, poolCalls };
      };
      const src = defaultSource();

      // Case 1: SAVEPOINT creation itself fails (e.g. outer transaction is already in 25P02 aborted state).
      const spFail = makePgGraph();
      const spError = new Error('current transaction is aborted, commands ignored until end of transaction block');
      const spFailTrx: any = {
        kind: 'postgres',
        run: vi.fn(async (sql: string) => {
          if (sql.startsWith('SAVEPOINT ')) throw spError;
          return { changes: 1 };
        }),
      };
      let spFailure: unknown;
      await runWithActiveTransaction(spFail.view, spFailTrx, async () => {
        try {
          await spFail.pgGraph.upsertEntityGraphBatch(
            [{ id: 'pg-sp-create-fail', type: 'concept', label: 'SP Fail', properties: {}, confidence: 1, source: src }],
            [],
          );
        } catch (error) {
          spFailure = error;
        }
      });
      expect(spFailure).toBeInstanceOf(EntityGraphBatchInTransactionError);
      const spInTx = spFailure as EntityGraphBatchInTransactionError;
      expect(spInTx.recovered).toBe(false);
      expect(spInTx.cause).toBe(spError);
      expect(spInTx.recoveryError).toBe(spError);
      expect(spFail.poolCalls).toHaveLength(0);

      // Case 2: INSERT fails and ROLLBACK TO SAVEPOINT also fails.
      const rbFail = makePgGraph();
      const insertError = new Error('canceling statement due to lock timeout');
      const rollbackError = new Error('connection terminated unexpectedly');
      const rbFailTrx: any = {
        kind: 'postgres',
        run: vi.fn(async (sql: string) => {
          if (sql.includes('INSERT INTO')) throw insertError;
          if (sql.startsWith('ROLLBACK TO SAVEPOINT ')) throw rollbackError;
          return { changes: 1 };
        }),
      };
      let rbFailure: unknown;
      await runWithActiveTransaction(rbFail.view, rbFailTrx, async () => {
        try {
          await rbFail.pgGraph.upsertEntityGraphBatch(
            [{ id: 'pg-rb-fail', type: 'concept', label: 'RB Fail', properties: {}, confidence: 1, source: src }],
            [],
          );
        } catch (error) {
          rbFailure = error;
        }
      });
      expect(rbFailure).toBeInstanceOf(EntityGraphBatchInTransactionError);
      const rbInTx = rbFailure as EntityGraphBatchInTransactionError;
      expect(rbInTx.recovered).toBe(false);
      expect(rbInTx.cause).toBe(insertError);
      expect(rbInTx.recoveryError).toBe(rollbackError);
      expect(rbFail.poolCalls).toHaveLength(0);
    });

    it('throws EntityGraphBatchInTransactionError with accurate recovery state and poisons holder on failed rollback inside a PostgreSQL write-barrier holder', async () => {
      const makeBarrierGraph = (failRollback: boolean) => {
        const insertError = new Error('canceling statement due to lock timeout');
        const rollbackError = new Error('connection closed during barrier rollback');
        const committedRows: string[] = [];
        const pendingRows: string[] = [];
        const savepointLengths = new Map<string, number>();
        let rolledBack = false;
        const barrierHandle: any = {
          kind: 'postgres',
          exec: vi.fn(async (sql: string) => {
            if (sql.startsWith('SAVEPOINT ')) {
              savepointLengths.set(sql.slice('SAVEPOINT '.length), pendingRows.length);
              return;
            }
            if (sql.startsWith('ROLLBACK TO SAVEPOINT ')) {
              if (failRollback) {
                throw rollbackError;
              }
              const spName = sql.slice('ROLLBACK TO SAVEPOINT '.length);
              const savedLen = savepointLengths.get(spName);
              if (savedLen !== undefined) {
                pendingRows.length = savedLen;
              }
              return;
            }
            if (sql.startsWith('RELEASE SAVEPOINT ')) {
              savepointLengths.delete(sql.slice('RELEASE SAVEPOINT '.length));
            }
          }),
          run: vi.fn(async (sql: string, params?: unknown[]) => {
            if (sql.includes('INSERT INTO') && sql.includes('knowledge_nodes')) {
              if (Array.isArray(params) && params.includes('pg-b-first')) {
                pendingRows.push('pg-b-first');
                return { changes: 1 };
              }
              if (Array.isArray(params) && params.includes('pg-b-ok-partial')) {
                pendingRows.push('pg-b-ok-partial');
                return { changes: 1 };
              }
              if (Array.isArray(params) && params.includes('pg-b-bad-partial')) {
                pendingRows.push('pg-b-bad-partial');
                return { changes: 1 };
              }
              throw insertError;
            }
            if (sql.includes('INSERT INTO') && sql.includes('knowledge_edges')) {
              throw insertError;
            }
            if (sql.includes('INSERT INTO after_ok')) {
              pendingRows.push('after_ok');
            }
            return { changes: 1 };
          }),
          get: vi.fn(async () => ({ schema: 'public', made: true, id: 1 })),
        };
        const physicalAdapter: any = {
          kind: 'postgres',
          exec: vi.fn(async () => undefined),
          run: vi.fn(async () => ({ changes: 1 })),
          get: vi.fn(async () => ({ schema: 'public', made: true, id: 1 })),
          transaction: vi.fn(async (fn: (trx: any) => Promise<any>) => {
            try {
              const result = await fn(barrierHandle);
              committedRows.push(...pendingRows.splice(0));
              return result;
            } catch (err) {
              pendingRows.length = 0;
              rolledBack = true;
              throw err;
            }
          }),
        };
        const view = routedAdapter(physicalAdapter);
        const mockBrain = {
          brainId: 'pg-barrier-err',
          tables: brainTableNames(),
          adapter: view,
          features: {
            dialect: { name: 'postgres' },
            blobCodec: { encode: (v: number[]) => Buffer.from(new Float32Array(v).buffer) },
          },
          transaction: vi.fn(async (fn: (trx: any) => Promise<any>) => view.transaction(fn)),
        } as unknown as Brain;
        return {
          pgGraph: new SqlKnowledgeGraph(mockBrain),
          view,
          insertError,
          rollbackError,
          committedRows,
          isRolledBack: () => rolledBack,
        };
      };
      const src = defaultSource();

      // Case 1: clean barrier savepoint rollback undoes the failed batch's entity write while keeping
      // the enclosing holder healthy so both earlier and later caller writes commit.
      const okBarrier = makeBarrierGraph(false);
      let okFailure: unknown;
      await withBarrier(okBarrier.view, 'shared', async () => {
        await okBarrier.pgGraph.upsertEntityGraphBatch(
          [{ id: 'pg-b-first', type: 'concept', label: 'First OK', properties: {}, confidence: 1, source: src }],
          [],
        );
        try {
          await okBarrier.pgGraph.upsertEntityGraphBatch(
            [{ id: 'pg-b-ok-partial', type: 'concept', label: 'Barrier Partial', properties: {}, confidence: 1, source: src }],
            [
              {
                id: 'co:user:u1:t-ok-fail:pg-b-ok-partial:pg-b-first',
                sourceId: 'pg-b-ok-partial',
                targetId: 'pg-b-first',
                type: 'related_to',
                label: 'co_occurs',
                weight: 1,
                bidirectional: true,
                confidence: 1,
                source: src,
              },
            ],
          );
        } catch (error) {
          okFailure = error;
        }
        await okBarrier.view.run('INSERT INTO after_ok (id) VALUES (1)');
      });
      expect(okFailure).toBeInstanceOf(EntityGraphBatchInTransactionError);
      const okErr = okFailure as EntityGraphBatchInTransactionError;
      expect(okErr.recovered).toBe(true);
      expect(okErr.recoveryError).toBeUndefined();
      expect(okErr.cause).toBe(okBarrier.insertError);
      expect(okBarrier.isRolledBack()).toBe(false);
      expect(okBarrier.committedRows).toEqual(['pg-b-first', 'after_ok']);

      // Case 2: one successful insert before an injected ROLLBACK TO SAVEPOINT failure inside withBarrier.
      // Even when the callback catches the batch error and returns normally, the poisoned frame refuses
      // follow-up statements and rejects the root holder so the transaction rolls back with zero rows committed.
      const badBarrier = makeBarrierGraph(true);
      let badFailure: unknown;
      let followUpError: unknown;
      await expect(
        withBarrier(badBarrier.view, 'shared', async () => {
          await badBarrier.pgGraph.upsertEntityGraphBatch(
            [{ id: 'pg-b-first', type: 'concept', label: 'First OK', properties: {}, confidence: 1, source: src }],
            [],
          );
          try {
            await badBarrier.pgGraph.upsertEntityGraphBatch(
              [{ id: 'pg-b-bad-partial', type: 'concept', label: 'Partial', properties: {}, confidence: 1, source: src }],
              [
                {
                  id: 'co:user:u1:t-bad:pg-b-bad-partial:pg-b-first',
                  sourceId: 'pg-b-bad-partial',
                  targetId: 'pg-b-first',
                  type: 'related_to',
                  label: 'co_occurs',
                  weight: 1,
                  bidirectional: true,
                  confidence: 1,
                  source: src,
                },
              ],
            );
          } catch (error) {
            badFailure = error;
          }
          try {
            await badBarrier.view.run('INSERT INTO after_poison (id) VALUES (1)');
          } catch (error) {
            followUpError = error;
          }
        }),
      ).rejects.toThrow(/poisoned|connection closed during barrier rollback/i);
      expect(badFailure).toBeInstanceOf(EntityGraphBatchInTransactionError);
      const badErr = badFailure as EntityGraphBatchInTransactionError;
      expect(badErr.recovered).toBe(false);
      expect(badErr.cause).toBe(badBarrier.insertError);
      expect(badErr.recoveryError).toBe(badBarrier.rollbackError);
      expect(followUpError).toBeInstanceOf(Error);
      expect((followUpError as Error).message).toMatch(/poisoned/i);
      expect(badBarrier.isRolledBack()).toBe(true);
      expect(badBarrier.committedRows).toEqual([]);
    });

    it('keeps frozen non-PostgreSQL adapters working via an empty-target proxy view without Proxy invariant errors', async () => {
      const calls: string[] = [];
      const frozen: Brain['adapter'] = Object.freeze({
        kind: 'sqljs',
        capabilities: new Set(),
        open: async () => undefined,
        close: async () => undefined,
        run: async (sql: string) => {
          calls.push(sql);
          return { changes: 1 };
        },
        get: async () => null,
        all: async () => [],
        exec: async () => undefined,
        prepare: () => {
          throw new Error('not used');
        },
        transaction: async <T>(fn: (trx: any) => Promise<T>): Promise<T> => fn(frozen),
      }) as unknown as Brain['adapter'];

      const view = trackAdapterTransactions(frozen);
      expect(view.kind).toBe('sqljs');
      await view.run('SELECT 1');
      const seenActive = await view.transaction(async (trx) => {
        await trx.run('SELECT 2');
        return activeTransactionOf(view);
      });
      expect(calls).toEqual(['SELECT 1', 'SELECT 2']);
      expect(seenActive).toBe(frozen);
    });

    it('commits an independent sql.js store (trace write + batch) even when another caller transaction rolls back concurrently', async () => {
      const dbPath = tempDbPath();
      const brain = await Brain.openSqlite(dbPath, { brainId: 'sqljs-concurrent-rb', priority: ['sqljs'] });
      openBrains.push({ brain, dbPath });
      expect(brain.adapter.kind).toBe('sqljs');
      const graph = new SqlKnowledgeGraph(brain);
      await graph.initialize();
      const src = defaultSource();

      // Also verify memory subbarrel re-exports the exact same error constructor.
      expect(MemoryBarrelInTransactionError).toBe(EntityGraphBatchInTransactionError);

      let markHostInside!: () => void;
      const hostInside = new Promise<void>((resolve) => {
        markHostInside = resolve;
      });
      let releaseHost!: () => void;
      const hostReleased = new Promise<void>((resolve) => {
        releaseHost = resolve;
      });

      // Caller 1 opens a host transaction on brain.adapter, writes a row, pauses, then rolls back.
      const hostTx = brain.adapter.transaction(async (trx) => {
        await trx.run(
          `INSERT INTO ${brain.tables.brain_meta} (brain_id, key, value) VALUES (?, ?, ?)
           ON CONFLICT (brain_id, key) DO UPDATE SET value = excluded.value`,
          [brain.brainId, 'host_aborted_key', 'rolled-back'],
        );
        markHostInside();
        await hostReleased;
        throw new Error('host-tx-abort');
      });
      hostTx.catch(() => undefined);

      await hostInside;

      // Caller 2 (independent async context, not inside hostTx) submits both a Brain.run trace write
      // and upsertEntityGraphBatch concurrently while hostTx is still open. Both must wait for hostTx
      // to settle rather than slipping into hostTx and being wiped when hostTx rolls back.
      const independentTraceWrite = brain.run(
        `INSERT INTO ${brain.tables.brain_meta} (brain_id, key, value) VALUES (?, ?, ?)
         ON CONFLICT (brain_id, key) DO UPDATE SET value = excluded.value`,
        [brain.brainId, 'indep_trace_key', 'survived'],
      );
      const independentBatch = graph.upsertEntityGraphBatch(
        [
          { id: 'indep-a', type: 'concept', label: 'Indep A', properties: {}, confidence: 1, source: src },
          { id: 'indep-b', type: 'concept', label: 'Indep B', properties: {}, confidence: 1, source: src },
        ],
        [
          {
            id: 'co:user:u1:t-indep:indep-a:indep-b',
            sourceId: 'indep-a',
            targetId: 'indep-b',
            type: 'related_to',
            label: 'co_occurs',
            weight: 1,
            bidirectional: true,
            confidence: 1,
            source: src,
            properties: { traceId: 't-indep', scopeKey: 'user:u1' },
          },
        ],
      );

      // Give any unqueued direct write time to slip into hostTx before hostTx rolls back.
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      releaseHost();

      await expect(hostTx).rejects.toThrow('host-tx-abort');
      await Promise.all([independentTraceWrite, independentBatch]);

      // Host's transaction rolled back, while Caller 2's trace write and batch both waited and committed.
      const abortedRow = await brain.get<{ value: string }>(
        `SELECT value FROM ${brain.tables.brain_meta} WHERE brain_id = ? AND key = ?`,
        [brain.brainId, 'host_aborted_key'],
      );
      expect(abortedRow).toBeNull();
      const traceRow = await brain.get<{ value: string }>(
        `SELECT value FROM ${brain.tables.brain_meta} WHERE brain_id = ? AND key = ?`,
        [brain.brainId, 'indep_trace_key'],
      );
      expect(traceRow?.value).toBe('survived');
      expect((await graph.getEntity('indep-a'))?.label).toBe('Indep A');
      expect((await graph.getEntity('indep-b'))?.label).toBe('Indep B');
      expect(await graph.getRelations('indep-a')).toHaveLength(1);
    });

    it('refuses queued and late statements after a Brain.transaction() rejects so nothing runs after rollback', async () => {
      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      let slowStarted!: () => void;
      const slowStartedPromise = new Promise<void>((resolve) => {
        slowStarted = resolve;
      });
      const executedSql: string[] = [];
      const rawTrx: any = {
        kind: 'postgres',
        run: vi.fn(async (sql: string) => {
          executedSql.push(sql);
          if (sql.includes('slow_insert')) {
            slowStarted();
            await slowGate;
          }
          return { changes: 1 };
        }),
      };

      let leakedTrx!: any;
      let txSettled = false;
      const txPromise = runWithActiveTransaction(rawTrx, rawTrx, async (trx) => {
        leakedTrx = trx;
        await Promise.all([
          trx.run('INSERT INTO a (id) VALUES (1) -- slow_insert'),
          trx.run('INSERT INTO b (id) VALUES (2) -- queued_insert'),
          slowStartedPromise.then(() => {
            throw new Error('failValidation');
          }),
        ]);
      }).finally(() => {
        txSettled = true;
      });

      // Wait until slow_insert is in flight and failValidation has rejected Promise.all.
      await slowStartedPromise;
      // Let the rejection path settle across an event-loop turn while slowGate still blocks slow_insert.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      // The transaction must stay pending until the in-flight slow_insert completes.
      expect(txSettled).toBe(false);

      releaseSlow();
      await expect(txPromise).rejects.toThrow('failValidation');
      expect(txSettled).toBe(true);
      // queued_insert must never have reached rawTrx.run after the callback settled.
      expect(executedSql).toEqual(['INSERT INTO a (id) VALUES (1) -- slow_insert']);

      // Late calls on the settled handle must reject without touching rawTrx.
      await expect(leakedTrx.run('INSERT INTO c (id) VALUES (3)')).rejects.toThrow(/settled/i);
      expect(executedSql).toEqual(['INSERT INTO a (id) VALUES (1) -- slow_insert']);

      // A subsequent transaction reusing the same rawTrx object (as SQLite adapters do) must get a fresh session.
      await runWithActiveTransaction(rawTrx, rawTrx, async (trx) => {
        await trx.run('INSERT INTO d (id) VALUES (4) -- next_tx');
      });
      expect(executedSql).toEqual([
        'INSERT INTO a (id) VALUES (1) -- slow_insert',
        'INSERT INTO d (id) VALUES (4) -- next_tx',
      ]);
    });

    it('emits sorted Postgres-safe chunked ON CONFLICT SQL and reuses active transactions through routedAdapter', async () => {
      const executed: Array<{ sql: string; params?: unknown[] }> = [];
      const physicalAdapter: any = {
        kind: 'postgres',
        run: vi.fn(async (sql: string, params?: unknown[]) => {
          executed.push({ sql, params });
          return { changes: 1 };
        }),
        transaction: vi.fn(async (fn: (trx: any) => Promise<any>) => fn(physicalAdapter)),
      };
      // Exercise the real routedAdapter alias that Brain wraps around every PostgreSQL adapter.
      const view = routedAdapter(physicalAdapter);
      expect(isAdapterAlias(view)).toBe(true);
      expect(heldBarrier(view)).toBeUndefined();

      const mockBrain = {
        brainId: 'pg-brain',
        tables: brainTableNames(),
        adapter: view,
        features: {
          dialect: { name: 'postgres' },
          blobCodec: { encode: (v: number[]) => Buffer.from(new Float32Array(v).buffer) },
        },
        transaction: vi.fn(async (fn: (trx: any) => Promise<any>) => view.transaction(fn)),
      } as unknown as Brain;

      const pgGraph = new SqlKnowledgeGraph(mockBrain);
      const src = defaultSource();

      // Verify deterministic ascending ID sort order for lock ordering across concurrent Postgres writers.
      await pgGraph.upsertEntityGraphBatch(
        [
          { id: 'ent-z', type: 'concept', label: 'Z', properties: {}, confidence: 1, source: src },
          { id: 'ent-a', type: 'concept', label: 'A', properties: {}, confidence: 1, source: src },
          { id: 'ent-m', type: 'concept', label: 'M', properties: {}, confidence: 1, source: src },
        ],
        [],
      );
      expect(executed).toHaveLength(1);
      expect([executed[0].params![1], executed[0].params![10], executed[0].params![19]]).toEqual([
        'ent-a',
        'ent-m',
        'ent-z',
      ]);

      // 55 entities + 1 duplicate ID -> 55 unique entities -> 2 chunks (50 + 5), each <= 450 params.
      executed.length = 0;
      (mockBrain.transaction as ReturnType<typeof vi.fn>).mockClear();
      const entities = [
        ...Array.from({ length: 55 }, (_, i) => ({
          id: `pg-ent-${String(i).padStart(2, '0')}`,
          type: 'concept' as const,
          label: `PG Entity ${i}`,
          properties: {},
          confidence: 1,
          source: src,
        })),
        {
          id: 'pg-ent-00',
          type: 'concept' as const,
          label: 'PG Entity 0 Updated',
          properties: {},
          confidence: 1,
          source: src,
        },
      ];

      await pgGraph.upsertEntityGraphBatch(entities, []);

      expect(mockBrain.transaction).toHaveBeenCalledTimes(1);
      expect(executed).toHaveLength(2);
      expect(executed[0].params).toHaveLength(50 * 9);
      expect(executed[0].params![3]).toBe('PG Entity 0 Updated');
      expect(executed[1].params).toHaveLength(5 * 9);
      for (const call of executed) {
        expect(call.sql).toContain('ON CONFLICT (brain_id, id) DO UPDATE SET');
        expect(call.sql).not.toContain('created_at = excluded.created_at');
      }

      // Inside an active Brain.transaction() on the routed PostgreSQL alias (outside a barrier holder),
      // writes MUST reuse trxAdapter under a SAVEPOINT instead of opening a nested physical transaction.
      executed.length = 0;
      (mockBrain.transaction as ReturnType<typeof vi.fn>).mockClear();
      physicalAdapter.transaction.mockClear();
      let failInsert = true;
      const trxAdapter: any = {
        kind: 'postgres',
        run: vi.fn(async (sql: string, params?: unknown[]) => {
          executed.push({ sql, params });
          if (failInsert && sql.includes('INSERT INTO')) {
            failInsert = false;
            throw new Error('simulated pg failure');
          }
          return { changes: 1 };
        }),
      };

      await expect(
        runWithActiveTransaction(view, trxAdapter, () =>
          pgGraph.upsertEntityGraphBatch(
            [{ id: 'pg-sp', type: 'concept', label: 'PG Savepoint', properties: {}, confidence: 1, source: src }],
            [],
          ),
        ),
      ).rejects.toThrow('simulated pg failure');

      expect(mockBrain.transaction).not.toHaveBeenCalled();
      expect(physicalAdapter.transaction).not.toHaveBeenCalled();
      expect(executed[0].sql).toMatch(/^SAVEPOINT agentos_sp_\d+$/);
      expect(executed[1].sql).toContain('INSERT INTO');
      expect(executed[2].sql).toMatch(/^ROLLBACK TO SAVEPOINT agentos_sp_\d+$/);
      expect(executed[3].sql).toMatch(/^RELEASE SAVEPOINT agentos_sp_\d+$/);
    });
  });

  describe('grouped neighbor reads (getNeighborSummaries, countNeighbors, getRelationsToTopNeighbors)', () => {
    it('matches grouping getRelations rows by summed weight and ascending id, with scope, label, unscoped, and brain isolation', async () => {
      const { graph, brain, dbPath } = await createGraph();
      await graph.initialize();
      const src = defaultSource();

      // Seed entities
      for (const id of ['center', 'n-b', 'n-a', 'n-c', 'n-legacy', 'n-other-scope', 'n-other-label', 'n-bad-json']) {
        await graph.upsertEntity({
          id,
          type: 'concept',
          label: id,
          properties: {},
          confidence: 1,
          source: src,
        });
      }

      // Parallel co_occurs edges in user:u1 (exact dyadic weights for float32/float64 parity):
      // - n-b: two edges (0.25 + 0.25 = 0.5), one outgoing and one incoming
      // - n-a: one edge (0.5) -> ties with n-b on weight, wins on ascending id ('n-a' < 'n-b')
      // - n-c: one edge (0.25)
      // - n-legacy: unscoped co_occurs edge (0.75)
      // - n-other-scope: co_occurs edge in user:u2 (1.0)
      // - n-other-label: related_to edge with label 'mentions' in user:u1 (1.0)
      await graph.upsertRelation({
        id: 'e-nb-1',
        sourceId: 'center',
        targetId: 'n-b',
        type: 'related_to',
        label: 'co_occurs',
        weight: 0.25,
        bidirectional: true,
        confidence: 1,
        source: src,
        properties: { scopeKey: 'user:u1', traceId: 't1' },
      });
      await graph.upsertRelation({
        id: 'e-nb-2',
        sourceId: 'n-b',
        targetId: 'center',
        type: 'related_to',
        label: 'co_occurs',
        weight: 0.25,
        bidirectional: true,
        confidence: 1,
        source: src,
        properties: { scopeKey: 'user:u1', traceId: 't2' },
      });
      await graph.upsertRelation({
        id: 'e-na-1',
        sourceId: 'center',
        targetId: 'n-a',
        type: 'related_to',
        label: 'co_occurs',
        weight: 0.5,
        bidirectional: true,
        confidence: 1,
        source: src,
        properties: { scopeKey: 'user:u1', traceId: 't3' },
      });
      await graph.upsertRelation({
        id: 'e-nc-1',
        sourceId: 'center',
        targetId: 'n-c',
        type: 'related_to',
        label: 'co_occurs',
        weight: 0.25,
        bidirectional: true,
        confidence: 1,
        source: src,
        properties: { scopeKey: 'user:u1', traceId: 't4' },
      });
      await graph.upsertRelation({
        id: 'e-legacy-1',
        sourceId: 'center',
        targetId: 'n-legacy',
        type: 'related_to',
        label: 'co_occurs',
        weight: 0.75,
        bidirectional: true,
        confidence: 1,
        source: src,
        properties: { traceId: 't5' },
      });
      await graph.upsertRelation({
        id: 'e-u2-1',
        sourceId: 'center',
        targetId: 'n-other-scope',
        type: 'related_to',
        label: 'co_occurs',
        weight: 1.0,
        bidirectional: true,
        confidence: 1,
        source: src,
        properties: { scopeKey: 'user:u2', traceId: 't6' },
      });
      await graph.upsertRelation({
        id: 'e-label-1',
        sourceId: 'center',
        targetId: 'n-other-label',
        type: 'related_to',
        label: 'mentions',
        weight: 1.0,
        bidirectional: true,
        confidence: 1,
        source: src,
        properties: { scopeKey: 'user:u1', traceId: 't7' },
      });

      // Insert a malformed non-JSON metadata row to verify SQLite's json_valid guard does not throw.
      await brain.run(
        `INSERT INTO ${brain.tables.knowledge_edges}
          (brain_id, id, source_id, target_id, type, weight, bidirectional, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          brain.brainId,
          'e-bad-json',
          'center',
          'n-bad-json',
          'related_to',
          1.0,
          1,
          '{"_label":"co_occurs","scopeKey":truncated',
          Date.now(),
        ],
      );

      // Second brain sharing the same SQLite file must stay isolated.
      const otherBrain = await Brain.openSqlite(dbPath, { brainId: 'other-brain' });
      openBrains.push({ brain: otherBrain, dbPath });
      const otherGraph = new SqlKnowledgeGraph(otherBrain);
      await otherGraph.initialize();
      await otherGraph.upsertEntity({ id: 'center', type: 'concept', label: 'center', properties: {}, confidence: 1, source: src });
      await otherGraph.upsertEntity({ id: 'n-other-brain', type: 'concept', label: 'other', properties: {}, confidence: 1, source: src });
      await otherGraph.upsertRelation({
        id: 'e-other-brain',
        sourceId: 'center',
        targetId: 'n-other-brain',
        type: 'related_to',
        label: 'co_occurs',
        weight: 9.0,
        bidirectional: true,
        confidence: 1,
        source: src,
        properties: { scopeKey: 'user:u1', traceId: 'tb' },
      });

      // Reference grouping from getRelations() for user:u1 (strict scope, includeUnscoped: false)
      const allRels = await graph.getRelations('center', { direction: 'both', types: ['related_to'] });
      const refStrict = new Map<string, { relationCount: number; totalWeight: number }>();
      for (const r of allRels) {
        if (r.label !== 'co_occurs' || r.properties?.scopeKey !== 'user:u1') continue;
        const other = r.sourceId === 'center' ? r.targetId : r.sourceId;
        const cur = refStrict.get(other) ?? { relationCount: 0, totalWeight: 0 };
        cur.relationCount += 1;
        cur.totalWeight += r.weight;
        refStrict.set(other, cur);
      }
      const expectedStrict = [...refStrict.entries()]
        .map(([id, agg]) => ({ id, ...agg }))
        .sort((a, b) => b.totalWeight - a.totalWeight || (a.id < b.id ? -1 : 1));

      const strictFilter = { types: ['related_to' as const], label: 'co_occurs', scopeKey: 'user:u1' };
      const summariesStrict = await graph.getNeighborSummaries('center', strictFilter);
      expect(summariesStrict).toEqual(expectedStrict);
      expect(summariesStrict.map((s) => s.id)).toEqual(['n-a', 'n-b', 'n-c']);
      expect(await graph.countNeighbors('center', { ...strictFilter, limit: 1 })).toBe(3);

      // With includeUnscoped: true -> n-legacy (0.9) ranks first.
      const withUnscopedFilter = { ...strictFilter, includeUnscoped: true };
      const summariesWithUnscoped = await graph.getNeighborSummaries('center', withUnscopedFilter);
      expect(summariesWithUnscoped.map((s) => s.id)).toEqual(['n-legacy', 'n-a', 'n-b', 'n-c']);
      expect(await graph.countNeighbors('center', withUnscopedFilter)).toBe(4);

      // getRelationsToTopNeighbors with limit: 2 returns all edges to n-a (1 edge) and n-b (2 edges) = 3 rows.
      const topRels = await graph.getRelationsToTopNeighbors('center', { ...strictFilter, limit: 2 });
      expect(topRels.map((r) => r.id).sort()).toEqual(['e-na-1', 'e-nb-1', 'e-nb-2']);

      // Numeric scopeKey (non-string) is treated as unscoped, and Unicode-escaped JSON keys parse normally.
      await graph.upsertEntity({ id: 'n-num-scope', type: 'concept', label: 'num', properties: {}, confidence: 1, source: src });
      await graph.upsertEntity({ id: 'n-unicode-key', type: 'concept', label: 'uni', properties: {}, confidence: 1, source: src });
      await brain.run(
        `INSERT INTO ${brain.tables.knowledge_edges}
          (brain_id, id, source_id, target_id, type, weight, bidirectional, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          brain.brainId,
          'e-num-scope',
          'center',
          'n-num-scope',
          'related_to',
          2.0,
          1,
          JSON.stringify({ _label: 'co_occurs', _properties: { scopeKey: 123 } }),
          Date.now(),
          brain.brainId,
          'e-unicode-key',
          'center',
          'n-unicode-key',
          'related_to',
          1.5,
          1,
          '{"\\u005flabel":"co_occurs","_properties":{"scopeKey":"user:u1"}}',
          Date.now(),
        ],
      );
      const strictAfterExtra = await graph.getNeighborSummaries('center', {
        types: ['related_to'],
        label: 'co_occurs',
        scopeKey: 'user:u1',
      });
      // n-unicode-key matches user:u1; n-num-scope does NOT match '123' or 'user:u1' under strict scope.
      expect(strictAfterExtra.map((s) => s.id)).toContain('n-unicode-key');
      expect(strictAfterExtra.map((s) => s.id)).not.toContain('n-num-scope');
      // Under includeUnscoped: true, n-num-scope (non-string scopeKey) is included as unscoped.
      const unscopedAfterExtra = await graph.getNeighborSummaries('center', {
        types: ['related_to'],
        label: 'co_occurs',
        scopeKey: 'user:u1',
        includeUnscoped: true,
      });
      expect(unscopedAfterExtra.map((s) => s.id)).toContain('n-num-scope');
    });

    it('queryLiveCoOccursNeighbors handles >400 excludedTraceIds, >500 scopes, and per-edge activation thresholds', async () => {
      const { graph, brain } = await createGraph();
      await graph.initialize();
      const src = defaultSource();
      const now = Date.now();

      for (const id of ['seed', 'excl-target', 'subthresh-target', 'pass-target']) {
        await graph.upsertEntity({ id, type: 'concept', label: id, properties: {}, confidence: 1, source: src });
      }
      for (const tid of ['t-excl-last', 't-sub-1', 't-sub-2', 't-pass']) {
        await brain.run(
          `INSERT INTO ${brain.tables.memory_traces}
            (brain_id, id, type, scope, scope_id, content, strength, created_at, last_accessed, deleted, metadata)
           VALUES (?, ?, 'semantic', 'user', 'u-target', 'body', 1, ?, ?, 0, '{}')`,
          [brain.brainId, tid, now, now],
        );
      }

      await graph.upsertEntityGraphBatch([], [
        {
          id: 'co-excl',
          sourceId: 'seed',
          targetId: 'excl-target',
          type: 'related_to',
          label: 'co_occurs',
          weight: 1.0,
          bidirectional: true,
          confidence: 1,
          source: src,
          properties: { scopeKey: 'user:u-target', traceId: 't-excl-last' },
        },
        // Two sub-threshold edges (0.15 + 0.15 = 0.30; at factor 0.5, each edge is 0.075 < 0.1, sum would be 0.15 >= 0.1).
        {
          id: 'co-sub-1',
          sourceId: 'seed',
          targetId: 'subthresh-target',
          type: 'related_to',
          label: 'co_occurs',
          weight: 0.15,
          bidirectional: true,
          confidence: 1,
          source: src,
          properties: { scopeKey: 'user:u-target', traceId: 't-sub-1' },
        },
        {
          id: 'co-sub-2',
          sourceId: 'seed',
          targetId: 'subthresh-target',
          type: 'related_to',
          label: 'co_occurs',
          weight: 0.15,
          bidirectional: true,
          confidence: 1,
          source: src,
          properties: { scopeKey: 'user:u-target', traceId: 't-sub-2' },
        },
        // One threshold-passing edge (0.25 * 0.5 = 0.125 >= 0.1).
        {
          id: 'co-pass',
          sourceId: 'seed',
          targetId: 'pass-target',
          type: 'related_to',
          label: 'co_occurs',
          weight: 0.25,
          bidirectional: true,
          confidence: 1,
          source: src,
          properties: { scopeKey: 'user:u-target', traceId: 't-pass' },
        },
      ]);

      // 450 excluded trace IDs (with 't-excl-last' past index 400) and 550 scopes (exceeding SQLite's 500 compound SELECT limit).
      const excludedTraceIds = [...Array.from({ length: 449 }, (_, i) => `t-dummy-${i}`), 't-excl-last'];
      const scopeKeys = [...Array.from({ length: 549 }, (_, i) => `user:u-dummy-${i}`), 'user:u-target'];

      const res = await graph.queryLiveCoOccursNeighbors('seed', {
        scopeKeys,
        excludedTraceIds,
        includeUnattributedLegacy: false,
        limitPerScope: 16,
        maxNodeDegree: 256,
        edgeThreshold: { factor: 0.5, minContribution: 0.1 },
      });

      const entry = res.get('user:u-target');
      expect(entry).toBeDefined();
      // 'excl-target' was excluded despite being at index 449; 'subthresh-target' and 'pass-target' count toward degree = 2.
      expect(entry!.degree).toBe(2);
      // Per-edge threshold drops both 0.15 edges on 'subthresh-target'; only 'pass-target' (0.25) remains active.
      expect(entry!.neighbors).toEqual([{ id: 'pass-target', weight: 0.25 }]);
    });
  });
});
