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
  const meta = { type: 'semantic', scope: 'user', scopeId: 'test', strength: 1, createdAt: Date.now() };

  async function restart() {
    await graph.shutdown();
    graph = new KnowledgeGraphMemoryGraph(kg);
    await graph.initialize();
  }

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
      id: (await sha256(JSON.stringify(['mem_link', 'CO_ACTIVATED', 'a', 'b']))).slice(0, 32),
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

  it('keeps distinct pairs when the endpoint IDs contain colons', async () => {
    for (const id of ['b:c', 'a:b', 'c']) await graph.addNode(id, meta);
    await graph.recordCoActivation(['a', 'b:c']);
    await graph.recordCoActivation(['a:b', 'c']);
    expect(await kg.getRelations('a')).toMatchObject([{ targetId: 'b:c' }]);
    expect(await kg.getRelations('c')).toMatchObject([{ sourceId: 'a:b' }]);
  });

  it('keeps both directions of a causal link when strengthening the heavier one after restart', async () => {
    const edge = { type: 'CAUSED_BY' as const, createdAt: Date.now() };
    await graph.addEdge({ ...edge, sourceId: 'a', targetId: 'b', weight: 0.4 });
    await graph.addEdge({ ...edge, sourceId: 'b', targetId: 'a', weight: 0.7 });
    await restart();
    expect((await graph.spreadingActivation(['a']))[0].activation).toBeCloseTo(0.55);
    await graph.recordCoActivation(['a', 'b']);
    expect(await kg.getRelations('a', { direction: 'outgoing' })).toMatchObject([{ targetId: 'b', weight: 0.4 }]);
    const incoming = await kg.getRelations('a', { direction: 'incoming' });
    expect(incoming).toMatchObject([{ sourceId: 'b', label: 'CAUSED_BY' }]);
    expect(incoming[0].weight).toBeCloseTo(0.8);
  });

  it('skips all pairs for a failed read and reads once for each remaining group of pairs', async () => {
    await graph.addNode('c', meta);
    await graph.addEdge({ sourceId: 'a', targetId: 'b', type: 'CO_ACTIVATED', weight: 0.9, createdAt: Date.now() });
    await restart();
    const read = vi.spyOn(kg, 'getRelations').mockRejectedValueOnce(new Error('read failed'));
    const write = vi.spyOn(kg, 'upsertRelation');
    await graph.recordCoActivation(['a', 'b', 'c']);
    expect(read.mock.calls).toEqual([['a', { direction: 'both' }], ['b', { direction: 'both' }]]);
    expect(write).toHaveBeenCalledTimes(1);
    expect(await kg.getRelations('a')).toMatchObject([{ targetId: 'b', weight: 0.9 }]);
    expect(await kg.getRelations('c')).toMatchObject([{ sourceId: 'b', weight: 0.1 }]);
  });

  it('checks stored supersession even when another type is in the cache', async () => {
    const edge = { sourceId: 'a', targetId: 'b', createdAt: Date.now() };
    await graph.addEdge({ ...edge, type: 'SUPERSEDES', weight: 1 });
    await restart();
    await graph.addEdge({ ...edge, type: 'SHARED_ENTITY', weight: 0.5 });
    await graph.recordCoActivation(['b', 'a']);
    const links = await kg.getRelations('a');
    expect(links).toHaveLength(2);
    expect(links).toContainEqual(expect.objectContaining({ label: 'SHARED_ENTITY', weight: 0.5 }));
  });

  it('keeps a learned weight when consolidation adds the same link after restart', async () => {
    const edge = { type: 'SHARED_ENTITY' as const, createdAt: Date.now() };
    await graph.addEdge({ ...edge, sourceId: 'a', targetId: 'b', weight: 0.8 });
    await restart();
    await graph.addEdge({ ...edge, sourceId: 'b', targetId: 'a', weight: 0.5 });
    expect(await kg.getRelations('a')).toMatchObject([{ weight: 0.8 }]);
    expect(graph.getEdges('b')).toMatchObject([{ weight: 0.8 }]);
  });

  it('counts each host relation even when it maps to the same type as a memory link', async () => {
    await graph.addEdge({ sourceId: 'a', targetId: 'b', type: 'SHARED_ENTITY', weight: 0.4, createdAt: Date.now() });
    for (const [type, weight] of [['part_of', 0.6], ['knows', 0.5], ['related_to', 0.3]] as const) {
      await kg.upsertRelation({
        sourceId: 'a', targetId: 'b', type, label: type, weight, bidirectional: true, confidence: 1,
        source: { type: 'system', timestamp: new Date().toISOString(), method: 'host' },
      });
    }
    expect((await graph.spreadingActivation(['a']))[0].activation).toBeCloseTo(0.9);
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
    await restart();
    expect((await graph.spreadingActivation(['a']))[0].activation).toBeCloseTo(0.3);

    const host = await kg.upsertRelation({
      ...relation, weight: 0.2, confidence: 1, source: { ...relation.source, method: 'host' },
    });
    expect((await graph.spreadingActivation(['a']))[0].activation).toBeCloseTo(0.4);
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
    await restart();
    expect(graph.getEdges('a')).toEqual([]);
    expect((await graph.spreadingActivation(['a']))[0].activation).toBeCloseTo(0.1);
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
