/**
 * @file agentos-filed-turns.e2e.test.ts
 * A persona set up as the memory guide shows files each turn in one data source and reads from the same one. On a runtime
 * from AgentOS.create(), what one person said reaches their own later requests and nobody else's, and a visitor's turn is
 * not filed. The retrieval augmentor and the vector store are the shipped ones; the OpenAI provider class and the
 * embeddings are stubbed, and every text lies on every query.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { requests } = vi.hoisted(() => ({ requests: [] as string[] }));
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', () => {
  const base = { id: 'stub', object: 'chat.completion.chunk', created: 0 };
  class OpenAIProvider {
    readonly providerId = 'openai';
    isInitialized = false;
    async initialize() { this.isInitialized = true; }
    async generateCompletion(_modelId: string, messages: unknown) {
      requests.push(JSON.stringify(messages));
      return { choices: [{ message: { role: 'assistant', content: 'ok' }, finishReason: 'stop' }], responseText: 'ok' };
    }
    async *generateCompletionStream(modelId: string, messages: unknown) {
      requests.push(JSON.stringify(messages));
      yield { ...base, modelId, choices: [], responseTextDelta: 'Noted.' };
      yield { ...base, modelId, isFinal: true, choices: [{ index: 0, message: { role: 'assistant', content: 'Noted.' }, finishReason: 'stop' }] };
    }
    async generateEmbeddings() { return { embeddings: [] }; }
    async listAvailableModels() { return []; }
    async getModelInfo() { return undefined; }
    async checkHealth() { return { isHealthy: true }; }
    async shutdown() {}
  }
  return { OpenAIProvider };
});

import { AgentOS } from '../AgentOS';
import { AgentOSResponseChunkType } from '../types/AgentOSResponse';
import { GuardrailAction } from '../../safety/guardrails/IGuardrailService';
import { RetrievalAugmentor } from '../../cognition/rag/RetrievalAugmentor';
import { InMemoryVectorStore } from '../../cognition/rag/vector_stores/InMemoryVectorStore';
import type { IEmbeddingManager } from '../../cognition/rag/IEmbeddingManager';
import type { IVectorStoreManager } from '../../cognition/rag/IVectorStoreManager';
import type { IPersonaDefinition } from '../../cognition/substrate/personas/IPersonaDefinition';

const SOURCE = 'voice_conversation_summaries';
const persona = {
  id: 'clerk', name: 'Clerk', description: 'Keeps notes.', version: '1.0.0', baseSystemPrompt: 'You are terse.',
  defaultProviderId: 'openai', defaultModelId: 'gpt-4o-mini',
  memoryConfig: {
    enabled: true,
    ragConfig: {
      enabled: true,
      retrievalTriggers: { onUserQuery: true },
      ingestionTriggers: { onTurnSummary: true },
      defaultRetrievalTopK: 5,
      defaultIngestionDataSourceId: SOURCE,
      dataSources: [{ id: SOURCE, dataSourceNameOrId: SOURCE, isEnabled: true, displayName: 'Conversation Summaries' }],
    },
  },
} as unknown as IPersonaDefinition;

let runtime: AgentOS;
let store: InMemoryVectorStore;
beforeEach(async () => {
  requests.length = 0;
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  store = new InMemoryVectorStore();
  await store.initialize({ id: 'memory', type: 'in_memory' });
  await store.createCollection(SOURCE, 2);
  const augmentor = new RetrievalAugmentor();
  await augmentor.initialize(
    { defaultQueryEmbeddingModelId: 'stub', categoryBehaviors: [] },
    {
      generateEmbeddings: async ({ texts }: { texts: string | string[] }) => ({ embeddings: [texts].flat().map(() => [1, 0]), modelId: 'stub', providerId: 'stub', usage: { totalTokens: 1 } }),
      getEmbeddingModelInfo: async () => ({ modelId: 'stub', providerId: 'stub', dimension: 2 }),
      getEmbeddingDimension: async () => 2,
    } as unknown as IEmbeddingManager,
    { getStoreForDataSource: async () => ({ store, collectionName: SOURCE, dimension: 2 }), listDataSourceIds: () => [SOURCE] } as unknown as IVectorStoreManager,
  );
  runtime = await AgentOS.create({
    modelProviderManagerConfig: { providers: [{ providerId: 'openai', enabled: true, isDefault: true, config: { apiKey: 'test' } }] },
    turnPlanning: { enabled: false },
    personas: [persona],
    retrievalAugmentor: augmentor,
  } as never);
});
afterEach(async () => {
  await runtime.shutdown().catch(() => undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** One turn in a session of its own, so nothing of it comes from the conversation's history. */
async function say(userId: string, sessionId: string, textInput: string): Promise<string> {
  const chunks = [];
  for await (const chunk of runtime.processRequest({ userId, sessionId, textInput, selectedPersonaId: persona.id } as never)) chunks.push(chunk);
  expect(chunks.at(-1)).toMatchObject({ type: AgentOSResponseChunkType.FINAL_RESPONSE, finalResponseText: 'Noted.' });
  return requests.at(-1)!;
}

describe('a persona that files its turns and reads them back', () => {
  it('keeps filed turns out of a workflow prompt and a blocked step out of the vector store', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected network request')));
    await say('alice', 'chat', 'The code word is PELICAN.');
    const query = { topK: 50, includeTextContent: true };
    const before = (await store.query(SOURCE, [1, 0], query)).documents;
    expect(JSON.stringify(before)).toContain('PELICAN');
    const definition = {
      id: 'report', displayName: 'Report',
      tasks: [{ id: 'note', name: 'Note', executor: { type: 'gmi', roleId: 'writer', personaId: persona.id } }],
    };
    const evaluateOutput = vi.fn(async () => ({ action: GuardrailAction.BLOCK, reason: 'Withheld.' }));
    await runtime.getExtensionManager().loadPackFromFactory({
      name: 'reports',
      descriptors: [
        { kind: 'workflow', id: definition.id, payload: { definition } },
        { kind: 'guardrail', id: 'withhold', payload: { id: 'withhold', evaluateOutput } },
      ],
    });
    const { workflowId } = await runtime.startWorkflow('report', { userId: 'alice', sessionId: 'chat', textInput: null });
    await vi.waitFor(async () => expect((await runtime.getWorkflow(workflowId))?.status).toBe('errored'), { timeout: 5000, interval: 5 });
    expect(evaluateOutput).toHaveBeenCalled();
    expect(requests.at(-1)).not.toContain('PELICAN');
    expect((await store.query(SOURCE, [1, 0], query)).documents).toEqual(before);
  });

  it("puts a person's turns in their own later requests and in nobody else's", async () => {
    await say('alice', 'a-1', 'My locker code is PELICAN.');
    expect(await say('bob', 'b-1', 'What is the locker code?')).not.toContain('PELICAN');
    expect(await say('alice', 'a-2', 'What is my locker code?')).toContain('PELICAN');
  });

  it("files no turn of a visitor, who shares an id with every other visitor", async () => {
    await say('anonymous_user', 'v-1', 'The visitor code is HERON.');
    expect(await say('anonymous_user', 'v-2', 'What is the visitor code?')).not.toContain('HERON');
    expect((await store.query(SOURCE, [1, 0], { topK: 50 })).documents).toEqual([]);
  });
});
