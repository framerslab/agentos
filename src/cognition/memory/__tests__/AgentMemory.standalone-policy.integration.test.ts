import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { IEmbeddingManager } from '../../../core/embeddings/IEmbeddingManager.js';
import { InMemoryVectorStore } from '../../rag/vector_stores/InMemoryVectorStore.js';
import { AgentMemory } from '../AgentMemory.js';
import type { MemoryTrace } from '../core/types.js';
import { Memory } from '../io/facade/Memory.js';
import { Brain } from '../retrieval/store/Brain.js';
import { MemoryStore } from '../retrieval/store/MemoryStore.js';
import { SqlKnowledgeGraph } from '../retrieval/store/SqlKnowledgeGraph.js';

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'standalone-policy-'));
  path = join(dir, 'brain.sqlite');
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('AgentMemory.sqlite after reopening the file', () => {
  let memory: AgentMemory;

  beforeEach(async () => {
    memory = await AgentMemory.sqlite({ path });
  });

  afterEach(async () => memory.shutdown());

  async function reopen(): Promise<void> {
    await memory.shutdown();
    memory = await AgentMemory.sqlite({ path });
  }

  it('checks every requested use and keeps the first source of repeated words', async () => {
    const inference = 'Membership inferred';
    const result = 'Membership confirmed';
    expect((await memory.remember(inference, { sourceType: 'agent_inference' })).success).toBe(true);
    expect((await memory.remember(result, { sourceType: 'tool_result' })).success).toBe(true);
    await reopen();

    const repeated = await memory.remember(inference, { sourceType: 'tool_result' });
    expect(repeated.trace).toMatchObject({ provenance: { sourceType: 'agent_inference' } });
    const personal = await memory.recall('membership', { usableFor: 'personalization' });
    expect(personal.memories.map((trace) => trace.content).sort()).toEqual([result, inference]);
    const auth = await memory.recall('membership', { usableFor: 'authorization' });
    expect(auth.memories.map((trace) => trace.content)).toEqual([result]);
    const both = await memory.recall('membership', { usableFor: ['personalization', 'factClaim'] });
    expect(both.memories.map((trace) => trace.content)).toEqual([result]);
  });

  it('excludes a row written without a source from authorization', async () => {
    expect((await memory.remember('Membership pending')).success).toBe(true);
    await reopen();

    expect((await memory.recall('membership')).memories).toHaveLength(1);
    expect((await memory.recall('membership', { usableFor: 'authorization' })).memories).toHaveLength(0);
  });

  it('looks past ten higher ranked inferences before applying a limit of one', async () => {
    for (let i = 0; i < 10; i++) {
      const saved = await memory.remember(`Membership candidate ${i}`, { sourceType: 'agent_inference' });
      expect(saved.success).toBe(true);
    }
    const allowed = 'Membership confirmed today';
    expect((await memory.remember(allowed, { sourceType: 'tool_result', importance: 0.01 })).success).toBe(true);
    await reopen();

    const all = await memory.recall('membership', { limit: 11 });
    expect(all.memories).toHaveLength(11);
    expect(all.memories[10].content).toBe(allowed);
    const auth = await memory.recall('membership', { usableFor: 'authorization', limit: 1 });
    expect(auth.memories.map((trace) => trace.content)).toEqual([allowed]);
  });
});

it('Memory.recall reads the source, confidence and custom policy written by MemoryStore.store', async () => {
  const now = Date.now();
  const trace: MemoryTrace = {
    id: 'record', type: 'semantic', scope: 'user', scopeId: 'u1',
    content: 'Membership confirmed', entities: [], tags: [],
    provenance: { sourceType: 'tool_result', sourceTimestamp: now, confidence: 0.62, verificationCount: 2 },
    policy: { usableForAuthorization: false, usableForPersonalization: false, usableForFactClaim: true },
    emotionalContext: { valence: 0, arousal: 0, dominance: 0, intensity: 0, gmiMood: 'neutral' },
    encodingStrength: 1, stability: 1, retrievalCount: 0, lastAccessedAt: now,
    accessCount: 0, reinforcementInterval: 0, associatedTraceIds: [],
    createdAt: now, updatedAt: now, isActive: true,
  };
  const brain = await Brain.openSqlite(path);
  try {
    const vectorStore = new InMemoryVectorStore();
    await vectorStore.initialize({ id: 'policy', type: 'in_memory' });
    const store = new MemoryStore({
      vectorStore,
      embeddingManager: { generateEmbeddings: async () => ({ embeddings: [[1, 0]] }) } as unknown as IEmbeddingManager,
      knowledgeGraph: new SqlKnowledgeGraph(brain),
      collectionPrefix: 'cogmem',
    });
    store.setBrain(brain);
    await store.store(trace);
  } finally {
    await brain.close();
  }

  const memory = await Memory.createSqlite(path);
  try {
    const matches = await memory.recall('membership');
    expect(matches.map((match) => match.trace)).toMatchObject([
      { id: trace.id, provenance: trace.provenance, policy: trace.policy },
    ]);
  } finally {
    await memory.close();
  }
});
