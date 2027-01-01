import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RetrievalAugmentor } from '../RetrievalAugmentor';
import { VectorStoreManager } from '../VectorStoreManager';
import { IRetrievalAugmentor, RagDocumentInput, RagMemoryCategory, RagRetrievalOptions } from '../IRetrievalAugmentor';
import { RetrievalAugmentorServiceConfig } from '../../../core/config/RetrievalAugmentorConfiguration.js';
// Mock dependencies
import { IEmbeddingManager } from '../IEmbeddingManager';
import { IVectorStoreManager } from '../IVectorStoreManager';
import { IVectorStore } from '../IVectorStore';
import type { HydeLlmCaller } from '../HydeRetriever';

const mockEmbeddingManager: IEmbeddingManager = {
  initialize: vi.fn().mockResolvedValue(undefined),
  generateEmbeddings: vi.fn().mockResolvedValue({
    embeddings: [[0.1, 0.2, 0.3]], modelId: 'test-emb-model', providerId: 'test-emb-provider', usage: { totalTokens: 5 }
  }),
  getEmbeddingModelInfo: vi.fn().mockResolvedValue({ modelId: 'test-emb-model', providerId: 'test-emb-provider', dimension: 3 }),
  getEmbeddingDimension: vi.fn().mockResolvedValue(3),
  checkHealth: vi.fn().mockResolvedValue({ isHealthy: true }),
  shutdown: vi.fn().mockResolvedValue(undefined),
};

const mockVectorStore: IVectorStore = {
  initialize: vi.fn().mockResolvedValue(undefined),
  upsert: vi.fn().mockResolvedValue({ upsertedCount: 1, upsertedIds: ['doc1_chunk_0'] }),
  query: vi.fn().mockResolvedValue({ documents: [{ id: 'doc1_chunk_0', embedding: [0.1,0.2,0.3], similarityScore: 0.9, textContent: 'Test content' }] }),
  hybridSearch: vi.fn().mockResolvedValue({ documents: [{ id: 'doc1_chunk_0', embedding: [0.1,0.2,0.3], similarityScore: 0.95, textContent: 'Hybrid content' }] }),
  delete: vi.fn().mockResolvedValue({ deletedCount: 1 }),
  checkHealth: vi.fn().mockResolvedValue({ isHealthy: true }),
  shutdown: vi.fn().mockResolvedValue(undefined),
  createCollection: vi.fn().mockResolvedValue(undefined),
  collectionExists: vi.fn().mockResolvedValue(true),
};

const mockVectorStoreManager: IVectorStoreManager = {
  initialize: vi.fn().mockResolvedValue(undefined),
  getProvider: vi.fn().mockReturnValue(mockVectorStore),
  getDefaultProvider: vi.fn().mockReturnValue(mockVectorStore),
  getStoreForDataSource: vi.fn().mockResolvedValue({ store: mockVectorStore, collectionName: 'test-collection', dimension: 3 }),
  listProviderIds: vi.fn().mockReturnValue(['mock-store-provider']),
  listDataSourceIds: vi.fn().mockReturnValue(['test-ds-1']),
  checkHealth: vi.fn().mockResolvedValue({ isOverallHealthy: true }),
  shutdownAllProviders: vi.fn().mockResolvedValue(undefined),
};

const mockConfig: RetrievalAugmentorServiceConfig = {
  defaultQueryEmbeddingModelId: 'test-emb-model',
  categoryBehaviors: [], // Keep it simple for basic tests
  // defaultDataSourceId: 'test-ds-1' // This was on RetrievalAugmentorConfig in IRetrievalAugmentor.ts, not ServiceConfig
};


