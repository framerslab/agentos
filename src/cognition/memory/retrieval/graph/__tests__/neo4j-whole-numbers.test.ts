/**
 * @file neo4j-whole-numbers.test.ts
 * The driver sends every JavaScript number as a float, and the server takes only an integer in LIMIT, in SKIP and as
 * the neighbour count of a vector search. CI runs no Neo4j server, so the graphs run over a session that refuses a
 * bare number in those three places, as the server does, and keeps each statement it refused.
 */
import { describe, expect, it } from 'vitest';
import type { Neo4jConnectionManager } from '../neo4j/Neo4jConnectionManager.js';
import { Neo4jGraphRAGEngine } from '../graphrag/Neo4jGraphRAGEngine.js';
import { Neo4jKnowledgeGraph } from '../knowledge/Neo4jKnowledgeGraph.js';

type Row = Record<string, unknown>;

const NEEDS_INTEGER = [/\b(?:LIMIT|SKIP)\s+(\S+)/g, /\bvector\.queryNodes\(\s*\$\w+\s*,\s*([^,]+),/g];

function server(answer: (cypher: string) => Row[] = () => []) {
  const refused: string[] = [];
  const accepted: string[] = [];
  const tx = {
    run: async (cypher: string) => {
      const given = NEEDS_INTEGER.flatMap((place) => Array.from(cypher.matchAll(place), (match) => match[1]!.trim()));
      if (given.some((value) => value.startsWith('$'))) {
        refused.push(cypher);
        throw new Error("Invalid input. '10.0' is not a valid value. Must be a non-negative integer.");
      }
      accepted.push(...given);
      return { records: answer(cypher).map((row) => ({ toObject: () => row })) };
    },
  };
  const connectionManager = {
    session: () => ({
      executeRead: (work: (t: typeof tx) => unknown) => work(tx),
      executeWrite: (work: (t: typeof tx) => unknown) => work(tx),
      close: async () => undefined,
    }),
  } as unknown as Neo4jConnectionManager;
  return { connectionManager, refused, accepted };
}

const entity = (id: string): Row => ({ properties: { entityId: id, type: 'person', label: id } });

describe('Neo4jKnowledgeGraph', () => {
  it('sends a whole number in every limited query', async () => {
    const { connectionManager, refused, accepted } = server((cypher) =>
      cypher.includes('{ entityId: $id }) RETURN e') ? [{ e: entity('ana') }] : []);
    const graph = new Neo4jKnowledgeGraph({ connectionManager });
    await graph.initialize();
    accepted.length = 0;

    await graph.queryEntities({ limit: 10, offset: 20 });
    await graph.queryMemories({ limit: 10 });
    await graph.recallMemories('bees', 10);
    await graph.traverse('ana', { maxNodes: 10 });
    await graph.semanticSearch({ query: 'bees', topK: 10 });

    expect(refused).toEqual([]);
    expect(accepted).toEqual([
      'toInteger($offset)', 'toInteger($limit)', 'toInteger($limit)', 'toInteger($k)', 'toInteger($maxNodes)',
      'toInteger($limit)', 'toInteger($limit)',
    ]);
  });

  it('returns the relations of a neighbourhood once each, with both ends', async () => {
    const knows = { properties: { relationId: 'r1', relType: 'KNOWS', label: 'knows', weight: 0.5 } };
    const { connectionManager } = server((cypher) => cypher.includes('DISTINCT n')
      ? [
          { n: entity('ben'), r: knows, srcId: 'ana', tgtId: 'ben' },
          { n: entity('cleo'), r: knows, srcId: 'ana', tgtId: 'ben' },
        ]
      : []);
    const graph = new Neo4jKnowledgeGraph({ connectionManager });
    await graph.initialize();

    const { entities, relations } = await graph.getNeighborhood('ana', 2);

    expect(entities.map((one) => one.id)).toEqual(['ben', 'cleo']);
    expect(relations).toHaveLength(1);
    expect(relations[0]).toMatchObject({ id: 'r1', sourceId: 'ana', targetId: 'ben', weight: 0.5 });
  });
});

describe('Neo4jGraphRAGEngine', () => {
  it.each([{ search: 'vectors', embedded: true }, { search: 'text', embedded: false }])(
    'sends a whole number when it searches by $search',
    async ({ embedded }) => {
      const { connectionManager, refused, accepted } = server();
      const engine = new Neo4jGraphRAGEngine({
        connectionManager,
        embeddingManager: embedded ? { generateEmbeddings: async () => ({ embeddings: [[1, 0, 0]] }) } : undefined,
      });
      await engine.initialize({ engineId: 'numbers', embeddingDimension: 3 });
      accepted.length = 0;

      await engine.globalSearch('bees', { topK: 10 });
      await engine.localSearch('bees', { topK: 10 });
      await engine.getEntities({ limit: 10 });

      expect(refused).toEqual([]);
      expect(accepted).toEqual(['toInteger($topK)', 'toInteger($topK)', 'toInteger($limit)']);
    },
  );
});
