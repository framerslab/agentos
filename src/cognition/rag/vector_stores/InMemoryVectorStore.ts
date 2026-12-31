/**
 * @fileoverview Implements an in-memory vector store (`InMemoryVectorStore`)
 * that adheres to the `IVectorStore` interface. This implementation is suitable
 * for development, testing, and scenarios where data persistence across sessions
 * is not required or is handled externally (e.g., via optional file persistence).
 *
 * It supports basic vector operations like upsert, query by similarity, and delete,
 * storing documents and their embeddings directly in memory.
 *
 * Key Features:
 * - Fast operations due to in-memory storage.
 * - No external dependencies for core functionality.
 * - Optional simple file-based persistence for basic session-to-session data retention.
 * - Supports metadata filtering.
 * - Implements cosine similarity for vector searches.
 *
 * @module backend/agentos/rag/vector_stores/InMemoryVectorStore
 * @see ../../IVectorStore.ts for the interface definition.
 * @see ../../../config/VectorStoreConfiguration.ts for `InMemoryVectorStoreConfig`.
 */

import {
  IVectorStore,
  VectorStoreProviderConfig,
  VectorDocument,
  RetrievedVectorDocument,
  QueryOptions,
  QueryResult,
  MetadataScanOptions,
  MetadataScanResult,
  UpsertOptions,
  UpsertResult,
  DeleteOptions,
  DeleteResult,
  CreateCollectionOptions,
  MetadataFilter,
  MetadataValue,
  MetadataFieldCondition,
  MetadataScalarValue,
  PassagePatch,
  SourcePassageRow,
  StoredVector,
} from '../IVectorStore';
import { InMemoryVectorStoreConfig } from '../../../core/config/VectorStoreConfiguration';
import { contentSafeConsole } from '../../../core/logging/contentSafeConsole.js';
import { errorFields } from '../../../core/logging/events.js';
import { GMIError } from '../../../core/utils/errors.js'; // Assuming a GMIError utility
import { uuidv4 } from '../../../core/utils/uuid';

// Node.js built-in modules for optional file persistence
import * as fs from 'fs/promises';
import * as path from 'path';

const PERSISTENCE_ERROR_CODES = new Set([
  'EACCES', 'EIO', 'EISDIR', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'EPERM', 'EROFS',
]);

function persistenceErrorFields(error: unknown): { type: string; code: string } {
  const fields = errorFields(error);
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code === 'string' && PERSISTENCE_ERROR_CODES.has(code)) return { ...fields, code };
  return fields;
}

/**
 * Represents a single collection within the in-memory store.
 * @internal
 */
interface InMemoryCollection {
  name: string;
  dimension: number;
  documents: Map<string, VectorDocument>; // Document ID -> VectorDocument
  similarityMetric: 'cosine' | 'euclidean' | 'dotproduct'; // Store the metric for consistency
}

/**
 * Implements the `IVectorStore` interface using in-memory data structures.
 * Provides a simple, fast vector store primarily for development and testing.
 *
 * @class InMemoryVectorStore
 * @implements {IVectorStore}
 */
export class InMemoryVectorStore implements IVectorStore {
  private config!: InMemoryVectorStoreConfig;
  private collections: Map<string, InMemoryCollection>; // collectionName -> InMemoryCollection
  private isInitialized: boolean = false;
  private readonly providerId: string;
  private warnedAboutPersistPath = false;
  /** The tail of each source's lock queue, by collection and source id. */
  private readonly sourceLocks = new Map<string, Promise<void>>();
  /** The tail of each tenant's lock queue, by collection and tenant id. */
  private readonly tenantLocks = new Map<string, Promise<void>>();

  /**
   * Constructs an InMemoryVectorStore instance.
   * Note: The store is not ready for use until `initialize` is called.
   */
  constructor() {
    this.collections = new Map();
    this.providerId = `in-memory-store-${uuidv4()}`; // Unique ID for this instance
  }