describe('RetrievalAugmentor Functionality', () => {
  let augmentor: IRetrievalAugmentor;

  beforeEach(async () => {
    vi.clearAllMocks();
    augmentor = new RetrievalAugmentor();
    // The actual IRetrievalAugmentor initialize takes RetrievalAugmentorServiceConfig
    // The config in IRetrievalAugmentor.ts was simpler and passed managers directly
    // This needs alignment. For now, using the ServiceConfig from the config file.
    await augmentor.initialize(mockConfig, mockEmbeddingManager, mockVectorStoreManager);
  });

  it('should be defined', () => {
    expect(augmentor).toBeDefined();
  });

  it('should initialize without errors', () => {
    expect(augmentor.augmenterId).toBeDefined();
    // Initialization happens in beforeEach
  });

  it('should ingest a single document', async () => {
    const doc: RagDocumentInput = { id: 'doc1', content: 'This is a test document.' , dataSourceId: 'test-ds-1'};
    const result = await augmentor.ingestDocuments(doc);

    expect(result.processedCount).toBe(1);
    expect(result.ingestedIds?.length).toBe(1); // Assuming chunking and upsert work
    expect(result.ingestedIds).toContain('doc1');
    expect(mockEmbeddingManager.generateEmbeddings).toHaveBeenCalled();
    expect(mockVectorStore.upsert).toHaveBeenCalled();
  });

  it('should retrieve context for a query', async () => {
    const queryText = 'test query';
    const options: RagRetrievalOptions = { targetDataSourceIds: ['test-ds-1'], topK: 1 };
    const result = await augmentor.retrieveContext(queryText, options);

    expect(result.queryText).toBe(queryText);
    expect(result.retrievedChunks.length).toBeGreaterThanOrEqual(0); // Mock returns 1
    if (result.retrievedChunks.length > 0) {
        expect(result.retrievedChunks[0].content).toBe('Test content');
    }
    expect(result.augmentedContext).toBeDefined();
    expect(mockEmbeddingManager.generateEmbeddings).toHaveBeenCalledWith(expect.objectContaining({ texts: queryText }));
    expect(mockVectorStore.query).toHaveBeenCalled();
  });

  it('should use hybridSearch when strategy is hybrid', async () => {
    const queryText = 'test query';
    const result = await augmentor.retrieveContext(queryText, {
      targetDataSourceIds: ['test-ds-1'],
      topK: 1,
      strategy: 'hybrid',
    });

    expect(result.queryText).toBe(queryText);
    expect((mockVectorStore as any).hybridSearch).toHaveBeenCalled();
  });

  it('should request embeddings and more candidates when strategy is mmr', async () => {
    const queryText = 'test query';
    await augmentor.retrieveContext(queryText, {
      targetDataSourceIds: ['test-ds-1'],
      topK: 2,
      strategy: 'mmr',
      strategyParams: { mmrLambda: 0.6 },
    });

    expect(mockVectorStore.query).toHaveBeenCalledWith(
      'test-collection',
      expect.any(Array),
      expect.objectContaining({
        includeEmbedding: true,
        topK: 10, // 2 * 5 candidate multiplier
      }),
    );
  });

  it('should delete by originalDocumentId metadata when removing a document', async () => {
    const result = await augmentor.deleteDocuments(['doc1'], 'test-ds-1');

    expect(result.successCount).toBe(1);
    expect(result.failureCount).toBe(0);
    expect(mockVectorStore.delete).toHaveBeenCalledWith(
      'test-collection',
      undefined,
      { filter: { originalDocumentId: 'doc1' } },
    );
  });

  it('should delete old chunks before ingesting document updates', async () => {
    const deleteSpy = vi
      .spyOn(augmentor as RetrievalAugmentor, 'deleteDocuments')
      .mockResolvedValue({ successCount: 1, failureCount: 0, errors: [] });

    const doc: RagDocumentInput = {
      id: 'doc-update',
      content: 'Updated content for an existing document.',
      dataSourceId: 'test-ds-1',
    };

    const result = await augmentor.updateDocuments(doc, { targetDataSourceId: 'test-ds-1' });

    expect(deleteSpy).toHaveBeenCalledWith(
      ['doc-update'],
      'test-ds-1',
      { ignoreNotFound: true },
    );
    expect(result.processedCount).toBe(1);
    expect(mockVectorStore.upsert).toHaveBeenCalled();
  });
});

