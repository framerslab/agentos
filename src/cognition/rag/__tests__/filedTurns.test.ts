/**
 * A retrieval gives a person their own filed conversation turns and nobody else's, however many of other people's are
 * nearer, beside the documents meant for everybody. Run on the real RetrievalAugmentor and in-memory vector store; only
 * the embeddings are stubbed: a text that says `near` lies on the query.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RetrievalAugmentor } from '../RetrievalAugmentor.js';
import { FILED_TURN_TYPE } from '../filedTurns.js';
import { InMemoryVectorStore } from '../vector_stores/InMemoryVectorStore.js';
import type { IEmbeddingManager } from '../IEmbeddingManager.js';
import type { IVectorStoreManager } from '../IVectorStoreManager.js';
import { RagMemoryCategory, type RagRetrievalOptions } from '../IRetrievalAugmentor.js';
import type { RagCategoryBehavior } from '../../../core/config/RetrievalAugmentorConfiguration.js';

const vectorOf = (text: string) => (text.includes('near') ? [1, 0] : [0.6, 0.8]);
let store: InMemoryVectorStore;
let generateEmbeddings: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  store = new InMemoryVectorStore();
  await store.initialize({ id: 'memory', type: 'in_memory' });
  await store.createCollection('notes', 2);
});

async function augmentor(behavior: Partial<RagCategoryBehavior> = {}): Promise<RetrievalAugmentor> {
  generateEmbeddings = vi.fn(async ({ texts }: { texts: string | string[] }) => ({
    embeddings: [texts].flat().map(vectorOf), modelId: 'stub', providerId: 'stub', usage: { totalTokens: 1 },
  }));
  const made = new RetrievalAugmentor();
  await made.initialize(
    {
      defaultQueryEmbeddingModelId: 'stub',
      categoryBehaviors: Object.keys(behavior).length > 0 ? [{ category: RagMemoryCategory.USER_EXPLICIT_MEMORY, targetDataSourceIds: ['notes'], ...behavior }] : [],
    },
    { generateEmbeddings, getEmbeddingModelInfo: async () => ({ modelId: 'stub', providerId: 'stub', dimension: 2 }), getEmbeddingDimension: async () => 2 } as unknown as IEmbeddingManager,
    { getStoreForDataSource: async () => ({ store, collectionName: 'notes', dimension: 2 }), listDataSourceIds: () => ['notes'] } as unknown as IVectorStoreManager,
  );
  return made;
}

const put = (id: string, textContent: string, metadata: Record<string, string> = {}) => ({ id, embedding: vectorOf(textContent), metadata, textContent });
const turn = (id: string, userId: string, text: string) => put(id, text, { type: FILED_TURN_TYPE, userId });
const contents = async (made: RetrievalAugmentor, options: RagRetrievalOptions) =>
  (await made.retrieveContext('near', { targetDataSourceIds: ['notes'], topK: 3, ...options })).retrievedChunks.map((chunk) => chunk.id).sort();

describe('filed turns in a data source many people share', () => {
  it('come back to the person who said them, beside what is for everybody', async () => {
    const bobs = Array.from({ length: 40 }, (_, i) => turn(`bob-${i}`, 'bob', `near, says Bob ${i}`));
    await store.upsert('notes', [...bobs, turn('alice-1', 'alice', 'far, says Alice'), put('handbook', 'far, for everybody')]);
    const made = await augmentor();

    for (const strategy of ['similarity', 'hybrid', 'mmr'] as const) {
      expect(await contents(made, { forUserId: 'alice', strategy }), strategy).toEqual(['alice-1', 'handbook']);
    }
    expect((await made.retrieveContext('near', { targetDataSourceIds: ['notes'], forUserId: 'alice' })).augmentedContext).not.toContain('Bob');
    expect(await contents(made, { forUserId: 'bob' })).toHaveLength(3);
    // The person is not told to the embedding provider.
    expect(generateEmbeddings.mock.calls.every(([request]) => request.userId === undefined)).toBe(true);
  });

  it('come back to them past more of other people\'s than a wider search passes', async () => {
    const others = Array.from({ length: 260 }, (_, i) => turn(`t-${i}`, `user-${i}`, `near ${i}`));
    await store.upsert('notes', [...others, turn('alice-1', 'alice', 'far, says Alice')]);
    expect(await contents(await augmentor(), { forUserId: 'alice' })).toEqual(['alice-1']);
  });

  it('come back to nobody when the retrieval names nobody, or a visitor', async () => {
    await store.upsert('notes', [turn('g', 'guest', 'near, says a visitor'), turn('b', 'bob', 'near, says Bob'), put('handbook', 'far, for everybody')]);
    const made = await augmentor();
    for (const forUserId of [undefined, '', 'guest', 'anonymous_user']) expect(await contents(made, { forUserId })).toEqual(['handbook']);
  });

  it('come back to a host whose filter names the person', async () => {
    await store.upsert('notes', [turn('a', 'alice', 'near'), turn('b', 'bob', 'near')]);
    const made = await augmentor();
    expect(await contents(made, { metadataFilter: { userId: 'bob' } })).toEqual(['b']);
    expect(await contents(made, { metadataFilter: { userId: 'bob' }, forUserId: 'alice' })).toEqual([]);
  });
});

describe('a category marked isUserSpecific', () => {
  it("returns a document that names a user to that user alone, and one that names nobody to everybody", async () => {
    await store.upsert('notes', [put('a', 'near', { userId: 'alice' }), put('b', 'near', { userId: 'bob' }), put('shared', 'near')]);
    const made = await augmentor({ isUserSpecific: true });
    expect(await contents(made, { forUserId: 'alice' })).toEqual(['a', 'shared']);
    expect(await contents(made, {})).toEqual(['shared']);
    // Without the mark a document's userId is the host's own note, as before.
    expect(await contents(await augmentor(), { forUserId: 'alice' })).toEqual(['a', 'b', 'shared']);
  });
});