  /**
   * @inheritdoc
   */
  public async initialize(config: VectorStoreProviderConfig): Promise<void> {
    if (this.isInitialized) {
      console.warn(
        `InMemoryVectorStore (ID: ${this.providerId}, Config ID: ${config.id}) already initialized. Re-initializing.`,
      );
      // Potentially clear state or handle re-initialization logic
      this.collections.clear();
    }

    if (config.type !== 'in_memory') {
      throw new GMIError(
        `Invalid configuration type for InMemoryVectorStore: ${config.type}. Expected 'in_memory'.`,
        'CONFIG_ERROR',
      );
    }
    this.config = config as InMemoryVectorStoreConfig;

    if (this.config.persistPath) {
      if (!this.warnedAboutPersistPath) {
        contentSafeConsole.warn('InMemoryVectorStore persistPath is deprecated. Use SqlVectorStore with a file or IndexedDB adapter.');
        this.warnedAboutPersistPath = true;
      }
      try {
        await this.loadFromFile(this.config.persistPath);
        contentSafeConsole.info('Loaded persisted in-memory vectors.');
      } catch (error) {
        const fields = persistenceErrorFields(error);
        if (fields.code === 'ENOENT') {
          contentSafeConsole.info('The vector persistence file is absent. Starting with an empty store.');
        } else {
          contentSafeConsole.warn('Could not load persisted vectors. Starting with an empty store.', fields);
        }
      }
    }

    this.isInitialized = true;
    console.log(
      `InMemoryVectorStore (ID: ${this.providerId}, Config ID: ${this.config.id}) initialized successfully.`,
    );
  }

  /**
   * Ensures that the store has been initialized before use.
   * @private
   * @throws {GMIError} If the store is not initialized.
   */
  private ensureInitialized(): void {
    if (!this.isInitialized) {
      throw new GMIError(
        `InMemoryVectorStore (ID: ${this.providerId}) is not initialized. Call initialize() first.`,
        'NOT_INITIALIZED',
      );
    }
  }

  /**
   * Retrieves a collection or throws an error if not found.
   * @private
   * @param {string} collectionName - The name of the collection.
   * @returns {InMemoryCollection} The collection object.
   * @throws {GMIError} If the collection does not exist.
   */
  private getCollection(collectionName: string): InMemoryCollection {
    this.ensureInitialized();
    const collection = this.collections.get(collectionName);
    if (!collection) {
      throw new GMIError(
        `Collection '${collectionName}' not found in InMemoryVectorStore (ID: ${this.providerId}).`,
        'NOT_FOUND',
        { collectionName },
      );
    }
    return collection;
  }

  /**
   * Creates or replaces an in-memory collection.
   */
  public async createCollection(
    collectionName: string,
    dimension: number,
    options?: CreateCollectionOptions,
  ): Promise<void> {
    this.ensureInitialized();
    if (this.collections.has(collectionName)) {
      if (options?.overwriteIfExists) {
        console.warn(
          `InMemoryVectorStore (ID: ${this.providerId}): Collection '${collectionName}' already exists and will be overwritten.`,
        );
      } else {
        throw new GMIError(
          `Collection '${collectionName}' already exists in InMemoryVectorStore (ID: ${this.providerId}).`,
          'ALREADY_EXISTS',
          { collectionName },
        );
      }
    }

    if (dimension <= 0) {
      throw new GMIError(
        `Invalid dimension for collection '${collectionName}': ${dimension}. Must be positive.`,
        'VALIDATION_ERROR',
        { dimension }
      );
    }

    this.collections.set(collectionName, {
      name: collectionName,
      dimension,
      documents: new Map(),
      similarityMetric: options?.similarityMetric || this.config.similarityMetric || 'cosine',
    });
    console.log(
      `InMemoryVectorStore (ID: ${this.providerId}): Collection '${collectionName}' created with dimension ${dimension}.`,
    );
  }

  /**
   * @inheritdoc
   */
  public async collectionExists(collectionName: string): Promise<boolean> {
    this.ensureInitialized();
    return this.collections.has(collectionName);
  }

  /**
   * @inheritdoc
   */
  public async deleteCollection(collectionName: string): Promise<void> {
    this.ensureInitialized();
    if (!this.collections.has(collectionName)) {
      console.warn(
        `InMemoryVectorStore (ID: ${this.providerId}): Attempted to delete non-existent collection '${collectionName}'.`,
      );
      return; // Or throw NOT_FOUND error, for now, be lenient.
    }
    this.collections.delete(collectionName);
    console.log(
      `InMemoryVectorStore (ID: ${this.providerId}): Collection '${collectionName}' deleted.`,
    );
  }