describe('RetrievalAugmentor with in-memory sources', () => {
  const documents = [
    { id: 'a', content: 'Public passage', dataSourceId: 'public' },
    { id: 'b', content: 'Restricted passage', dataSourceId: 'restricted' },
  ];
  let manager: VectorStoreManager;
  let augmentor: RetrievalAugmentor;

  beforeEach(async () => {
    manager = new VectorStoreManager();
    const sources = ['public', 'restricted'];
    await manager.initialize({
      managerId: 'test',
      providers: [{ id: 'memory', type: 'in_memory' }],
    }, sources.map(dataSourceId => ({
      dataSourceId,
      displayName: dataSourceId,
      vectorStoreProviderId: 'memory',
      actualNameInProvider: dataSourceId,
      embeddingDimension: 3,
    })));
    for (const source of sources) {
      await manager.getProvider('memory').createCollection!(source, 3);
    }
    augmentor = new RetrievalAugmentor();
    await augmentor.initialize({
      ...mockConfig,
      globalDefaultRetrievalOptions: { topK: 2 },
      categoryBehaviors: [{
        category: RagMemoryCategory.USER_EXPLICIT_MEMORY,
        targetDataSourceIds: ['restricted'],
        defaultRetrievalOptions: {
          topK: 3,
          strategy: 'mmr',
          strategyParams: { mmrLambda: 0.2, custom: { minSimilarityScore: 0.1 } },
          includeEmbeddings: true,
        },
      }],
    }, {
      ...mockEmbeddingManager,
      generateEmbeddings: async ({ texts }) => ({
        embeddings: (Array.isArray(texts) ? texts : [texts]).map(() => [1, 0, 0]),
        modelId: 'test-emb-model',
        providerId: 'test-emb-provider',
        usage: { totalTokens: 1 },
      }),
    }, manager);
  });

  afterEach(async () => {
    await augmentor.shutdown();
    await manager.shutdownAllProviders();
  });

  async function scan(source: string) {
    const { store, collectionName } = await manager.getStoreForDataSource(source);
    return (await store.scanByMetadata!(collectionName, { includeTextContent: true })).documents;
  }

  async function retrieveWith(config: RetrievalAugmentorServiceConfig, options: RagRetrievalOptions) {
    const reader = new RetrievalAugmentor();
    await reader.initialize(config, mockEmbeddingManager, manager);
    try {
      return await reader.retrieveContext('passage', options);
    } finally {
      await reader.shutdown();
    }
  }

  it('writes each document to its own source and isolates queries', async () => {
    const result = await augmentor.ingestDocuments(documents);
    expect(result.effectiveDataSourceIds).toEqual(['public', 'restricted']);
    for (const doc of documents) {
      expect((await scan(doc.dataSourceId)).map(row => row.id)).toEqual([`${doc.id}_chunk_0`]);
    }
    const query = await augmentor.retrieveContext('passage', { targetDataSourceIds: ['public'] });
    expect(query.retrievedChunks.map(chunk => chunk.content)).toEqual(['Public passage']);
  });

  it('continues with the next source when the first rejects the write', async () => {
    await manager.getProvider('memory').deleteCollection!('public');
    const result = await augmentor.ingestDocuments(documents);
    expect(result.failedCount).toBe(1);
    expect(result.errors).toMatchObject([{ documentId: 'a' }]);
    expect(result.ingestedIds).toEqual(['b']);
    expect((await scan('restricted')).map(row => row.id)).toEqual(['b_chunk_0']);
  });

  it.each([
    { chunkSize: 64, chunkOverlap: 0, step: 64, count: 2 },
    { chunkSize: 10, chunkOverlap: 10, step: 5, count: 19 },
    { chunkSize: 64, chunkOverlap: Number.NaN, step: 32, count: 3 },
  ])('covers the text with size $chunkSize and overlap $chunkOverlap', async ({ chunkSize, chunkOverlap, step, count }) => {
    const content = 'abcdefghij'.repeat(10);
    const result = await augmentor.ingestDocuments({ ...documents[0], content }, {
      chunkingStrategy: { type: 'fixed_size', chunkSize, chunkOverlap },
    });
    expect(result.failedCount).toBe(0);
    const chunks = await scan('public');
    expect(chunks).toHaveLength(count);
    chunks.forEach((chunk, i) => {
      expect(chunk.textContent).toBe(content.slice(i * step, i * step + chunkSize));
    });
  });

  it('reports an invalid chunk size as one failed document', async () => {
    const result = await augmentor.ingestDocuments(documents[0], {
      chunkingStrategy: { type: 'fixed_size', chunkSize: -1 },
    });
    expect(result.failedCount).toBe(1);
    expect(result.errors).toMatchObject([{ documentId: 'a', message: expect.stringContaining('chunkSize') }]);
    expect(await scan('public')).toEqual([]);
  });

  it('uses the global count, category count and request override in turn', async () => {
    await augmentor.ingestDocuments(documents.flatMap(doc =>
      [1, 2, 3, 4].map(n => ({ ...doc, id: doc.id + n, content: doc.content + n })),
    ));
    const query = async (targetDataSourceIds: string[], topK?: number) =>
      (await augmentor.retrieveContext('passage', { targetDataSourceIds, topK })).retrievedChunks;

    expect(await query(['public'])).toHaveLength(2);
    expect(await query(['restricted'])).toHaveLength(3);
    expect(await query(['public', 'restricted'])).toHaveLength(3);
    expect(await query(['restricted'], 1)).toHaveLength(1);
  });

  it('uses category MMR and its lambda before cutting to the requested count', async () => {
    const passages = [
      { id: 'a', content: 'First passage', embedding: [1, 0, 0] },
      { id: 'b', content: 'First passage again', embedding: [1, 0.01, 0] },
      { id: 'c', content: 'Another subject', embedding: [0.6, 0.8, 0] },
      { id: 'd', content: 'Below threshold', embedding: [0, 0, 1] },
    ];
    await augmentor.ingestDocuments(passages.map(doc => ({
      ...doc, dataSourceId: 'restricted', embeddingModelId: 'test-emb-model',
    })));
    const options = { targetDataSourceIds: ['restricted'], topK: 2 };
    const similar = await augmentor.retrieveContext('passage', { ...options, strategy: 'similarity' });
    expect(similar.retrievedChunks.map(c => c.originalDocumentId)).toEqual(['a', 'b']);
    const diverse = await augmentor.retrieveContext('passage', options);
    expect(diverse.diagnostics?.strategyUsed).toBe('mmr');
    expect(diverse.retrievedChunks.map(c => c.originalDocumentId)).toEqual(['a', 'c']);
    expect(diverse.retrievedChunks.map(c => c.embedding)).toEqual([[1, 0, 0], [0.6, 0.8, 0]]);
  });

  it('diversifies across all sources and returns embeddings only where requested', async () => {
    await augmentor.ingestDocuments([
      ...Array.from({ length: 10 }, (_, i) => ({ ...documents[0], id: `public-${i}` })),
      { ...documents[1], embedding: [0.6, 0.8, 0], embeddingModelId: 'test-emb-model' },
    ]);
    const result = await augmentor.retrieveContext('passage', {
      targetDataSourceIds: ['public', 'restricted'], topK: 2, strategy: 'mmr',
      strategyParams: { mmrLambda: 0.2 },
    });
    expect(result.retrievedChunks.map(c => c.dataSourceId)).toEqual(['public', 'restricted']);
    expect(result.retrievedChunks[0]).not.toHaveProperty('embedding');
    expect(result.retrievedChunks[1].embedding).toEqual([0.6, 0.8, 0]);
  });

  it('uses vectors from a similarity category when global MMR merges two sources', async () => {
    const store = manager.getProvider('memory');
    await store.upsert('public', [
      { id: 'first', embedding: [0.1, 0.2, 0.3] },
      { id: 'different', embedding: [1, 0, 0] },
    ]);
    await store.upsert('restricted', [{ id: 'duplicate', embedding: [0.1, 0.2, 0.301] }]);
    const result = await retrieveWith({
      ...mockConfig,
      globalDefaultRetrievalOptions: { topK: 2, strategy: 'mmr', strategyParams: { mmrLambda: 0.2 } },
      categoryBehaviors: [{
        category: RagMemoryCategory.USER_EXPLICIT_MEMORY,
        targetDataSourceIds: ['restricted'],
        defaultRetrievalOptions: { strategy: 'similarity' },
      }],
    }, { targetDataSourceIds: ['public', 'restricted'] });
    expect(result.diagnostics).toMatchObject({ strategyUsed: 'mmr' });
    expect(result.retrievedChunks.map(chunk => chunk.id)).toEqual(['first', 'different']);
    for (const chunk of result.retrievedChunks) expect(chunk).not.toHaveProperty('embedding');
  });

  it.each([true, false])('uses the requested defaults and respects either user restriction (first is %s)', async firstPersonal => {
    await manager.getProvider('memory').upsert('restricted', [
      { id: 'other-topic', embedding: [0.1, 0.2, 0.3], metadata: { topic: 'other' } },
      { id: 'other-user', embedding: [0.1, 0.2, 0.3], metadata: { topic: 'notes', userId: 'u2' } },
      { id: 'own', embedding: [0.1, 0.2, 0.2], metadata: { topic: 'notes', userId: 'u1' } },
      { id: 'shared', embedding: [1, 0, 0], metadata: { topic: 'notes' } },
    ]);
    const result = await retrieveWith({
      ...mockConfig,
      categoryBehaviors: [
        {
          category: RagMemoryCategory.SHARED_KNOWLEDGE_BASE, targetDataSourceIds: ['restricted'],
          isUserSpecific: firstPersonal,
          defaultRetrievalOptions: { topK: 3, strategy: 'similarity', metadataFilter: { topic: 'other' } },
        },
        {
          category: RagMemoryCategory.USER_EXPLICIT_MEMORY, targetDataSourceIds: ['restricted'],
          isUserSpecific: !firstPersonal,
          defaultRetrievalOptions: { topK: 1, strategy: 'mmr', metadataFilter: { topic: 'notes' } },
        },
      ],
    }, { targetMemoryCategories: [RagMemoryCategory.USER_EXPLICIT_MEMORY], forUserId: 'u1' });
    expect(result.diagnostics).toMatchObject({ strategyUsed: 'mmr' });
    expect(result.retrievedChunks.map(chunk => chunk.id)).toEqual(['own']);
  });
});

