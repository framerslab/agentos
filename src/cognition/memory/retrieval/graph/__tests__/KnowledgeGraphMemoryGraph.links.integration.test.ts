import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256 } from '../../../core/util/crossPlatformCrypto.js';
import { Brain } from '../../store/Brain.js';
import { SqlKnowledgeGraph } from '../../store/SqlKnowledgeGraph.js';
import { KnowledgeGraphMemoryGraph } from '../KnowledgeGraphMemoryGraph.js';
import type { IKnowledgeGraph } from '../knowledge/IKnowledgeGraph.js';
import { KnowledgeGraph } from '../knowledge/KnowledgeGraph.js';

describe.each(['memory', 'sqlite'])('memory links on %s', backend => {
  let dir: string | undefined;
  let brain: Brain | undefined;
  let kg: IKnowledgeGraph;
  let graph: KnowledgeGraphMemoryGraph;

  beforeEach(async () => {
    if (backend === 'sqlite') {
      dir = mkdtempSync(join(tmpdir(), 'memory-links-'));
      brain = await Brain.openSqlite(join(dir, 'brain.sqlite'));
      kg = new SqlKnowledgeGraph(brain);
    } else {
      kg = new KnowledgeGraph();
    }
    graph = new KnowledgeGraphMemoryGraph(kg);
    await graph.initialize();
    const meta = { type: 'semantic', scope: 'user', scopeId: 'test', strength: 1, createdAt: Date.now() };
    await graph.addNode('a', meta);
    await graph.addNode('b', meta);
  });

  afterEach(async () => {
    await graph.shutdown();
    await brain?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('strengthens one stable link in either order and walks only adjacent relations', async () => {
    for (let i = 0; i < 6; i++) {
      await graph.recordCoActivation(i % 2 ? ['a', 'b'] : ['b', 'a']);
    }
    const links = await kg.getRelations('a');
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      id: (await sha256('mem_link:CO_ACTIVATED:a:b')).slice(0, 32),
      sourceId: 'a', targetId: 'b', label: 'CO_ACTIVATED',
    });
    expect(links[0].weight).toBeCloseTo(0.6);
    const neighborhood = vi.spyOn(kg, 'getNeighborhood');
    const activated = await graph.spreadingActivation(['a']);
    expect(neighborhood).not.toHaveBeenCalled();
    expect(activated).toHaveLength(1);
    expect(activated[0].memoryId).toBe('b');
    expect(activated[0].activation).toBeCloseTo(0.3);
  });

  it('counts old copies once and replaces them on recall without removing host relations', async () => {
    const relation = {
      sourceId: 'a', targetId: 'b', type: 'related_to' as const, label: 'CO_ACTIVATED',
      properties: { memoryEdgeType: 'CO_ACTIVATED' }, bidirectional: true,
      source: { type: 'system' as const, timestamp: new Date().toISOString(), method: 'cognitive-memory' },
    };
    for (let i = 1; i <= 6; i++) {
      await kg.upsertRelation({ ...relation, weight: i / 10, confidence: i / 10 });
    }
    await graph.shutdown();
    graph = new KnowledgeGraphMemoryGraph(kg);
    await graph.initialize();
    expect((await graph.spreadingActivation(['a']))[0].activation).toBeCloseTo(0.3);

    const host = await kg.upsertRelation({
      ...relation, weight: 0.2, confidence: 1, source: { ...relation.source, method: 'host' },
    });
    await graph.recordCoActivation(['b', 'a']);
    const links = await kg.getRelations('a');
    expect(links).toHaveLength(2);
    expect(links).toContainEqual(host);
    expect(links.find(r => r.id !== host.id)?.weight).toBeCloseTo(0.7);

    await graph.addEdge({ sourceId: 'a', targetId: 'b', type: 'SAME_TOPIC', weight: 0.4, createdAt: Date.now() });
    await graph.removeEdge('b', 'a');
    expect(await kg.getRelations('a')).toEqual([host]);
    expect(graph.getEdges('a')).toEqual([]);
    expect(graph.getEdges('b')).toEqual([]);
  });

  it('keeps a directed supersession separate from the links that carry activation', async () => {
    const edge = { sourceId: 'b', targetId: 'a', createdAt: Date.now() };
    await graph.addEdge({ ...edge, type: 'SUPERSEDES', weight: 1 });
    await graph.addEdge({ ...edge, type: 'SHARED_ENTITY', weight: 0.4 });
    await graph.addEdge({ ...edge, type: 'SAME_TOPIC', weight: 0.6 });
    await graph.recordCoActivation(['a', 'b']);
    const links = await kg.getRelations('a');
    expect(links).toHaveLength(3);
    expect(links.find(r => r.label === 'SUPERSEDES')).toMatchObject({ sourceId: 'b', targetId: 'a' });
    expect(graph.getEdges('a', 'SUPERSEDES')).toHaveLength(1);
    expect((await graph.spreadingActivation(['b']))[0].activation).toBeCloseTo(0.5);
  });
});