  /**
   * @inheritdoc
   */
  public async upsert(
    collectionName: string,
    documents: VectorDocument[],
    options?: UpsertOptions,
  ): Promise<UpsertResult> {
    const collection = this.getCollection(collectionName);
    let upsertedCount = 0;
    const upsertedIds: string[] = [];
    const errors: Array<{ id: string; message: string; details?: any }> = [];

    for (const doc of documents) {
      if (doc.embedding.length !== collection.dimension) {
        errors.push({
          id: doc.id,
          message: `Document '${doc.id}' embedding dimension ${doc.embedding.length} does not match collection '${collectionName}' dimension ${collection.dimension}.`,
        });
        continue;
      }
      if (!collection.documents.has(doc.id) || (options?.overwrite !== false)) {
        collection.documents.set(doc.id, { ...doc }); // Store a copy
        upsertedCount++;
        upsertedIds.push(doc.id);
      } else {
        // Document exists and overwrite is false
        errors.push({
          id: doc.id,
          message: `Document '${doc.id}' already exists and overwrite is disabled.`,
          details: { reason: 'NO_OVERWRITE' }
        });
      }
    }

    return {
      upsertedCount,
      upsertedIds,
      failedCount: errors.length,
      errors: errors.length > 0 ? errors : undefined,
    };
  }

  /**
   * @inheritdoc
   */
  public async query(
    collectionName: string,
    queryEmbedding: number[],
    options?: QueryOptions,
  ): Promise<QueryResult> {
    const collection = this.getCollection(collectionName);
    const topK = options?.topK ?? 10;

    if (queryEmbedding.length !== collection.dimension) {
      throw new GMIError(
        `Query embedding dimension ${queryEmbedding.length} does not match collection '${collectionName}' dimension ${collection.dimension}.`,
        'VALIDATION_ERROR',
      );
    }

    const candidates: RetrievedVectorDocument[] = [];
    for (const doc of collection.documents.values()) {
      if (options?.filter && !this.matchesFilter(doc, options.filter)) {
        continue;
      }

      let similarityScore: number;
      switch (collection.similarityMetric) {
          // Add Euclidean and Dotproduct if needed, for now, cosine is common.
          case 'cosine':
          default:
            similarityScore = this.cosineSimilarity(queryEmbedding, doc.embedding);
            break;
      }


      if (options?.minSimilarityScore && similarityScore < options.minSimilarityScore) {
        continue;
      }

      // Construct the document to return based on include options
      const retrievedDoc: Partial<RetrievedVectorDocument> = {
        id: doc.id,
        similarityScore,
      };
      if (options?.includeEmbedding) retrievedDoc.embedding = doc.embedding;
      if (options?.includeMetadata !== false && doc.metadata) retrievedDoc.metadata = doc.metadata; // Default true
      if (options?.includeTextContent && doc.textContent) retrievedDoc.textContent = doc.textContent;


      candidates.push(retrievedDoc as RetrievedVectorDocument);
    }

    // Sort by similarity score in descending order
    candidates.sort((a, b) => b.similarityScore - a.similarityScore);

    return {
      documents: candidates.slice(0, topK),
      queryId: `inmemory-query-${uuidv4()}`,
    };
  }

  public async scanByMetadata(
    collectionName: string,
    options?: MetadataScanOptions,
  ): Promise<MetadataScanResult> {
    const collection = this.getCollection(collectionName);
    const limit = Math.max(1, options?.limit ?? 100);
    const documents: RetrievedVectorDocument[] = [];

    for (const doc of collection.documents.values()) {
      if (options?.filter && !this.matchesFilter(doc, options.filter)) {
        continue;
      }

      const scannedDoc: RetrievedVectorDocument = {
        id: doc.id,
        embedding: options?.includeEmbedding ? doc.embedding : [],
        similarityScore: 1,
      };

      if (options?.includeMetadata !== false && doc.metadata) {
        scannedDoc.metadata = doc.metadata;
      }
      if (options?.includeTextContent && doc.textContent) {
        scannedDoc.textContent = doc.textContent;
      }

      documents.push(scannedDoc);
      if (documents.length >= limit) break;
    }

    return {
      documents,
      stats: { returnedCount: documents.length },
    };
  }