describe('RetrievalAugmentor Reranking', () => {
  let augmentor: RetrievalAugmentor;
  let mockRerankerProvider: any;

  const configWithReranking: RetrievalAugmentorServiceConfig = {
    ...mockConfig,
    rerankerServiceConfig: {
      providers: [{ providerId: 'mock-reranker', defaultModelId: 'test-model' }],
      defaultProviderId: 'mock-reranker',
    },
    defaultRerankerProviderId: 'mock-reranker',
    defaultRerankerModelId: 'test-model',
  };

  beforeEach(async () => {
    vi.clearAllMocks();

    mockRerankerProvider = {
      providerId: 'mock-reranker',
      rerank: vi.fn().mockImplementation(async (input: any) => ({
        results: input.documents.map((doc: any, idx: number) => ({
          id: doc.id,
          content: doc.content,
          relevanceScore: 1 - idx * 0.1, // Assign new scores
          originalScore: doc.originalScore,
          metadata: doc.metadata,
        })),
      })),
      isAvailable: vi.fn().mockResolvedValue(true),
    };

    augmentor = new RetrievalAugmentor();
    await augmentor.initialize(configWithReranking, mockEmbeddingManager, mockVectorStoreManager);
    augmentor.registerRerankerProvider(mockRerankerProvider);
  });

  it('should skip reranking when not enabled', async () => {
    const result = await augmentor.retrieveContext('test query', {
      targetDataSourceIds: ['test-ds-1'],
      // rerankerConfig not enabled
    });

    expect(mockRerankerProvider.rerank).not.toHaveBeenCalled();
    expect(result.diagnostics?.rerankingTimeMs).toBeUndefined();
  });

  it('should apply reranking when enabled', async () => {
    const result = await augmentor.retrieveContext('test query', {
      targetDataSourceIds: ['test-ds-1'],
      rerankerConfig: {
        enabled: true,
      },
    });

    expect(mockRerankerProvider.rerank).toHaveBeenCalled();
    expect(result.diagnostics?.rerankingTimeMs).toBeDefined();
    expect(result.diagnostics?.messages).toContainEqual(
      expect.stringContaining('Reranking applied'),
    );
  });

  it('should use specified provider for reranking', async () => {
    await augmentor.retrieveContext('test query', {
      targetDataSourceIds: ['test-ds-1'],
      rerankerConfig: {
        enabled: true,
        providerId: 'mock-reranker',
        modelId: 'custom-model',
      },
    });

    expect(mockRerankerProvider.rerank).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        providerId: 'mock-reranker',
        modelId: 'custom-model',
      }),
    );
  });

  it('should apply topN after reranking', async () => {
    const result = await augmentor.retrieveContext('test query', {
      targetDataSourceIds: ['test-ds-1'],
      topK: 10, // Get more initially
      rerankerConfig: {
        enabled: true,
        topN: 3, // Reranker returns top 3
      },
    });

    expect(mockRerankerProvider.rerank).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        topN: 3,
      }),
    );
  });

  it('should handle reranking errors gracefully', async () => {
    mockRerankerProvider.rerank.mockRejectedValueOnce(new Error('Reranker API error'));

    const result = await augmentor.retrieveContext('test query', {
      targetDataSourceIds: ['test-ds-1'],
      rerankerConfig: {
        enabled: true,
      },
    });

    // Should return results without reranking
    expect(result.retrievedChunks.length).toBeGreaterThanOrEqual(0);
    expect(result.diagnostics?.messages).toContainEqual(
      expect.stringContaining('Reranking failed'),
    );
  });

  it('should warn when reranking enabled but service not configured', async () => {
    const augmentorNoReranker = new RetrievalAugmentor();
    await augmentorNoReranker.initialize(mockConfig, mockEmbeddingManager, mockVectorStoreManager);

    const result = await augmentorNoReranker.retrieveContext('test query', {
      targetDataSourceIds: ['test-ds-1'],
      rerankerConfig: {
        enabled: true,
      },
    });

    expect(result.diagnostics?.messages).toContainEqual(
      expect.stringContaining('RerankerService not configured'),
    );
  });

  it('maps shared retrieval policy to HyDE, reranking, and topK', async () => {
    const mockPolicyHydeLlmCaller = vi.fn<(hypothetical: string, query: string) => Promise<string>>().mockResolvedValue(
      'Hypothetical answer about test content that matches stored documents.',
    ) as unknown as HydeLlmCaller;
    augmentor.setHydeLlmCaller(mockPolicyHydeLlmCaller);

    const result = await augmentor.retrieveContext('test query', {
      targetDataSourceIds: ['test-ds-1'],
      policy: {
        profile: 'max-recall',
        adaptive: false,
        topK: 3,
        hyde: 'always',
        reranker: 'always',
      },
    });

    expect(result.diagnostics?.policy?.profile).toBe('max-recall');
    expect(result.diagnostics?.hyde).toBeDefined();
    expect(mockPolicyHydeLlmCaller).toHaveBeenCalled();
    expect(mockRerankerProvider.rerank).toHaveBeenCalled();
  });
});

