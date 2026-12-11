/**
 * @fileoverview Integration tests for Layer 1 (`enableGraphActivation`) and Layer 2
 * (`graphRag` per-scope GraphRAGEngine) stacked cleanly inside CognitiveMemoryManager
 * and `createAgentCognitiveMemory`, with zero external `graphology` dependency required.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAgentCognitiveMemory } from '../../src/api/runtime/agentCognitiveMemory';
import { Brain } from '../../src/cognition/memory/retrieval/store/Brain';
import type { IPersonaDefinition } from '../../src/cognition/substrate/personas/IPersonaDefinition';
import type { PADState } from '../../src/cognition/memory/core/config';
import type { IEmbeddingManager } from '../../src/core/embeddings/IEmbeddingManager';

const NEUTRAL: PADState = { valence: 0, arousal: 0, dominance: 0 };

const PERSONA = {
  id: 'graph-test-persona',
  name: 'GraphTest',
  description: 'Test persona for stacked GraphRAG',
  version: '1.0.0',
  baseSystemPrompt: 'You are a test persona.',
} as unknown as IPersonaDefinition;

/**
 * Deterministic bag-of-keywords embedder (dimension 8) that puts distinct concepts
 * into orthogonal subspaces so we can prove multi-hop graph traversal recovers traces
 * whose direct vector similarity to the query is near zero.
 */
function makeKeywordEmbedder(): IEmbeddingManager {
  const buckets: RegExp[] = [
    /\balice\b|\baurora\b/i,
    /\bbob\b|\bvulcan\b/i,
    /\bzephyr\b/i,
    /\bcobalt\b|\bvault\b/i,
    /\bpython\b|\brust\b/i,
    /\bseattle\b|\bportland\b/i,
    /\bdeploy\b|\brelease\b/i,
    /\bsecret\b|\bcode\b/i,
  ];
  const embed = (text: string): number[] => {
    const vec = buckets.map((re) => (re.test(text) ? 1 : 0));
    const norm = Math.hypot(...vec);
    if (norm === 0) return [0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1];
    return vec.map((v) => v / norm);
  };
  return {
    initialize: async () => {},
    generateEmbeddings: async (req: { texts: string | string[] }) => {
      const list = Array.isArray(req.texts) ? req.texts : [req.texts];
      return {
        embeddings: list.map(embed),
        modelId: 'mock-keyword-8d',
        providerId: 'mock',
        usage: { inputTokens: list.length, totalTokens: list.length },
      };
    },
    getEmbeddingDimension: async () => buckets.length,
    getEmbeddingModelInfo: async () => ({ modelId: 'mock-keyword-8d', providerId: 'mock', dimension: buckets.length }),
    checkHealth: async () => ({ isHealthy: true }),
    shutdown: async () => {},
  } as unknown as IEmbeddingManager;
}