  /**
   * @inheritdoc
   */
  public async delete(
    collectionName: string,
    ids?: string[],
    options?: DeleteOptions,
  ): Promise<DeleteResult> {
    const collection = this.getCollection(collectionName);
    let deletedCount = 0;
    const errors: Array<{ id?: string; message: string; details?: any }> = [];

    if (options?.deleteAll && !ids && !options.filter) {
      deletedCount = collection.documents.size;
      collection.documents.clear();
      console.warn(`InMemoryVectorStore (ID: ${this.providerId}): All documents deleted from collection '${collectionName}'.`);
      return { deletedCount };
    }

    if (ids) {
      for (const id of ids) {
        if (collection.documents.delete(id)) {
          deletedCount++;
        } else {
          // Optionally log or add to minor errors if ID not found
        }
      }
    }

    if (options?.filter) {
      const filter = options.filter;
      const idsToDelete: string[] = [];
      for (const doc of collection.documents.values()) {
        if (this.matchesFilter(doc, filter)) {
          idsToDelete.push(doc.id);
        }
      }
      for (const id of idsToDelete) {
        if (collection.documents.delete(id)) {
          deletedCount++;
        }
      }
    }
    // Note: If both ids and filter are provided, current logic processes ids first, then filter on remaining.
    // Behavior might need refinement based on desired interaction between ids and filter.

    return {
      deletedCount,
      failedCount: errors.length > 0 ? errors.length : undefined,
      errors: errors.length > 0 ? errors : undefined,
    };
  }

  /** The id and metadata of each document of a source, ordered by id, with no vector and no text. */
  public async listSourcePassages(collectionName: string, sourceId: string): Promise<SourcePassageRow[]> {
    const collection = this.getCollection(collectionName);
    return [...collection.documents.values()]
      .filter((doc) => doc.metadata?.sourceId === sourceId)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((doc) => ({ id: doc.id, metadata: { ...(doc.metadata ?? {}) } }));
  }

  /** Replaces each document's whole metadata, and its text where given, keeping its vector. Absent ids are skipped. */
  public async patchPassages(collectionName: string, rows: PassagePatch[]): Promise<{ updatedCount: number }> {
    const collection = this.getCollection(collectionName);
    let updatedCount = 0;
    for (const row of rows) {
      const doc = collection.documents.get(row.id);
      if (!doc) continue;
      collection.documents.set(row.id, {
        ...doc,
        metadata: { ...row.metadata },
        ...(row.textContent !== undefined ? { textContent: row.textContent } : {}),
      });
      updatedCount += 1;
    }
    return { updatedCount };
  }

  /** Fetch documents by primary key without similarity ranking. */
  public async fetchByIds(
    collectionName: string,
    ids: string[],
    options?: { includeMetadata?: boolean; includeTextContent?: boolean },
  ): Promise<RetrievedVectorDocument[]> {
    if (ids.length === 0) return [];
    const collection = this.getCollection(collectionName);
    const found: RetrievedVectorDocument[] = [];
    for (const id of new Set(ids)) {
      const doc = collection.documents.get(id);
      if (!doc) continue;
      found.push({
        id: doc.id,
        similarityScore: 0,
        embedding: [],
        ...(options?.includeMetadata !== false && doc.metadata
          ? { metadata: { ...doc.metadata } }
          : {}),
        ...(options?.includeTextContent !== false && doc.textContent !== undefined
          ? { textContent: doc.textContent }
          : {}),
      });
    }
    return found;
  }

  /** The vectors of the documents among `ids` that `filter` admits. */
  public async fetchVectors(collectionName: string, ids: string[], filter: MetadataFilter): Promise<StoredVector[]> {
    const collection = this.getCollection(collectionName);
    const found: StoredVector[] = [];
    for (const id of new Set(ids)) {
      const doc = collection.documents.get(id);
      if (doc && this.matchesFilter(doc, filter)) found.push({ id, embedding: [...doc.embedding], metadata: { ...(doc.metadata ?? {}) } });
    }
    return found;
  }