describe('RetrievalAugmentor registerRerankerProvider', () => {
  it('should throw error when RerankerService not configured', async () => {
    const augmentor = new RetrievalAugmentor();
    await augmentor.initialize(mockConfig, mockEmbeddingManager, mockVectorStoreManager);

    expect(() => {
      augmentor.registerRerankerProvider({
        providerId: 'test',
        rerank: vi.fn(),
        isAvailable: vi.fn(),
      });
    }).toThrow('RerankerService not configured');
  });

  it('should register provider when RerankerService is configured', async () => {
    const configWithReranking: RetrievalAugmentorServiceConfig = {
      ...mockConfig,
      rerankerServiceConfig: {
        providers: [{ providerId: 'test' }],
        defaultProviderId: 'test',
      },
    };

    const augmentor = new RetrievalAugmentor();
    await augmentor.initialize(configWithReranking, mockEmbeddingManager, mockVectorStoreManager);

    const mockProvider = {
      providerId: 'test',
      rerank: vi.fn(),
      isAvailable: vi.fn().mockResolvedValue(true),
    };

    expect(() => augmentor.registerRerankerProvider(mockProvider)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// HyDE integration tests
// ---------------------------------------------------------------------------

describe('RetrievalAugmentor HyDE integration', () => {
  let augmentor: RetrievalAugmentor;
  let mockHydeLlmCaller: HydeLlmCaller;

  beforeEach(async () => {
    vi.clearAllMocks();

    mockHydeLlmCaller = vi.fn<(hypothetical: string, query: string) => Promise<string>>().mockResolvedValue(
      'Hypothetical answer about test content that matches stored documents.',
    ) as unknown as HydeLlmCaller;

    augmentor = new RetrievalAugmentor();
    await augmentor.initialize(mockConfig, mockEmbeddingManager, mockVectorStoreManager);
    augmentor.setHydeLlmCaller(mockHydeLlmCaller);
  });

  it('should use HyDE when enabled in options', async () => {
    const result = await augmentor.retrieveContext('What is test?', {
      targetDataSourceIds: ['test-ds-1'],
      hyde: { enabled: true },
    });

    // The LLM caller should have been invoked for hypothesis generation
    expect(mockHydeLlmCaller).toHaveBeenCalledOnce();
    expect(mockHydeLlmCaller).toHaveBeenCalledWith(
      expect.stringContaining('knowledgeable assistant'),
      'What is test?',
    );

    // The embedding manager should embed the hypothesis, NOT the raw query
    expect(mockEmbeddingManager.generateEmbeddings).toHaveBeenCalledWith(
      expect.objectContaining({
        texts: expect.stringContaining('Hypothetical answer'),
      }),
    );

    // Should still return normal results
    expect(result.queryText).toBe('What is test?');
    expect(result.retrievedChunks.length).toBeGreaterThanOrEqual(0);

    // Diagnostics should include HyDE metadata
    expect(result.diagnostics?.hyde).toBeDefined();
    expect(result.diagnostics?.hyde?.hypothesis).toContain('Hypothetical answer');
    expect(result.diagnostics?.hyde?.hypothesisLatencyMs).toBeGreaterThanOrEqual(0);
  });

  it('should skip HyDE when not enabled', async () => {
    const result = await augmentor.retrieveContext('test query', {
      targetDataSourceIds: ['test-ds-1'],
      // hyde not specified
    });

    expect(mockHydeLlmCaller).not.toHaveBeenCalled();
    expect(result.diagnostics?.hyde).toBeUndefined();

    // Should embed the raw query
    expect(mockEmbeddingManager.generateEmbeddings).toHaveBeenCalledWith(
      expect.objectContaining({ texts: 'test query' }),
    );
  });

  it('should use pre-supplied hypothesis without calling LLM', async () => {
    const result = await augmentor.retrieveContext('test query', {
      targetDataSourceIds: ['test-ds-1'],
      hyde: {
        enabled: true,
        hypothesis: 'My pre-generated hypothesis text',
      },
    });

    // LLM caller should NOT be called when hypothesis is pre-supplied
    expect(mockHydeLlmCaller).not.toHaveBeenCalled();

    // Should embed the pre-supplied hypothesis
    expect(mockEmbeddingManager.generateEmbeddings).toHaveBeenCalledWith(
      expect.objectContaining({ texts: 'My pre-generated hypothesis text' }),
    );

    expect(result.diagnostics?.hyde?.hypothesis).toBe('My pre-generated hypothesis text');
    expect(result.diagnostics?.hyde?.hypothesisLatencyMs).toBe(0);
  });

  it('should fall back to direct embedding when no LLM caller registered', async () => {
    const freshAugmentor = new RetrievalAugmentor();
    await freshAugmentor.initialize(mockConfig, mockEmbeddingManager, mockVectorStoreManager);
    // No setHydeLlmCaller call

    const result = await freshAugmentor.retrieveContext('test query', {
      targetDataSourceIds: ['test-ds-1'],
      hyde: { enabled: true },
    });

    // Should fall back to direct query embedding
    expect(mockEmbeddingManager.generateEmbeddings).toHaveBeenCalledWith(
      expect.objectContaining({ texts: 'test query' }),
    );

    expect(result.diagnostics?.hyde).toBeUndefined();
    expect(result.diagnostics?.messages).toContainEqual(
      expect.stringContaining('no LLM caller registered'),
    );
  });

  it('should fall back to direct embedding when HyDE embedding fails', async () => {
    // Make the first generateEmbeddings call return empty (HyDE path),
    // but the second call (fallback) return valid embeddings
    (mockEmbeddingManager.generateEmbeddings as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({
        embeddings: [[]],
        modelId: 'test-emb-model',
        providerId: 'test-emb-provider',
        usage: { totalTokens: 0 },
      })
      .mockResolvedValueOnce({
        embeddings: [[0.1, 0.2, 0.3]],
        modelId: 'test-emb-model',
        providerId: 'test-emb-provider',
        usage: { totalTokens: 5 },
      });

    const result = await augmentor.retrieveContext('test query', {
      targetDataSourceIds: ['test-ds-1'],
      hyde: { enabled: true },
    });

    // Should have been called twice: once for HyDE (failed), once for fallback
    expect(mockEmbeddingManager.generateEmbeddings).toHaveBeenCalledTimes(2);

    // Should still return results from the fallback path
    expect(result.retrievedChunks.length).toBeGreaterThanOrEqual(0);
    expect(result.diagnostics?.messages).toContainEqual(
      expect.stringContaining('Falling back to direct query embedding'),
    );
  });

  it('should record HyDE in audit trail when audit is enabled', async () => {
    const result = await augmentor.retrieveContext('test query', {
      targetDataSourceIds: ['test-ds-1'],
      hyde: { enabled: true },
      includeAudit: true,
    });

    expect(result.auditTrail).toBeDefined();
    const hydeOp = result.auditTrail?.operations.find(
      (op) => op.operationType === 'hyde',
    );
    expect(hydeOp).toBeDefined();
    expect(hydeOp?.hydeDetails?.hypothesis).toContain('Hypothetical answer');
  });
});