describe('Stacked GraphRAG + Layer 1 Entity Graph Activation', () => {
  it('Layer 1 (graphActivation: true) auto-extracts trace entities, computes non-zero graphActivation scores, and isolates co-occurrence edges by scope', async () => {
    const mem = await createAgentCognitiveMemory({
      persona: PERSONA,
      memory: { graphActivation: true },
      embeddingManager: makeKeywordEmbedder(),
    });
    try {
      const t1 = await mem.manager.encode(
        'Aurora Project uses Zephyr Engine for batch indexing.',
        NEUTRAL,
        'neutral',
        { scope: 'user', scopeId: 'u1', type: 'semantic' },
      );
      const t2 = await mem.manager.encode(
        'Zephyr Engine stores encrypted snapshots inside Cobalt Vault.',
        NEUTRAL,
        'neutral',
        { scope: 'user', scopeId: 'u1', type: 'semantic' },
      );
      // Separate user u2 mentions Aurora Project with another unrelated entity.
      await mem.manager.encode(
        'Aurora Project belongs to Seattle Office.',
        NEUTRAL,
        'neutral',
        { scope: 'user', scopeId: 'u2', type: 'semantic' },
      );

      expect(t1.entities).toContain('Aurora Project');
      expect(t1.entities).toContain('Zephyr Engine');
      expect(t2.entities).toContain('Cobalt Vault');

      const res = await mem.manager.retrieve('What does Aurora Project use?', NEUTRAL, {
        scopes: [{ scope: 'user', scopeId: 'u1' }],
        topK: 5,
      });

      const hit1 = res.retrieved.find((t) => t.id === t1.id);
      const hit2 = res.retrieved.find((t) => t.id === t2.id);
      expect(hit1).toBeDefined();
      expect(hit1!.scoreBreakdown.graphActivationScore).toBeGreaterThan(0);
      // t2 shares Zephyr Engine via 1-hop co_occurs from Aurora Project in u1's scope.
      expect(hit2).toBeDefined();
      expect(hit2!.scoreBreakdown.graphActivationScore).toBeGreaterThan(0);
      // Strict multi-tenant isolation: u2's trace never leaks into u1's retrieval.
      expect(res.retrieved.some((t) => t.scopeId === 'u2')).toBe(false);
    } finally {
      await mem.close();
    }
  });

  it('Layer 2 (graphRag: true) works without external graphology install, stacks with Layer 1 + hybrid recall, retrieves 1-hop traces, isolates scopes, and purges on deletion', async () => {
    const mem = await createAgentCognitiveMemory({
      persona: PERSONA,
      memory: {
        graphActivation: true,
        graphRag: { enabled: true, minRelevance: 0.1 },
        recall: { retrieval: 'hybrid', capture: 'metadata' },
      },
      embeddingManager: makeKeywordEmbedder(),
    });
    try {
      expect(mem.manager.getGraphRag()).not.toBeNull();

      // Bridge trace links Aurora Project <-> Zephyr Engine.
      const bridge = await mem.manager.encode(
        'Aurora Project connects directly to Zephyr Engine.',
        NEUTRAL,
        'neutral',
        { scope: 'user', scopeId: 'bob', type: 'semantic' },
      );
      // Target trace mentions Zephyr Engine + Cobalt Vault, ZERO overlap with "Aurora" or "Alice".
      const hopTarget = await mem.manager.encode(
        'Zephyr Engine backs up secrets to Cobalt Vault.',
        NEUTRAL,
        'neutral',
        { scope: 'user', scopeId: 'bob', type: 'semantic' },
      );
      // Alice's private trace in another scope must NEVER leak into Bob's GraphRAG recall or Related Context.
      await mem.manager.encode(
        'Aurora Project secret door code is 4471 for Alice.',
        NEUTRAL,
        'neutral',
        { scope: 'user', scopeId: 'alice', type: 'semantic' },
      );

      const assembled = await mem.manager.assembleForPrompt(
        'Tell me about Aurora Project',
        2400,
        NEUTRAL,
        { scopes: [{ scope: 'user', scopeId: 'bob' }], topK: 5 },
      );

      // Verify graph_rag leg ran alongside dense, exact_words, and recency.
      const graphRagLeg = assembled.capture?.legs.find((l) => l.leg === 'graph_rag');
      expect(graphRagLeg).toBeDefined();
      expect(graphRagLeg?.ran).toBe(true);
      expect(graphRagLeg?.candidates).toBeGreaterThanOrEqual(2);

      // Verify both bridge and 1-hop trace are surfaced for Bob, and Alice NEVER leaks.
      expect(assembled.contextText).toContain('Aurora Project');
      expect(assembled.contextText).toContain('Cobalt Vault');
      expect(assembled.contextText).not.toContain('4471');
      expect(assembled.contextText).not.toContain('Alice');

      // Verify GDPR/forgetting: deleting hopTarget removes it from subsequent GraphRAG recalls.
      await mem.manager.deleteTraces([hopTarget.id]);
      const afterDelete = await mem.manager.assembleForPrompt(
        'Tell me about Aurora Project',
        2400,
        NEUTRAL,
        { scopes: [{ scope: 'user', scopeId: 'bob' }], topK: 5 },
      );
      expect(afterDelete.contextText).toContain(bridge.content);
      expect(afterDelete.contextText).not.toContain('Cobalt Vault');

      // Deleting Bob's whole scope tears down Bob's GraphRAG engine cleanly.
      await mem.manager.deleteScope('user', 'bob');
      const afterScopeDelete = await mem.manager.retrieve('Aurora Project', NEUTRAL, {
        scopes: [{ scope: 'user', scopeId: 'bob' }],
        topK: 5,
      });
      expect(afterScopeDelete.retrieved).toHaveLength(0);
    } finally {
      await mem.close();
    }
  });

  it('rejects invalid memory.graphActivation and memory.graphRag option types at construction', async () => {
    await expect(
      createAgentCognitiveMemory({
        persona: PERSONA,
        memory: { graphActivation: 'yes' as unknown as boolean },
        embeddingManager: makeKeywordEmbedder(),
      }),
    ).rejects.toThrow(TypeError);

    await expect(
      createAgentCognitiveMemory({
        persona: PERSONA,
        memory: { graphRag: { enabled: true, topK: 0 } },
        embeddingManager: makeKeywordEmbedder(),
      }),
    ).rejects.toThrow(TypeError);

    await expect(
      createAgentCognitiveMemory({
        persona: PERSONA,
        memory: { graphRag: { enabled: true, minRelevance: 2 } },
        embeddingManager: makeKeywordEmbedder(),
      }),
    ).rejects.toThrow(TypeError);
  });

  it('survives durable Brain restart (hydrating Layer 1 entity graph and Layer 2 GraphRAG) while preserving explicit empty entities: [] and filtering ineligible Related Context', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'stacked-graphrag-brain-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    try {
      const brain1 = await Brain.openSqlite(dbPath, { brainId: 'stacked-restart' });
      const mem1 = await createAgentCognitiveMemory({
        persona: PERSONA,
        brain: brain1,
        memory: {
          graphActivation: true,
          graphRag: { enabled: true, minRelevance: 0.1 },
          recall: { retrieval: 'hybrid', capture: 'metadata' },
        },
        embeddingManager: makeKeywordEmbedder(),
      });
      await mem1.manager.encode(
        'Aurora Project connects directly to Zephyr Engine.',
        NEUTRAL,
        'neutral',
        { scope: 'user', scopeId: 'restart-u1', type: 'semantic' },
      );
      await mem1.manager.encode(
        'Zephyr Engine backs up secrets to Cobalt Vault.',
        NEUTRAL,
        'neutral',
        { scope: 'user', scopeId: 'restart-u1', type: 'semantic' },
      );
      // Explicit empty entities: [] opt-out must stay empty after restart.
      const optedOut = await mem1.manager.encode(
        'Aurora Project opted out of entity extraction.',
        NEUTRAL,
        'neutral',
        { scope: 'user', scopeId: 'restart-u1', type: 'episodic', entities: [] },
      );
      await mem1.close();
      await brain1.close();

      // Reopen durable Brain on a brand-new manager instance.
      const brain2 = await Brain.openSqlite(dbPath, { brainId: 'stacked-restart' });
      const mem2 = await createAgentCognitiveMemory({
        persona: PERSONA,
        brain: brain2,
        memory: {
          graphActivation: true,
          graphRag: { enabled: true, minRelevance: 0.1 },
          recall: { retrieval: 'hybrid', capture: 'metadata' },
        },
        embeddingManager: makeKeywordEmbedder(),
      });
      try {
        await mem2.manager.getStore().hydrateScope('user', 'restart-u1');
        expect(mem2.manager.getStore().getTrace(optedOut.id)?.entities).toEqual([]);

        // Filter to types: ['semantic'] only — episodic optedOut must not appear in Related Context or recall.
        const assembled = await mem2.manager.assembleForPrompt(
          'Tell me about Aurora Project',
          2400,
          NEUTRAL,
          { scopes: [{ scope: 'user', scopeId: 'restart-u1' }], types: ['semantic'], topK: 5 },
        );
        expect(assembled.capture?.legs.find((l) => l.leg === 'graph_rag')?.ran).toBe(true);
        expect(assembled.contextText).toContain('Cobalt Vault');
        expect(assembled.contextText).not.toContain('opted out of entity extraction');
      } finally {
        await mem2.close();
        await brain2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