  /**
   * Runs `work` after every earlier holder of the same source's lock has finished, and holds the lock until `work`
   * settles. With `options.tenantId` it first takes that tenant's lock as `withTenantLock` does: this store has no
   * shared mode, so the holders of one tenant's lock run one at a time. The store has no transactions: `work`
   * receives the store itself.
   */
  public async withSourceLock<T>(
    collectionName: string,
    sourceId: string,
    work: (store: IVectorStore) => Promise<T>,
    options?: { tenantId?: string },
  ): Promise<T> {
    this.getCollection(collectionName);
    const source = (): Promise<T> => InMemoryVectorStore.hold(this.sourceLocks, `${collectionName}:${sourceId}`, () => work(this));
    const tenantId = options?.tenantId;
    return tenantId === undefined ? source() : InMemoryVectorStore.hold(this.tenantLocks, `${collectionName}:${tenantId}`, source);
  }

  /**
   * Runs `work` after every earlier holder of the same tenant's lock has finished, `withSourceLock` holders given that
   * tenant among them, and holds the lock until `work` settles. `work` receives the store itself.
   */
  public async withTenantLock<T>(collectionName: string, tenantId: string, work: (store: IVectorStore) => Promise<T>): Promise<T> {
    this.getCollection(collectionName);
    return InMemoryVectorStore.hold(this.tenantLocks, `${collectionName}:${tenantId}`, () => work(this));
  }

  /** Runs `work` once every earlier holder of `key` in `locks` has finished, holding `key` until `work` settles. */
  private static async hold<T>(locks: Map<string, Promise<void>>, key: string, work: () => Promise<T>): Promise<T> {
    const before = locks.get(key) ?? Promise.resolve();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = before.then(() => held);
    locks.set(key, tail);
    await before;
    try {
      return await work();
    } finally {
      release();
      if (locks.get(key) === tail) locks.delete(key);
    }
  }

  /**
   * @inheritdoc
   */
  public async checkHealth(): Promise<{ isHealthy: boolean; details?: any }> {
    this.ensureInitialized(); // Basic check
    return {
      isHealthy: true,
      details: {
        providerId: this.providerId,
        configId: this.config.id,
        type: 'in_memory',
        collectionCount: this.collections.size,
        totalDocuments: Array.from(this.collections.values()).reduce(
          (sum, col) => sum + col.documents.size,
          0,
        ),
        persistencePath: this.config.persistPath || 'N/A',
      },
    };
  }

  /**
   * @inheritdoc
   */
  public async shutdown(): Promise<void> {
    this.ensureInitialized();
    if (this.config.persistPath) {
      try {
        await this.saveToFile(this.config.persistPath);
        contentSafeConsole.info('Saved in-memory vectors on shutdown.');
      } catch (error) {
        contentSafeConsole.error('Could not save in-memory vectors on shutdown.', persistenceErrorFields(error));
      }
    }
    this.collections.clear();
    this.isInitialized = false; // Mark as not usable until re-initialized
    console.log(`InMemoryVectorStore (ID: ${this.providerId}) shut down.`);
  }

  /**
   * @inheritdoc
   */
  public async getStats(collectionName?: string): Promise<Record<string, any>> {
    this.ensureInitialized();
    if (collectionName) {
      const collection = this.getCollection(collectionName);
      return {
        collectionName: collection.name,
        documentCount: collection.documents.size,
        dimension: collection.dimension,
        similarityMetric: collection.similarityMetric,
      };
    } else {
      // Store-wide stats
      return {
        providerId: this.providerId,
        configId: this.config.id,
        collectionCount: this.collections.size,
        totalDocuments: Array.from(this.collections.values()).reduce(
          (sum, col) => sum + col.documents.size,
          0,
        ),
      };
    }
  }

  /**
   * Calculates cosine similarity between two vectors.
   * @private
   * @param {number[]} vecA - The first vector.
   * @param {number[]} vecB - The second vector.
   * @returns {number} The cosine similarity (between -1 and 1).
   * @throws {Error} If vectors have different dimensions or are empty.
   */
  private cosineSimilarity(vecA: number[], vecB: number[]): number {
    if (vecA.length !== vecB.length) {
      throw new Error('Vectors must have the same dimensions for cosine similarity.');
    }
    if (vecA.length === 0) {
      throw new Error('Cannot compute cosine similarity for empty vectors.');
    }

    let dotProduct = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < vecA.length; i++) {
      dotProduct += vecA[i] * vecB[i];
      normA += vecA[i] * vecA[i];
      normB += vecB[i] * vecB[i];
    }

    const magnitudeA = Math.sqrt(normA);
    const magnitudeB = Math.sqrt(normB);

    if (magnitudeA === 0 || magnitudeB === 0) {
      // One or both vectors are zero vectors.
      // Cosine similarity is undefined or can be treated as 0 or specific value based on context.
      // For practical purposes in similarity search, if one vector is zero, similarity is minimal.
      return 0;
    }

    return dotProduct / (magnitudeA * magnitudeB);
  }

  /**
   * Checks if a document's metadata matches the provided filter.
   * @private
   * @param {VectorDocument} doc - The document to check.
   * @param {MetadataFilter} filter - The filter to apply.
   * @returns {boolean} True if the document matches, false otherwise.
   */
  private matchesFilter(doc: VectorDocument, filter: MetadataFilter): boolean {
    if (!doc.metadata) {
      // If filter requires fields that don't exist (via $exists: false), it might pass.
      // For simplicity here, if doc has no metadata, it only matches filters that assert non-existence.
      for (const key in filter) {
        const filterValue = filter[key];
        if (typeof filterValue === 'object' && filterValue !== null && (filterValue as MetadataFieldCondition).$exists === true) {
          return false; // Requires existence, but metadata is undefined
        }
         if (typeof filterValue !== 'object' || (filterValue as MetadataFieldCondition).$exists !== false) {
            // If the filter is a direct value or any other condition than $exists: false,
            // and there's no metadata, it doesn't match.
            // This simplified check: for a field to match, metadata must exist.
        }
      }
       // If all filter keys were about $exists: false for fields in an undefined metadata, it could be true.
       // This part of logic could be more nuanced. For now, let's assume if filter has positive assertions, it needs metadata.
       let allExistFalse = true;
       for (const key in filter) {
            const condition = filter[key] as MetadataFieldCondition;
            if (typeof condition !== 'object' || condition.$exists !== false) {
                allExistFalse = false;
                break;
            }
       }
       return allExistFalse; // Only matches if all filters are $exists: false
    }


    for (const key in filter) {
      const docValue = doc.metadata[key];
      const filterValueOrCondition = filter[key];

      if (typeof filterValueOrCondition === 'object' && filterValueOrCondition !== null) {
        // It's a MetadataFieldCondition
        const condition = filterValueOrCondition as MetadataFieldCondition;
        if (!this.evaluateCondition(docValue, condition)) {
          return false; // AND logic: one false condition means no match
        }
      } else {
        // It's a direct scalar match (implicit $eq)
        const filterScalarValue = filterValueOrCondition as MetadataScalarValue;
        if (Array.isArray(docValue)) {
            if (!docValue.includes(filterScalarValue)) return false; // Check if scalar is in doc array
        } else if (docValue !== filterScalarValue) {
          return false;
        }
      }
    }
    return true; // All filter conditions passed
  }

  /**
   * Evaluates a single metadata field condition.
   * @private
   */
  private evaluateCondition(docValue: MetadataValue | undefined, condition: MetadataFieldCondition): boolean {
    if (condition.$exists !== undefined) {
      return condition.$exists === (docValue !== undefined);
    }
    if (docValue === undefined) return false; // Field doesn't exist but condition isn't about existence

    if (condition.$eq !== undefined && docValue !== condition.$eq) return false;
    if (condition.$ne !== undefined && docValue === condition.$ne) return false;

    // Type checks for comparisons
    if (typeof docValue === 'number') {
        if (typeof condition.$gt === 'number' && !(docValue > condition.$gt)) return false;
        if (typeof condition.$gte === 'number' && !(docValue >= condition.$gte)) return false;
        if (typeof condition.$lt === 'number' && !(docValue < condition.$lt)) return false;
        if (typeof condition.$lte === 'number' && !(docValue <= condition.$lte)) return false;
    } else if (typeof docValue === 'string') {
        if (condition.$gt !== undefined && !(docValue > String(condition.$gt))) return false;
        if (condition.$gte !== undefined && !(docValue >= String(condition.$gte))) return false;
        if (condition.$lt !== undefined && !(docValue < String(condition.$lt))) return false;
        if (condition.$lte !== undefined && !(docValue <= String(condition.$lte))) return false;
    }


    if (condition.$in !== undefined) {
        if (!Array.isArray(condition.$in)) return false; // Malformed condition
        if (Array.isArray(docValue)) { // If docValue is an array, check if any element is in $in
            if (!docValue.some(val => (condition.$in as MetadataScalarValue[]).includes(val))) return false;
        } else { // If docValue is scalar
            if (!(condition.$in as MetadataScalarValue[]).includes(docValue as MetadataScalarValue)) return false;
        }
    }
    if (condition.$nin !== undefined) {
        if (!Array.isArray(condition.$nin)) return false; // Malformed condition
         if (Array.isArray(docValue)) { // If docValue is an array, check if all elements are not in $nin
            if (docValue.some(val => (condition.$nin as MetadataScalarValue[]).includes(val))) return false;
        } else { // If docValue is scalar
            if ((condition.$nin as MetadataScalarValue[]).includes(docValue as MetadataScalarValue)) return false;
        }
    }

    if (Array.isArray(docValue)) {
        if (condition.$contains !== undefined) {
            if (!docValue.includes(condition.$contains as MetadataScalarValue)) return false;
        }
        if (condition.$all !== undefined) {
            if (!Array.isArray(condition.$all) || !condition.$all.every(item => docValue.includes(item))) return false;
        }
    } else if (typeof docValue === 'string' && condition.$contains !== undefined && typeof condition.$contains === 'string') {
        if (!docValue.includes(condition.$contains)) return false;
    }


    if (condition.$textSearch !== undefined && typeof docValue === 'string') {
        // Simple case-insensitive substring search for $textSearch
        if (!docValue.toLowerCase().includes(condition.$textSearch.toLowerCase())) return false;
    } else if (condition.$textSearch !== undefined && typeof docValue !== 'string') {
        return false; // $textSearch only applies to string docValues
    }


    return true;
  }

  /**
   * Saves the current state of all collections to a file.
   * @private
   * @param {string} filePath - The path to the file where data will be saved.
   */
  private async saveToFile(filePath: string): Promise<void> {
    const collectionsData: Record<string, Omit<InMemoryCollection, 'documents'> & { documents: [string, VectorDocument][] }> = {};
    for (const [name, collection] of this.collections) {
      collectionsData[name] = {
        name: collection.name,
        dimension: collection.dimension,
        similarityMetric: collection.similarityMetric,
        documents: Array.from(collection.documents.entries()),
      };
    }
    const jsonData = JSON.stringify({ collections: collectionsData, config: this.config });
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, jsonData, 'utf-8');
  }

  /**
   * Loads store state from a file.
   * @private
   * @param {string} filePath - The path to the file from which data will be loaded.
   */
  private async loadFromFile(filePath: string): Promise<void> {
    const jsonData = await fs.readFile(filePath, 'utf-8');
    const data = JSON.parse(jsonData);

    if (data.config) {
        // Config loaded from file might be older or different.
        // For now, let's assume current config passed to initialize() is authoritative for behavior,
        // but a persisted config could inform store structure.
        // this.config = { ...this.config, ...data.config }; // Or merge selectively
    }

    if (data.collections) {
      this.collections.clear();
      for (const name in data.collections) {
        const colData = data.collections[name];
        this.collections.set(name, {
          name: colData.name,
          dimension: colData.dimension,
          similarityMetric: colData.similarityMetric || 'cosine',
          documents: new Map(colData.documents as [string, VectorDocument][]),
        });
      }
    }
  }
}
