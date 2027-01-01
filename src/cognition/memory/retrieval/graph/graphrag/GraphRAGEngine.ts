/**
 * @file GraphRAGEngine.ts
 * @description TypeScript-native GraphRAG engine for AgentOS.
 * Implements entity extraction, graph construction, Louvain community detection,
 * community summarization, and global/local search -- all without Python.
 *
 * Uses:
 * - graphology for graph data structure
 * - graphology-communities-louvain for community detection
 * - IVectorStore (hnswlib or sql) for embedding search
 * - IEmbeddingManager for embeddings
 * - sql-storage-adapter for persistence
 *
 * @module AgentOS/RAG/GraphRAG
 * @version 1.0.0
 */

import { bracedText } from '../../../../../safety/validation/jsonText.js';
import { v4 as uuidv4 } from 'uuid';
import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { contentSafeConsole } from '../../../../../core/logging/contentSafeConsole.js';
import { createContentSafeConsole } from '../../../../../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('cognitive_memory');

/**
 * Lightweight zero-dependency undirected graph fallback used when optional
 * peer dependency `graphology` is not installed. Implements the minimal
 * surface {@link GraphRAGEngine} calls (`addNode`, `hasNode`, `addEdge`,
 * `addEdgeWithKey`, `setEdgeAttribute`, `dropEdge`, `dropNode`, `neighbors`,
 * `order`, `size`).
 *
 * @internal
 */
export class InMemoryUndirectedGraph {
  private readonly nodeAttrs = new Map<string, Record<string, unknown>>();
  private readonly edgeStore = new Map<
    string,
    { source: string; target: string; attrs: Record<string, unknown> }
  >();
  private readonly adjacency = new Map<string, Map<string, string>>();
  private autoEdgeSeq = 0;

  get order(): number {
    return this.nodeAttrs.size;
  }

  get size(): number {
    return this.edgeStore.size;
  }

  hasNode(nodeId: string): boolean {
    return this.nodeAttrs.has(nodeId);
  }

  addNode(nodeId: string, attrs?: Record<string, unknown>): void {
    if (!this.nodeAttrs.has(nodeId)) {
      this.nodeAttrs.set(nodeId, { ...(attrs ?? {}) });
      this.adjacency.set(nodeId, new Map());
    }
  }

  addEdgeWithKey(
    key: string,
    source: string,
    target: string,
    attrs?: Record<string, unknown>,
  ): void {
    if (source === target) return;
    if (!this.nodeAttrs.has(source) || !this.nodeAttrs.has(target)) return;
    const srcAdj = this.adjacency.get(source)!;
    if (srcAdj.has(target)) return;
    this.edgeStore.set(key, { source, target, attrs: { ...(attrs ?? {}) } });
    srcAdj.set(target, key);
    this.adjacency.get(target)!.set(source, key);
  }

  addEdge(source: string, target: string, attrs?: Record<string, unknown>): void {
    const key = `edge-${++this.autoEdgeSeq}`;
    this.addEdgeWithKey(key, source, target, attrs);
  }

  setEdgeAttribute(key: string, attr: string, value: unknown): void {
    const edge = this.edgeStore.get(key);
    if (edge) edge.attrs[attr] = value;
  }

  dropEdge(key: string): void {
    const edge = this.edgeStore.get(key);
    if (!edge) return;
    this.edgeStore.delete(key);
    this.adjacency.get(edge.source)?.delete(edge.target);
    this.adjacency.get(edge.target)?.delete(edge.source);
  }

  dropNode(nodeId: string): void {
    const neighbors = this.adjacency.get(nodeId);
    if (neighbors) {
      for (const edgeKey of [...neighbors.values()]) {
        this.dropEdge(edgeKey);
      }
    }
    this.adjacency.delete(nodeId);
    this.nodeAttrs.delete(nodeId);
  }

  neighbors(nodeId: string): string[] {
    const adj = this.adjacency.get(nodeId);
    return adj ? [...adj.keys()] : [];
  }

  /** @internal Used by {@link fallbackDetectCommunities}. */
  nodes(): string[] {
    return [...this.nodeAttrs.keys()];
  }

  /** @internal Used by {@link fallbackDetectCommunities}. */
  edgeWeight(source: string, target: string, weightAttr = 'weight'): number {
    const key = this.adjacency.get(source)?.get(target);
    if (!key) return 0;
    const raw = this.edgeStore.get(key)?.attrs?.[weightAttr];
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 1;
  }
}

/**
 * Deterministic weighted label-propagation community detector used when
 * optional peer dependency `graphology-communities-louvain` is not installed
 * or when the built-in {@link InMemoryUndirectedGraph} fallback is in use.
 *
 * @internal
 */
export function fallbackDetectCommunities(
  graph: any,
  options?: { getEdgeWeight?: string },
): Record<string, number> {
  const nodeList: string[] =
    typeof graph?.nodes === 'function' ? graph.nodes() : [];
  if (nodeList.length === 0) return {};

  const weightAttr = typeof options?.getEdgeWeight === 'string' ? options.getEdgeWeight : 'weight';
  const sortedNodes = [...nodeList].sort();
  const labelOf = new Map<string, string>();
  for (const id of sortedNodes) labelOf.set(id, id);

  const edgeWeightOf = (a: string, b: string): number => {
    if (typeof graph.edgeWeight === 'function') return graph.edgeWeight(a, b, weightAttr);
    if (typeof graph.edge === 'function' && typeof graph.getEdgeAttribute === 'function') {
      const key = graph.edge(a, b);
      if (key !== undefined) {
        const w = graph.getEdgeAttribute(key, weightAttr);
        if (typeof w === 'number' && Number.isFinite(w) && w > 0) return w;
      }
    }
    return 1;
  };

  // Pre-build weighted adjacency once so each propagation iteration is strictly O(V + E)
  // without repeated neighbor array allocations or edge attribute lookups.
  const adjacency = new Map<string, Array<{ neighbor: string; weight: number }>>();
  for (const nodeId of sortedNodes) {
    const neighbors: string[] = typeof graph.neighbors === 'function' ? graph.neighbors(nodeId) : [];
    if (neighbors.length === 0) continue;
    const weighted: Array<{ neighbor: string; weight: number }> = [];
    for (const nId of neighbors) {
      if (labelOf.has(nId)) {
        weighted.push({ neighbor: nId, weight: edgeWeightOf(nodeId, nId) });
      }
    }
    if (weighted.length > 0) {
      adjacency.set(nodeId, weighted);
    }
  }

  const weights = new Map<string, number>();
  for (let iter = 0; iter < 16; iter++) {
    let changed = false;
    for (const nodeId of sortedNodes) {
      const weightedNeighbors = adjacency.get(nodeId);
      if (!weightedNeighbors) continue;
      weights.clear();
      for (const { neighbor, weight } of weightedNeighbors) {
        const lbl = labelOf.get(neighbor)!;
        weights.set(lbl, (weights.get(lbl) ?? 0) + weight);
      }
      const currentLabel = labelOf.get(nodeId)!;
      let bestLabel = currentLabel;
      let bestWeight = -1;
      for (const [lbl, w] of weights) {
        if (w > bestWeight || (w === bestWeight && lbl < bestLabel)) {
          bestWeight = w;
          bestLabel = lbl;
        }
      }
      if (bestLabel !== currentLabel) {
        labelOf.set(nodeId, bestLabel);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const labelToCommunity = new Map<string, number>();
  let nextIdx = 0;
  const assignments: Record<string, number> = {};
  for (const nodeId of sortedNodes) {
    const lbl = labelOf.get(nodeId)!;
    let cIdx = labelToCommunity.get(lbl);
    if (cIdx === undefined) {
      cIdx = nextIdx++;
      labelToCommunity.set(lbl, cIdx);
    }
    assignments[nodeId] = cIdx;
  }
  return assignments;
}

// Lazy-loaded graphology (optional peer dependency; falls back to built-in undirected graph)
type GraphInstance = import('graphology').default;
type GraphConstructor = new (opts?: Record<string, unknown>) => GraphInstance;
let _GraphCtor: GraphConstructor | undefined;
let _usingFallbackGraph = false;

let _louvain: ((graph: any, options?: any) => Record<string, number>) | undefined;

async function resolveGraph(): Promise<GraphConstructor> {
  if (_GraphCtor) return _GraphCtor;
  try {
    const mod = await import('graphology');
    // graphology's CJS bundle exposes the Graph class as a named
    // export (`Graph`) and leaves `default` undefined; the ESM bundle
    // does ship a default. Fall through both shapes before failing.
    const candidate =
      (mod as any).default ??
      (mod as any).Graph ??
      mod;
    if (typeof candidate === 'function') {
      _GraphCtor = candidate as GraphConstructor;
      _usingFallbackGraph = false;
      return _GraphCtor;
    }
  } catch {
    // Optional peer dependency not installed; fall back to built-in undirected graph.
  }
  _GraphCtor = InMemoryUndirectedGraph as unknown as GraphConstructor;
  _usingFallbackGraph = true;
  return _GraphCtor;
}

/**
 * Selects the community detector matched to `graph`. Never pairs the built-in
 * {@link InMemoryUndirectedGraph} with `graphology-communities-louvain` (whose
 * `isGraph` guard expects full `graphology` internals).
 *
 * @internal
 */
export async function resolveLouvain(graph?: unknown): Promise<NonNullable<typeof _louvain>> {
  if (graph instanceof InMemoryUndirectedGraph) {
    return fallbackDetectCommunities;
  }
  await resolveGraph();
  if (_usingFallbackGraph) {
    return fallbackDetectCommunities;
  }
  if (_louvain) return _louvain;
  try {
    const mod = await import('graphology-communities-louvain');
    const candidate = (mod.default ?? mod) as unknown;
    if (typeof candidate === 'function') {
      _louvain = candidate as NonNullable<typeof _louvain>;
      return _louvain;
    }
  } catch {
    // Optional peer dependency not installed; fall back to deterministic label propagation.
  }
  _louvain = fallbackDetectCommunities;
  return _louvain;
}

/** Upper bound on entities extracted from a single document to prevent quadratic blowup. */
const MAX_ENTITIES_PER_DOCUMENT = 40;
/** Upper bound on co-occurrence relationship pairs materialized per document. */
const MAX_COOCCURRENCE_PAIRS_PER_DOCUMENT = 150;

import type {
  IGraphRAGEngine,
  GraphRAGConfig,
  GraphEntity,
  GraphRelationship,
  GraphCommunity,
  GraphRAGSearchOptions,
  GlobalSearchResult,
  LocalSearchResult,
  ExtractionResult,
} from './IGraphRAG.js';
import type { IVectorStore, VectorDocument, MetadataValue } from '../../../../../core/vector-store/IVectorStore.js';
import type { IEmbeddingManager } from '../../../../../core/embeddings/IEmbeddingManager.js';
import { GMIError, GMIErrorCode } from '../../../../../core/utils/errors.js';

// =============================================================================
// Internal Types
// =============================================================================

interface LLMProvider {
  generateText(prompt: string, options?: { maxTokens?: number; temperature?: number }): Promise<string>;
}

interface PersistenceAdapter {
  transaction?<T>(fn: (trx: PersistenceAdapter) => Promise<T>): Promise<T>;
  kind?: string;
  capabilities?: ReadonlySet<string>;
  /** A brain tracks transactions on its underlying adapter. */
  adapter?: { kind?: string; capabilities?: ReadonlySet<string> };
  exec(script: string): Promise<void>;
  run(statement: string, parameters?: any[]): Promise<{ changes: number }>;
  all<T = unknown>(statement: string, parameters?: any[]): Promise<T[]>;
  get<T = unknown>(statement: string, parameters?: any[]): Promise<T | null>;
}

type DocumentEntityContribution = {
  entityId: string;
  name: string;
  type: string;
  description: string;
  frequency: number;
};

type DocumentRelationshipContribution = {
  relationshipId: string;
  sourceEntityId: string;
  targetEntityId: string;
  type: string;
  description: string;
  weight: number;
};

// =============================================================================
// GraphRAGEngine
// =============================================================================

export class GraphRAGEngine implements IGraphRAGEngine {
  private config!: GraphRAGConfig;
  private isInitialized: boolean = false;

  // Core data stores
  private entities: Map<string, GraphEntity> = new Map();
  private entitiesByNormalizedName: Map<string, GraphEntity> = new Map();
  private relationships: Map<string, GraphRelationship> = new Map();
  private relationshipsByPair: Map<string, GraphRelationship> = new Map();
  /** Incident relationship IDs indexed by entity ID for O(deg(e)) lookup and deletion. */
  private relationshipsByEntity: Map<string, Set<string>> = new Map();
  private communities: Map<string, GraphCommunity> = new Map();
  /** Community IDs indexed by entity ID for O(levels) community lookup during localSearch. */
  private entityToCommunities: Map<string, string[]> = new Map();
  /** True whenever graph topology (nodes, edges, or edge weights) changed since last community detection. */
  private communitiesDirty = false;
  /** Monotonic topology counter preventing `detectCommunities()` from clearing a concurrent topology change. */
  private topologyVersion = 0;
  /** Monotonic mutation counter tracking unpersisted in-memory changes for durable retry safety. */
  private stateVersion = 0;
  private persistenceDirty = false;
  /** Standalone saves run one at a time (see {@link persistAll}). */
  private persistChain: Promise<void> = Promise.resolve();
  /** Community IDs whose LLM summary needs (re-)generation without necessarily reclustering topology. */
  private communitiesNeedingSummary: Set<string> = new Set();
  /** Community IDs with generated summaries whose vector upsert has not yet been confirmed. */
  private communitiesNeedingVector: Set<string> = new Set();
  /** Per-community content revision bumped on invalidation so stale in-flight summaries/vectors are discarded. */
  private communityRevisions: Map<string, number> = new Map();
  /** Shared in-flight community detection promise preventing overlapping rebuilds from duplicating IDs. */
  private communityRebuildPromise: Promise<number> | null = null;
  /** True after a full community rebuild until the community vector collection has been wiped once. */
  private communityVectorResetNeeded = false;
  private ingestedDocumentIds: Set<string> = new Set();
  private ingestedDocumentHashes: Map<string, string> = new Map();
  private documentEntityContributions: Map<string, Map<string, DocumentEntityContribution>> = new Map();
  private documentRelationshipContributions: Map<string, Map<string, DocumentRelationshipContribution>> = new Map();
  /** Entity IDs whose vector embedding/upsert failed transiently and should be retried before search. */
  private pendingEntityEmbeddingIds: Set<string> = new Set();
  /** Monotonic per-entity version stamp preventing stale concurrent retries from overwriting newer vectors. */
  private entityVersionSeq = 0;
  private entityVersions: Map<string, number> = new Map();
  /** Highest entity version confirmed written to `vectorStore`, so obsolete vectors are never ranked. */
  private indexedEntityVersions: Map<string, number> = new Map();
  /** Exact `${name}: ${description}` text confirmed stored in `vectorStore` per entity ID. */
  private entityEmbeddedTexts: Map<string, string> = new Map();
  /** Entities loaded unmodified from disk persistence whose vector store may hold a prior process's version stamp. */
  private loadedUnmodifiedEntityIds: Set<string> = new Set();
  /** Serializes all entity and community vector-store writes/deletes so resets and shutdown drain cleanly. */
  private vectorWriteChain: Promise<void> = Promise.resolve();
  /** Aborted in `shutdown()` and `clear()` so in-flight embedding/indexing batches stop immediately. */
  private shutdownController: AbortController = new AbortController();
  private clearing = false;
  private disposed = false;

  private static pairKey(a: string, b: string): string {
    return a < b ? `${a}\0${b}` : `${b}\0${a}`;
  }

  private static entityEmbeddingText(entity: Pick<GraphEntity, 'name' | 'description'>): string {
    return `${entity.name}: ${entity.description}`;
  }

  private static unwrapSignal(optionsOrSignal?: AbortSignal | { signal?: AbortSignal }): AbortSignal | undefined {
    if (!optionsOrSignal) return undefined;
    if (typeof (optionsOrSignal as AbortSignal).aborted === 'boolean') {
      return optionsOrSignal as AbortSignal;
    }
    return (optionsOrSignal as { signal?: AbortSignal }).signal;
  }

  private static isNotInitializedError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const code = (error as { code?: unknown }).code;
    if (code === GMIErrorCode.NOT_INITIALIZED) return true;
    const message = (error as { message?: unknown }).message;
    return typeof message === 'string' && /is not initialized/i.test(message);
  }

  private markTopologyDirty(): void {
    this.topologyVersion += 1;
    this.communitiesDirty = true;
    this.markPersistenceDirty();
  }

  private markPersistenceDirty(): void {
    this.stateVersion += 1;
    this.persistenceDirty = true;
  }

  private isCancelled(externalSignal?: AbortSignal, lifecycleSignal?: AbortSignal): boolean {
    return (
      Boolean(externalSignal?.aborted) ||
      Boolean(lifecycleSignal?.aborted) ||
      this.shutdownController.signal.aborted ||
      this.clearing ||
      this.disposed ||
      !this.isInitialized
    );
  }

  private hasCurrentEntityVector(entity: GraphEntity): boolean {
    if (!entity.embedding && !this.loadedUnmodifiedEntityIds.has(entity.id)) {
      return false;
    }
    if (this.pendingEntityEmbeddingIds.has(entity.id)) {
      return false;
    }
    const expectedVersion = this.entityVersions.get(entity.id) ?? 0;
    return this.indexedEntityVersions.get(entity.id) === expectedVersion;
  }

  private indexRelationshipForEntities(rel: GraphRelationship): void {
    let srcSet = this.relationshipsByEntity.get(rel.sourceEntityId);
    if (!srcSet) {
      srcSet = new Set();
      this.relationshipsByEntity.set(rel.sourceEntityId, srcSet);
    }
    srcSet.add(rel.id);

    let tgtSet = this.relationshipsByEntity.get(rel.targetEntityId);
    if (!tgtSet) {
      tgtSet = new Set();
      this.relationshipsByEntity.set(rel.targetEntityId, tgtSet);
    }
    tgtSet.add(rel.id);
  }

  private unindexRelationshipForEntities(rel: GraphRelationship): void {
    const srcSet = this.relationshipsByEntity.get(rel.sourceEntityId);
    if (srcSet) {
      srcSet.delete(rel.id);
      if (srcSet.size === 0) this.relationshipsByEntity.delete(rel.sourceEntityId);
    }
    const tgtSet = this.relationshipsByEntity.get(rel.targetEntityId);
    if (tgtSet) {
      tgtSet.delete(rel.id);
      if (tgtSet.size === 0) this.relationshipsByEntity.delete(rel.targetEntityId);
    }
  }

  private rebuildEntityCommunityIndex(): void {
    this.entityToCommunities.clear();
    for (const community of this.communities.values()) {
      for (const entityId of community.entityIds) {
        let ids = this.entityToCommunities.get(entityId);
        if (!ids) {
          ids = [];
          this.entityToCommunities.set(entityId, ids);
        }
        ids.push(community.id);
      }
    }
  }

  private bumpEntityVersion(entityId: string): number {
    const next = ++this.entityVersionSeq;
    this.entityVersions.set(entityId, next);
    this.loadedUnmodifiedEntityIds.delete(entityId);
    return next;
  }

  private serializeVectorWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = this.vectorWriteChain.then(task, task);
    this.vectorWriteChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /**
   * Re-populates an empty entity vector collection directly from SQL-restored entity embeddings
   * without making redundant embedding-provider calls, queuing any unconfirmed entries for retry.
   */
  private async restorePersistedEntityVectors(
    loadedEntitiesWithEmbedding: GraphEntity[],
    collectionNeedsRestore: boolean,
  ): Promise<void> {
    if (loadedEntitiesWithEmbedding.length === 0) return;

    if (!this.vectorStore || !this.config.entityCollectionName || !collectionNeedsRestore) {
      for (const entity of loadedEntitiesWithEmbedding) {
        const version = this.entityVersions.get(entity.id) ?? 0;
        this.indexedEntityVersions.set(entity.id, version);
        this.loadedUnmodifiedEntityIds.add(entity.id);
        this.entityEmbeddedTexts.set(entity.id, GraphRAGEngine.entityEmbeddingText(entity));
      }
      return;
    }

    const vectorStore = this.vectorStore;
    const collection = this.config.entityCollectionName;
    const batchSize = 32;
    for (let i = 0; i < loadedEntitiesWithEmbedding.length; i += batchSize) {
      if (this.disposed || this.clearing || this.shutdownController.signal.aborted) return;
      const batch = loadedEntitiesWithEmbedding.slice(i, i + batchSize);
      const vectorDocs: VectorDocument[] = [];
      const expectedVersions = new Map<string, number>();
      const expectedTexts = new Map<string, string>();
      for (const entity of batch) {
        if (!Array.isArray(entity.embedding) || entity.embedding.length === 0) continue;
        const version = this.entityVersions.get(entity.id) ?? 0;
        const text = GraphRAGEngine.entityEmbeddingText(entity);
        vectorDocs.push({
          id: entity.id,
          embedding: entity.embedding,
          textContent: text,
          metadata: {
            entityName: entity.name,
            entityType: entity.type,
            frequency: entity.frequency,
            entityVersion: version,
          },
        });
        expectedVersions.set(entity.id, version);
        expectedTexts.set(entity.id, text);
      }
      if (vectorDocs.length === 0) continue;

      let confirmedIds = new Set<string>();
      try {
        await this.serializeVectorWrite(async () => {
          if (this.disposed || this.clearing || this.shutdownController.signal.aborted) return;
          const upsertResult = await vectorStore.upsert(collection, vectorDocs);
          const failedIds = new Set((upsertResult?.errors ?? []).map((e) => e.id));
          const succeededIds = Array.isArray(upsertResult?.upsertedIds)
            ? new Set(upsertResult.upsertedIds)
            : (upsertResult?.failedCount ?? 0) === 0 &&
                (upsertResult?.upsertedCount ?? vectorDocs.length) >= vectorDocs.length
              ? new Set(vectorDocs.map((d) => d.id))
              : new Set<string>();
          confirmedIds = new Set(
            vectorDocs
              .map((d) => d.id)
              .filter((id) => !failedIds.has(id) && succeededIds.has(id)),
          );
        });
      } catch {
        confirmedIds = new Set<string>();
      }

      for (const entity of batch) {
        if (confirmedIds.has(entity.id)) {
          const version = expectedVersions.get(entity.id);
          const text = expectedTexts.get(entity.id);
          if (version !== undefined && text !== undefined) {
            this.indexedEntityVersions.set(entity.id, version);
            this.entityEmbeddedTexts.set(entity.id, text);
            this.loadedUnmodifiedEntityIds.delete(entity.id);
            this.pendingEntityEmbeddingIds.delete(entity.id);
          }
        } else if (this.config.generateEntityEmbeddings) {
          entity.embedding = undefined;
          this.indexedEntityVersions.delete(entity.id);
          this.entityEmbeddedTexts.delete(entity.id);
          this.loadedUnmodifiedEntityIds.delete(entity.id);
          this.pendingEntityEmbeddingIds.add(entity.id);
        }
      }
    }
  }

  /**
   * Updates cached community titles/importance on frequency changes and immediately clears
   * summaries (plus queues vector eviction + regeneration) for any community whose entity
   * or relationship descriptions changed while graph topology remained unchanged.
   */
  private refreshOrInvalidateCommunities(
    contentChangedEntityIds: Set<string>,
    frequencyChangedEntityIds: Set<string>,
  ): string[] {
    if (this.communitiesDirty || this.communities.size === 0) {
      return [];
    }

    const collectWithAncestors = (entityIds: Set<string>): Set<string> => {
      const affected = new Set<string>();
      for (const entityId of entityIds) {
        const commIds = this.entityToCommunities.get(entityId);
        if (!commIds) continue;
        for (const commId of commIds) {
          let cursor: string | null = commId;
          while (cursor && !affected.has(cursor)) {
            affected.add(cursor);
            cursor = this.communities.get(cursor)?.parentCommunityId ?? null;
          }
        }
      }
      return affected;
    };

    const freqAffected = collectWithAncestors(frequencyChangedEntityIds);
    if (freqAffected.size > 0 && this.refreshCommunityMetrics(this.communities, freqAffected)) {
      this.markPersistenceDirty();
    }

    const contentAffected = collectWithAncestors(contentChangedEntityIds);
    const invalidatedCommunityIds: string[] = [];
    for (const commId of contentAffected) {
      const community = this.communities.get(commId);
      if (!community) continue;
      this.communityRevisions.set(commId, (this.communityRevisions.get(commId) ?? 0) + 1);
      if (community.summary || community.findings.length > 0) {
        community.summary = '';
        community.findings = [];
        invalidatedCommunityIds.push(commId);
        this.markPersistenceDirty();
      }
      if (this.llmProvider) {
        this.communitiesNeedingSummary.add(commId);
      }
      this.communitiesNeedingVector.delete(commId);
    }

    return invalidatedCommunityIds;
  }

  /**
   * Recomputes `importance` and `title` for the given communities of `communities` (and
   * nothing else) from current entity frequencies, lowest level first so parent communities
   * aggregate refreshed children. Returns true when any value changed.
   */
  private refreshCommunityMetrics(
    communities: Map<string, GraphCommunity>,
    ids: Iterable<string>,
  ): boolean {
    let changed = false;
    const ordered = [...ids]
      .map((id) => communities.get(id))
      .filter((c): c is GraphCommunity => c !== undefined)
      .sort((a, b) => a.level - b.level);
    for (const community of ordered) {
      let importance: number;
      let nextTitle: string;
      if (community.level === 0) {
        importance = community.relationshipIds.length;
        const sortedEntities: GraphEntity[] = [];
        for (const eId of community.entityIds) {
          const entity = this.entities.get(eId);
          if (entity) {
            importance += entity.frequency;
            sortedEntities.push(entity);
          }
        }
        sortedEntities.sort((a, b) => b.frequency - a.frequency);
        nextTitle = sortedEntities.slice(0, 3).map((e) => e.name).join(', ') || community.title;
      } else {
        importance = 0;
        const childTitles: string[] = [];
        for (const childId of community.childCommunityIds) {
          const child = communities.get(childId);
          if (!child) continue;
          importance += child.importance;
          if (child.title) childTitles.push(child.title);
        }
        nextTitle = childTitles.length > 0 ? childTitles.slice(0, 3).join(' + ') : community.title;
      }
      if (community.importance !== importance || community.title !== nextTitle) {
        community.importance = importance;
        community.title = nextTitle;
        changed = true;
      }
    }
    return changed;
  }

  private async deleteStaleVectors(
    deletedEntityIds: string[],
    invalidatedCommunityIds: string[],
  ): Promise<void> {
    if (!this.vectorStore || this.disposed || this.clearing || !this.isInitialized) return;
    const vectorStore = this.vectorStore;
    if (deletedEntityIds.length > 0 && this.config.entityCollectionName) {
      const collection = this.config.entityCollectionName;
      const ids = [...new Set(deletedEntityIds)];
      await this.serializeVectorWrite(async () => {
        if (this.disposed || this.clearing || !this.isInitialized) return;
        try {
          await vectorStore.delete(collection, ids);
        } catch {
          // Best-effort only.
        }
      });
    }
    if (invalidatedCommunityIds.length > 0 && this.config.communityCollectionName) {
      const collection = this.config.communityCollectionName;
      const ids = [...new Set(invalidatedCommunityIds)];
      await this.serializeVectorWrite(async () => {
        if (this.disposed || this.clearing || !this.isInitialized) return;
        try {
          await vectorStore.delete(collection, ids);
        } catch {
          // Best-effort only.
        }
      });
    }
  }

  // Graph structure (graphology — lazy-loaded)
  private graph!: GraphInstance;

  // External dependencies (injected)
  private vectorStore?: IVectorStore;
  private embeddingManager?: IEmbeddingManager;
  private llmProvider?: LLMProvider;
  private persistenceAdapter?: PersistenceAdapter;

  private tablePrefix: string = 'graphrag_';
  private warnedAboutPrefix = false;

  constructor(deps?: {
    vectorStore?: IVectorStore;
    embeddingManager?: IEmbeddingManager;
    llmProvider?: LLMProvider;
    persistenceAdapter?: PersistenceAdapter;
  }) {
    if (deps) {
      this.vectorStore = deps.vectorStore;
      this.embeddingManager = deps.embeddingManager;
      this.llmProvider = deps.llmProvider;
      this.persistenceAdapter = deps.persistenceAdapter;
    }
  }

  private async resolveEmbeddingDimension(): Promise<number> {
    const configured = this.config.embeddingDimension;
    if (typeof configured === 'number' && Number.isFinite(configured) && configured > 0) {
      return configured;
    }

    if (!this.embeddingManager) {
      return 1536;
    }

    try {
      const resp = await this.embeddingManager.generateEmbeddings({
        texts: 'dimension probe',
        modelId: this.config.embeddingModelId,
      });
      const embedding = resp?.embeddings?.[0];
      if (Array.isArray(embedding) && embedding.length > 0) {
        return embedding.length;
      }
    } catch {
      // Fall back to a sensible default.
    }

    return 1536;
  }

  private async hashDocumentContent(content: string): Promise<string> {
    const text = content ?? '';
    const bytes = new TextEncoder().encode(text);

    // Prefer WebCrypto for edge/browser compatibility.
    const subtle = (globalThis as any)?.crypto?.subtle as any;
    if (subtle?.digest) {
      const digest = await subtle.digest('SHA-256', bytes);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }

    // Fallback: Node.js crypto (dynamic import so bundlers can tree-shake it for browsers).
    try {
      const cryptoMod = await import('crypto');
      return cryptoMod.createHash('sha256').update(text).digest('hex');
    } catch {
      // Last-resort: non-cryptographic hash (collision-resistant enough for "skip exact duplicates").
      let hash = 2166136261;
      for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      return `fnv1a32:${(hash >>> 0).toString(16).padStart(8, '0')}`;
    }
  }

  async initialize(config: GraphRAGConfig): Promise<void> {
    if (this.isInitialized) {
      console.warn(`[GraphRAGEngine:${config.engineId}] Re-initializing.`);
      await this.clear();
    }
    this.disposed = false;
    this.clearing = false;
    this.shutdownController = new AbortController();
    this.communitiesDirty = false;
    this.persistenceDirty = false;
    this.communitiesNeedingSummary.clear();
    this.communitiesNeedingVector.clear();
    this.communityRevisions.clear();
    this.communityRebuildPromise = null;
    this.communityVectorResetNeeded = false;

    this.config = {
      entityTypes: ['person', 'organization', 'location', 'event', 'concept', 'technology'],
      maxCommunityLevels: 3,
      minCommunitySize: 2,
      communityResolution: 1.0,
      generateEntityEmbeddings: true,
      entityCollectionName: 'graphrag_entities',
      communityCollectionName: 'graphrag_communities',
      tablePrefix: 'graphrag_',
      ...config,
    };

    this.tablePrefix = this.config.tablePrefix ?? 'graphrag_';
    const GraphCtor = await resolveGraph();
    this.graph = new GraphCtor({ multi: false, type: 'undirected' });

    // Initialize persistence schema if adapter available
    let loadedEntitiesWithEmbedding: GraphEntity[] = [];
    if (this.persistenceAdapter) {
      await this.createPersistenceSchema();
      loadedEntitiesWithEmbedding = await this.loadFromPersistence();
      // A saved graph with no communities was persisted before detection finished
      // (persistAll skips community rows while a rebuild is pending): re-detect on demand.
      // Completed snapshots keep their communities without re-running detection.
      if (this.graph.order >= 2 && this.communities.size === 0) {
        this.communitiesDirty = true;
      }
      if (!this.warnedAboutPrefix && (this.tablePrefix === 'graphrag_' || this.tablePrefix === '')) {
        contentSafeConsole.warn('GraphRAGEngine uses a generic table prefix. Set tablePrefix to separate its tables.');
        this.warnedAboutPrefix = true;
      }
    }

    // Initialize vector store collections
    let entityCollectionNeedsRestore = false;
    if (this.vectorStore && (this.embeddingManager || typeof this.config.embeddingDimension === 'number')) {
      const dim = await this.resolveEmbeddingDimension();
      this.config.embeddingDimension = dim;
      try {
        if (this.vectorStore.createCollection) {
          const entityColExists = await this.vectorStore.collectionExists?.(this.config.entityCollectionName!);
          if (!entityColExists) {
            await this.vectorStore.createCollection(this.config.entityCollectionName!, dim);
            entityCollectionNeedsRestore = true;
          } else if (typeof this.vectorStore.getStats === 'function') {
            const stats = await this.vectorStore.getStats(this.config.entityCollectionName!);
            if (typeof stats?.documentCount === 'number' && stats.documentCount === 0) {
              entityCollectionNeedsRestore = true;
            }
          }
          const communityColExists = await this.vectorStore.collectionExists?.(this.config.communityCollectionName!);
          if (!communityColExists) {
            await this.vectorStore.createCollection(this.config.communityCollectionName!, dim);
          }
        }
      } catch {
        // Collections may already exist
      }
    }

    if (loadedEntitiesWithEmbedding.length > 0) {
      await this.restorePersistedEntityVectors(
        loadedEntitiesWithEmbedding,
        entityCollectionNeedsRestore,
      );
    }

    this.isInitialized = true;
  }

  private ensureInitialized(): void {
    if (!this.isInitialized) {
      throw new GMIError(
        'GraphRAGEngine is not initialized. Call initialize() first.',
        GMIErrorCode.NOT_INITIALIZED,
        undefined,
        'GraphRAGEngine',
      );
    }
  }

  // ===========================================================================
  // Document Ingestion Pipeline
  // ===========================================================================

  async ingestDocuments(
    documents: Array<{ id: string; content: string; metadata?: Record<string, MetadataValue> }>,
    optionsOrSignal?: AbortSignal | { signal?: AbortSignal },
  ): Promise<{
    entitiesExtracted: number;
    relationshipsExtracted: number;
    communitiesDetected: number;
    documentsProcessed: number;
  }> {
    this.ensureInitialized();
    const signal = GraphRAGEngine.unwrapSignal(optionsOrSignal);
    const lifecycleSignal = this.shutdownController.signal;

    if (this.isCancelled(signal, lifecycleSignal)) {
      return {
        entitiesExtracted: 0,
        relationshipsExtracted: 0,
        communitiesDetected: this.communities.size,
        documentsProcessed: 0,
      };
    }

    let totalEntities = 0;
    let totalRelationships = 0;
    let documentsProcessed = 0;
    const entitiesNeedingEmbedding = new Set<string>();
    const deletedEntityIdsForVectorStore: string[] = [];
    const invalidatedCommunityIdSet = new Set<string>();

    // Step 1: Extract entities and relationships from each document
    for (const doc of documents) {
      if (this.isCancelled(signal, lifecycleSignal)) break;

      const contentHash = await this.hashDocumentContent(doc.content);
      if (this.isCancelled(signal, lifecycleSignal)) break;

      const wasIngested = this.ingestedDocumentIds.has(doc.id);
      const previousHash = this.ingestedDocumentHashes.get(doc.id);

      // Skip exact duplicates (same docId + same content hash).
      if (wasIngested && previousHash && previousHash === contentHash) {
        documentsProcessed += 1;
        continue;
      }

      // If this documentId was ingested before, ensure contribution records exist BEFORE
      // running extraction or mutating the graph so cancellation never discards the old doc.
      if (wasIngested) {
        await this.hydrateDocumentContributionsFromPersistence(doc.id);
        if (this.isCancelled(signal, lifecycleSignal)) break;
        if (
          !this.documentEntityContributions.has(doc.id) &&
          !this.documentRelationshipContributions.has(doc.id)
        ) {
          console.warn(
            `[GraphRAGEngine] Skipping update for document '${doc.id}' because previous contribution records are missing. ` +
              `Rebuild the GraphRAG index to enable updates.`,
          );
          documentsProcessed += 1;
          continue;
        }
      }

      const extraction = await this.extractEntitiesAndRelationships(doc.id, doc.content);
      if (
        this.isCancelled(signal, lifecycleSignal) ||
        !this.isInitialized ||
        this.disposed ||
        this.clearing
      ) {
        break;
      }

      const docTouchedEntityIds = new Set<string>();
      const docTouchedRelationshipIds = new Set<string>();

      // Commit replacement (subtract prior contributions + install new contributions) synchronously
      // without any intervening await so cancelled updates never leave a deleted gap.
      if (wasIngested && this.ingestedDocumentIds.has(doc.id)) {
        const removed = this.removeDocumentContributionsSync(doc.id);
        this.ingestedDocumentIds.delete(doc.id);
        for (const id of removed.touchedEntityIds) docTouchedEntityIds.add(id);
        for (const id of removed.touchedRelationshipIds) docTouchedRelationshipIds.add(id);
        for (const id of removed.entitiesNeedingEmbedding) entitiesNeedingEmbedding.add(id);
        for (const id of removed.deletedEntityIds) deletedEntityIdsForVectorStore.push(id);
      }

      documentsProcessed += 1;
      totalEntities += extraction.entities.length;
      totalRelationships += extraction.relationships.length;

      // Merge into graph, tracking canonical IDs so relationships always point at the
      // deduplicated entity IDs (otherwise edges can get dropped on merge).
      const extractedToCanonicalEntityId = new Map<string, string>();
      const docEntityContribs = new Map<string, DocumentEntityContribution>();

      for (const entity of extraction.entities) {
        const canonical = this.mergeEntity(entity);
        extractedToCanonicalEntityId.set(entity.id, canonical.id);
        docTouchedEntityIds.add(canonical.id);
        entitiesNeedingEmbedding.add(canonical.id);

        const frequency = Number.isFinite(entity.frequency) ? entity.frequency : 1;
        const prev = docEntityContribs.get(canonical.id);
        if (prev) {
          prev.frequency += frequency;
          if (!prev.description && entity.description) prev.description = entity.description;
          if (prev.type === 'concept' && entity.type && entity.type !== 'concept') {
            prev.type = entity.type;
          }
        } else {
          docEntityContribs.set(canonical.id, {
            entityId: canonical.id,
            name: canonical.name,
            type: entity.type || canonical.type,
            description: entity.description || '',
            frequency,
          });
        }
      }
      for (const rel of extraction.relationships) {
        const sourceEntityId = extractedToCanonicalEntityId.get(rel.sourceEntityId) ?? rel.sourceEntityId;
        const targetEntityId = extractedToCanonicalEntityId.get(rel.targetEntityId) ?? rel.targetEntityId;
        if (!sourceEntityId || !targetEntityId || sourceEntityId === targetEntityId) continue;

        const canonicalRel = this.mergeRelationship({
          ...rel,
          sourceEntityId,
          targetEntityId,
        });
        if (!canonicalRel) continue;

        docTouchedRelationshipIds.add(canonicalRel.id);

        const docRelContribs =
          this.documentRelationshipContributions.get(doc.id) ?? new Map<string, DocumentRelationshipContribution>();
        const weight = Number.isFinite(rel.weight) ? rel.weight : 1.0;
        const prev = docRelContribs.get(canonicalRel.id);
        if (prev) {
          prev.weight += weight;
          if (!prev.description && rel.description) prev.description = rel.description;
        } else {
          docRelContribs.set(canonicalRel.id, {
            relationshipId: canonicalRel.id,
            sourceEntityId: canonicalRel.sourceEntityId,
            targetEntityId: canonicalRel.targetEntityId,
            type: canonicalRel.type,
            description: rel.description || '',
            weight,
          });
        }
        this.documentRelationshipContributions.set(doc.id, docRelContribs);
      }

      this.documentEntityContributions.set(doc.id, docEntityContribs);
      if (!this.documentRelationshipContributions.has(doc.id)) {
        this.documentRelationshipContributions.set(doc.id, new Map());
      }

      this.ingestedDocumentIds.add(doc.id);
      this.ingestedDocumentHashes.set(doc.id, contentHash);
      this.markPersistenceDirty();

      // Recompute affected aggregates and invalidate stale community summaries synchronously
      // before yielding to the next document so shutdown/cancel cannot persist stale derived data.
      const contentChangedEntityIds = new Set<string>();
      for (const entityId of docTouchedEntityIds) {
        const diff = this.recomputeEntityAggregates(entityId);
        if (diff.contentChanged) contentChangedEntityIds.add(entityId);
      }
      for (const relId of docTouchedRelationshipIds) {
        const relDiff = this.recomputeRelationshipAggregates(relId);
        if (relDiff?.contentChanged) {
          contentChangedEntityIds.add(relDiff.sourceEntityId);
          contentChangedEntityIds.add(relDiff.targetEntityId);
        }
      }
      for (const communityId of this.refreshOrInvalidateCommunities(
        contentChangedEntityIds,
        docTouchedEntityIds,
      )) {
        invalidatedCommunityIdSet.add(communityId);
      }
    }

    const invalidatedCommunityIds = Array.from(invalidatedCommunityIdSet);

    if (deletedEntityIdsForVectorStore.length > 0 || invalidatedCommunityIds.length > 0) {
      await this.deleteStaleVectors(deletedEntityIdsForVectorStore, invalidatedCommunityIds);
    }

    if (this.isCancelled(signal, lifecycleSignal)) {
      return {
        entitiesExtracted: totalEntities,
        relationshipsExtracted: totalRelationships,
        communitiesDetected: this.communities.size,
        documentsProcessed,
      };
    }

    // Step 2: Generate entity embeddings (only for new/changed/pending entities)
    if (
      this.embeddingManager &&
      this.vectorStore &&
      this.config.generateEntityEmbeddings &&
      (entitiesNeedingEmbedding.size > 0 || this.pendingEntityEmbeddingIds.size > 0)
    ) {
      await this.generateEntityEmbeddings(entitiesNeedingEmbedding, false, signal, lifecycleSignal);
    }

    if (this.isCancelled(signal, lifecycleSignal)) {
      return {
        entitiesExtracted: totalEntities,
        relationshipsExtracted: totalRelationships,
        communitiesDetected: this.communities.size,
        documentsProcessed,
      };
    }

    // Step 3 & 4: Re-detect communities when topology changed and finish any pending summaries/vectors
    const communitiesDetected = await this.ensureCommunitiesFresh(signal, lifecycleSignal);

    // Step 5: Persist to database when unpersisted state exists
    if (
      this.persistenceAdapter &&
      this.persistenceDirty &&
      !this.isCancelled(signal, lifecycleSignal)
    ) {
      await this.persistAll();
    }

    return {
      entitiesExtracted: totalEntities,
      relationshipsExtracted: totalRelationships,
      communitiesDetected,
      documentsProcessed,
    };
  }

  async removeDocuments(
    documentIds: string[],
    optionsOrSignal?: AbortSignal | { signal?: AbortSignal },
  ): Promise<{
    documentsRemoved: number;
    communitiesDetected: number;
  }> {
    this.ensureInitialized();
    const signal = GraphRAGEngine.unwrapSignal(optionsOrSignal);
    const lifecycleSignal = this.shutdownController.signal;

    if (this.isCancelled(signal, lifecycleSignal)) {
      return { documentsRemoved: 0, communitiesDetected: this.communities.size };
    }

    const entitiesNeedingEmbedding = new Set<string>();
    const deletedEntityIdsForVectorStore: string[] = [];
    const invalidatedCommunityIdSet = new Set<string>();
    let documentsRemoved = 0;

    const seenIds = new Set<string>();
    for (const rawId of documentIds) {
      if (this.isCancelled(signal, lifecycleSignal)) break;
      if (typeof rawId !== 'string' || rawId.length === 0) continue;
      if (seenIds.has(rawId)) continue;
      seenIds.add(rawId);
      const documentId = rawId;
      if (!this.ingestedDocumentIds.has(documentId)) continue;

      try {
        await this.hydrateDocumentContributionsFromPersistence(documentId);
        if (
          this.isCancelled(signal, lifecycleSignal) ||
          !this.isInitialized ||
          this.disposed ||
          this.clearing
        ) {
          break;
        }
        if (!this.ingestedDocumentIds.has(documentId)) continue;
        const removed = this.removeDocumentContributionsSync(documentId);
        documentsRemoved += 1;
        for (const id of removed.entitiesNeedingEmbedding) entitiesNeedingEmbedding.add(id);
        for (const id of removed.deletedEntityIds) deletedEntityIdsForVectorStore.push(id);
        this.ingestedDocumentIds.delete(documentId);
        this.ingestedDocumentHashes.delete(documentId);
        this.markPersistenceDirty();

        // Synchronously recompute surviving aggregates and invalidate affected communities
        // before yielding to the next document so shutdown/cancel can never persist stale
        // descriptions, embeddings, or community summaries for a committed removal.
        const contentChangedEntityIds = new Set<string>();
        for (const entityId of removed.touchedEntityIds) {
          const diff = this.recomputeEntityAggregates(entityId);
          if (diff.contentChanged) contentChangedEntityIds.add(entityId);
        }
        for (const relId of removed.touchedRelationshipIds) {
          const relDiff = this.recomputeRelationshipAggregates(relId);
          if (relDiff?.contentChanged) {
            contentChangedEntityIds.add(relDiff.sourceEntityId);
            contentChangedEntityIds.add(relDiff.targetEntityId);
          }
        }
        for (const communityId of this.refreshOrInvalidateCommunities(
          contentChangedEntityIds,
          removed.touchedEntityIds,
        )) {
          invalidatedCommunityIdSet.add(communityId);
        }
      } catch (error) {
        console.warn(
          `[GraphRAGEngine] Failed to remove document '${documentId}' contributions: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    const invalidatedCommunityIds = Array.from(invalidatedCommunityIdSet);

    if (deletedEntityIdsForVectorStore.length > 0 || invalidatedCommunityIds.length > 0) {
      await this.deleteStaleVectors(deletedEntityIdsForVectorStore, invalidatedCommunityIds);
    }

    if (this.isCancelled(signal, lifecycleSignal)) {
      return { documentsRemoved, communitiesDetected: this.communities.size };
    }

    if (
      documentsRemoved === 0 &&
      !this.communitiesDirty &&
      this.communitiesNeedingSummary.size === 0 &&
      this.communitiesNeedingVector.size === 0 &&
      !this.communityVectorResetNeeded &&
      this.pendingEntityEmbeddingIds.size === 0 &&
      !this.persistenceDirty
    ) {
      return { documentsRemoved: 0, communitiesDetected: this.communities.size };
    }

    if (
      this.embeddingManager &&
      this.vectorStore &&
      this.config.generateEntityEmbeddings &&
      (entitiesNeedingEmbedding.size > 0 || this.pendingEntityEmbeddingIds.size > 0)
    ) {
      await this.generateEntityEmbeddings(entitiesNeedingEmbedding, false, signal, lifecycleSignal);
    }

    if (this.isCancelled(signal, lifecycleSignal)) {
      return { documentsRemoved, communitiesDetected: this.communities.size };
    }

    const communitiesDetected = await this.ensureCommunitiesFresh(signal, lifecycleSignal);
    if (
      this.persistenceAdapter &&
      this.persistenceDirty &&
      !this.isCancelled(signal, lifecycleSignal)
    ) {
      await this.persistAll();
    }

    return { documentsRemoved, communitiesDetected };
  }

  // ===========================================================================
  // Entity & Relationship Extraction
  // ===========================================================================

  private async extractEntitiesAndRelationships(
    documentId: string,
    content: string,
  ): Promise<ExtractionResult> {
    // If LLM provider available, use LLM-driven extraction
    if (this.llmProvider) {
      return this.llmExtract(documentId, content);
    }

    // Fallback: pattern-based extraction
    return this.patternExtract(documentId, content);
  }

  private async llmExtract(documentId: string, content: string): Promise<ExtractionResult> {
    const entityTypesStr = (this.config.entityTypes ?? []).join(', ');
    const prompt = `Extract all entities and relationships from the following text.

Entity types to look for: ${entityTypesStr}

For each entity, provide:
- name: the entity name
- type: one of [${entityTypesStr}]
- description: brief description of the entity in context

For each relationship, provide:
- source: source entity name
- target: target entity name
- type: relationship type (e.g., "works_for", "located_in", "related_to", "uses", "creates")
- description: brief description of the relationship

Respond in JSON format:
{
  "entities": [{"name": "...", "type": "...", "description": "..."}],
  "relationships": [{"source": "...", "target": "...", "type": "...", "description": "..."}]
}

Text:
${content.slice(0, 8000)}`;

    try {
      const response = await this.llmProvider!.generateText(prompt, {
        maxTokens: 2000,
        temperature: 0,
      });

      // Parse JSON from response
      const jsonMatch = bracedText(response);
      if (!jsonMatch) {
        return this.patternExtract(documentId, content);
      }

      const parsed = JSON.parse(jsonMatch);
      const now = new Date().toISOString();

      const entities: GraphEntity[] = (parsed.entities ?? [])
        .slice(0, MAX_ENTITIES_PER_DOCUMENT)
        .map((e: any) => ({
          id: `entity-${uuidv4().slice(0, 8)}`,
          name: String(e.name || '').trim(),
          type: String(e.type || 'concept').toLowerCase(),
          description: String(e.description || ''),
          properties: {},
          sourceDocumentIds: [documentId],
          frequency: 1,
          createdAt: now,
          updatedAt: now,
        }))
        .filter((e: GraphEntity) => e.name.length > 0);

      // Build name→id map for relationship linking
      const nameToId = new Map<string, string>();
      for (const entity of entities) {
        nameToId.set(entity.name.toLowerCase(), entity.id);
      }

      const relationships: GraphRelationship[] = (parsed.relationships ?? [])
        .map((r: any) => {
          const sourceId = nameToId.get(String(r.source || '').toLowerCase().trim());
          const targetId = nameToId.get(String(r.target || '').toLowerCase().trim());
          if (!sourceId || !targetId || sourceId === targetId) return null;

          return {
            id: `rel-${uuidv4().slice(0, 8)}`,
            sourceEntityId: sourceId,
            targetEntityId: targetId,
            type: String(r.type || 'related_to'),
            description: String(r.description || ''),
            weight: 1.0,
            properties: {},
            sourceDocumentIds: [documentId],
            createdAt: now,
          } as GraphRelationship;
        })
        .filter(Boolean)
        .slice(0, MAX_COOCCURRENCE_PAIRS_PER_DOCUMENT) as GraphRelationship[];

      return { entities, relationships, sourceDocumentId: documentId };
    } catch (_error) {
      // Fallback to pattern extraction on any LLM error
      return this.patternExtract(documentId, content);
    }
  }

  private patternExtract(documentId: string, content: string): ExtractionResult {
    const now = new Date().toISOString();
    const entities: GraphEntity[] = [];
    const relationships: GraphRelationship[] = [];
    const seenNames = new Set<string>();

    // Extract capitalized multi-word entities (proper nouns)
    // Pattern: Capital letter + lowercase letters, optionally followed by more capitalized words
    const properNounPattern = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)\b/g;
    let match;
    while ((match = properNounPattern.exec(content)) !== null) {
      const name = match[1].trim();
      if (name.length < 3 || seenNames.has(name.toLowerCase())) continue;
      seenNames.add(name.toLowerCase());

      entities.push({
        id: `entity-${uuidv4().slice(0, 8)}`,
        name,
        type: 'concept',
        description: this.extractSentenceContext(content, name),
        properties: {},
        sourceDocumentIds: [documentId],
        frequency: this.countOccurrences(content, name),
        createdAt: now,
        updatedAt: now,
      });
      if (entities.length >= MAX_ENTITIES_PER_DOCUMENT) break;
    }

    // Create relationships between entities that appear in the same sentence (bounded per document)
    const sentences = content.split(/[.!?]+/);
    outer: for (const sentence of sentences) {
      const lowerSentence = sentence.toLowerCase();
      const sentenceEntities = entities.filter(e =>
        lowerSentence.includes(e.name.toLowerCase()),
      );
      for (let i = 0; i < sentenceEntities.length; i++) {
        for (let j = i + 1; j < sentenceEntities.length; j++) {
          if (relationships.length >= MAX_COOCCURRENCE_PAIRS_PER_DOCUMENT) break outer;
          relationships.push({
            id: `rel-${uuidv4().slice(0, 8)}`,
            sourceEntityId: sentenceEntities[i].id,
            targetEntityId: sentenceEntities[j].id,
            type: 'related_to',
            description: sentence.trim().slice(0, 200),
            weight: 1.0,
            properties: {},
            sourceDocumentIds: [documentId],
            createdAt: now,
          });
        }
      }
    }

    return { entities, relationships, sourceDocumentId: documentId };
  }

  private extractSentenceContext(text: string, term: string): string {
    const idx = text.toLowerCase().indexOf(term.toLowerCase());
    if (idx === -1) return '';
    const start = Math.max(0, text.lastIndexOf('.', idx) + 1);
    const end = text.indexOf('.', idx + term.length);
    return text.slice(start, end > 0 ? end + 1 : start + 300).trim();
  }

  private countOccurrences(text: string, term: string): number {
    const regex = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    return (text.match(regex) || []).length;
  }

  // ===========================================================================
  // Entity & Relationship Merging (deduplication)
  // ===========================================================================

  private mergeEntity(entity: GraphEntity): GraphEntity {
    // O(1) lookup by normalized entity name (case-insensitive)
    const normalizedName = entity.name.toLowerCase().trim();
    const existing = this.entitiesByNormalizedName.get(normalizedName);

    if (existing) {
      // Merge: update frequency, add source docs, merge descriptions
      existing.frequency += entity.frequency;
      existing.updatedAt = new Date().toISOString();
      for (const docId of entity.sourceDocumentIds) {
        if (!existing.sourceDocumentIds.includes(docId)) {
          existing.sourceDocumentIds.push(docId);
        }
      }

      // Update graph node
      if (!this.graph.hasNode(existing.id)) {
        this.graph.addNode(existing.id, { name: existing.name, type: existing.type });
        this.markTopologyDirty();
      }
      return existing;
    } else {
      // Add new entity
      this.entities.set(entity.id, entity);
      this.entitiesByNormalizedName.set(normalizedName, entity);
      this.bumpEntityVersion(entity.id);
      this.graph.addNode(entity.id, { name: entity.name, type: entity.type });
      this.markTopologyDirty();
      return entity;
    }
  }

  private mergeRelationship(rel: GraphRelationship): GraphRelationship | null {
    // Ensure both entities exist in graph
    if (!this.graph.hasNode(rel.sourceEntityId) || !this.graph.hasNode(rel.targetEntityId)) {
      return null;
    }

    // O(1) lookup for existing edge between the canonical undirected entity pair
    const pKey = GraphRAGEngine.pairKey(rel.sourceEntityId, rel.targetEntityId);
    const existing = this.relationshipsByPair.get(pKey);

    if (existing) {
      // Increase weight for repeated relationships
      if (rel.weight !== 0) {
        existing.weight += rel.weight;
        this.markTopologyDirty();
      }
      for (const docId of rel.sourceDocumentIds) {
        if (!existing.sourceDocumentIds.includes(docId)) {
          existing.sourceDocumentIds.push(docId);
        }
      }
      try {
        (this.graph as any).setEdgeAttribute?.(existing.id, 'weight', existing.weight);
      } catch {
        // Best-effort: edge weight updates improve community detection but are not required.
      }
      return existing;
    } else {
      this.relationships.set(rel.id, rel);
      this.relationshipsByPair.set(pKey, rel);
      this.indexRelationshipForEntities(rel);
      this.markTopologyDirty();
      try {
        (this.graph as any).addEdgeWithKey?.(
          rel.id,
          rel.sourceEntityId,
          rel.targetEntityId,
          { id: rel.id, type: rel.type, weight: rel.weight },
        );
        if (!(this.graph as any).addEdgeWithKey) {
          this.graph.addEdge(rel.sourceEntityId, rel.targetEntityId, {
            id: rel.id,
            type: rel.type,
            weight: rel.weight,
          });
        }
      } catch {
        // Edge may already exist in undirected graph
      }
      return rel;
    }
  }

  // ===========================================================================
  // Entity Embeddings
  // ===========================================================================

  /**
   * Retries embedding and vector-store upserts for entities whose earlier
   * indexing batch failed transiently, without re-ingesting or double-counting
   * document contributions.
   *
   * @returns Number of previously pending entities successfully indexed.
   */
  async retryPendingEntityEmbeddings(
    optionsOrSignal?: AbortSignal | { signal?: AbortSignal },
  ): Promise<number> {
    this.ensureInitialized();
    const signal = GraphRAGEngine.unwrapSignal(optionsOrSignal);
    const lifecycleSignal = this.shutdownController.signal;
    if (
      this.isCancelled(signal, lifecycleSignal) ||
      this.pendingEntityEmbeddingIds.size === 0 ||
      !this.embeddingManager ||
      !this.vectorStore ||
      !this.config.generateEntityEmbeddings
    ) {
      return 0;
    }
    const before = this.pendingEntityEmbeddingIds.size;
    await this.generateEntityEmbeddings(undefined, true, signal, lifecycleSignal);
    return Math.max(0, before - this.pendingEntityEmbeddingIds.size);
  }

  private async generateEntityEmbeddings(
    forceEntityIds?: Set<string>,
    isRetry = false,
    signal?: AbortSignal,
    lifecycleSignal?: AbortSignal,
  ): Promise<void> {
    const effectiveLifecycle = lifecycleSignal ?? this.shutdownController.signal;
    if (this.isCancelled(signal, effectiveLifecycle)) return;
    if (!this.embeddingManager || !this.vectorStore) return;

    // Prune any pending IDs for entities that have since been removed.
    for (const id of [...this.pendingEntityEmbeddingIds]) {
      if (!this.entities.has(id)) this.pendingEntityEmbeddingIds.delete(id);
    }

    // Inspect only pending entities + explicitly touched entities (avoiding an O(E) scan per turn).
    let idsToInspect: Iterable<string>;
    if (isRetry) {
      idsToInspect = [...this.pendingEntityEmbeddingIds];
    } else if (forceEntityIds !== undefined) {
      const merged = new Set<string>(this.pendingEntityEmbeddingIds);
      for (const id of forceEntityIds) merged.add(id);
      idsToInspect = merged;
    } else {
      idsToInspect = this.entities.keys();
    }

    const candidates: Array<{ entityId: string; version: number; text: string }> = [];
    for (const entityId of idsToInspect) {
      const entity = this.entities.get(entityId);
      if (!entity) continue;
      const currentText = GraphRAGEngine.entityEmbeddingText(entity);

      if (isRetry) {
        if (!this.pendingEntityEmbeddingIds.has(entity.id)) continue;
      } else {
        // Skip re-embedding when this entity already has a live vector for the exact same text.
        const hasLiveVector = this.hasCurrentEntityVector(entity);
        if (hasLiveVector && this.entityEmbeddedTexts.get(entity.id) === currentText) {
          continue;
        }
        entity.embedding = undefined;
        this.pendingEntityEmbeddingIds.add(entity.id);
      }

      candidates.push({
        entityId: entity.id,
        version: this.entityVersions.get(entity.id) ?? 0,
        text: currentText,
      });
    }

    if (candidates.length === 0) return;

    // Generate embeddings in batches; serialize vector commits and discard obsolete
    // vectors whose entity version changed or was deleted while embedding ran.
    const batchSize = 32;
    for (let i = 0; i < candidates.length; i += batchSize) {
      if (this.isCancelled(signal, effectiveLifecycle)) return;

      const batch = candidates.slice(i, i + batchSize);
      const texts = batch.map((item) => item.text);

      try {
        const result = await this.embeddingManager.generateEmbeddings({
          texts,
          modelId: this.config.embeddingModelId,
        });

        if (this.isCancelled(signal, effectiveLifecycle)) return;

        await this.serializeVectorWrite(async () => {
          if (this.isCancelled(signal, effectiveLifecycle) || !this.vectorStore) return;
          const vectorDocs: VectorDocument[] = [];
          const expectedVersions = new Map<string, number>();
          const expectedTexts = new Map<string, string>();
          for (let j = 0; j < batch.length; j++) {
            const item = batch[j];
            const embedding = result.embeddings[j];
            if (!Array.isArray(embedding) || embedding.length === 0) continue;
            const currentEntity = this.entities.get(item.entityId);
            if (!currentEntity) continue;
            if ((this.entityVersions.get(item.entityId) ?? 0) !== item.version) continue;
            vectorDocs.push({
              id: currentEntity.id,
              embedding,
              textContent: item.text,
              metadata: {
                entityName: currentEntity.name,
                entityType: currentEntity.type,
                frequency: currentEntity.frequency,
                entityVersion: item.version,
              },
            });
            expectedVersions.set(currentEntity.id, item.version);
            expectedTexts.set(currentEntity.id, item.text);
          }

          if (vectorDocs.length === 0) return;
          if (this.isCancelled(signal, effectiveLifecycle) || !this.vectorStore) return;

          const upsertResult = await this.vectorStore.upsert(this.config.entityCollectionName!, vectorDocs);
          if (this.isCancelled(signal, effectiveLifecycle)) return;

          const failedIds = new Set((upsertResult?.errors ?? []).map((e) => e.id));
          // Respect an explicit `upsertedIds` list verbatim (including `[]` as zero confirmations).
          // Only fall back to confirming the whole batch when `upsertedIds` is omitted and counts confirm all docs.
          const succeededIds = Array.isArray(upsertResult?.upsertedIds)
            ? new Set(upsertResult.upsertedIds)
            : (upsertResult?.failedCount ?? 0) === 0 &&
                (upsertResult?.upsertedCount ?? vectorDocs.length) >= vectorDocs.length
              ? new Set(vectorDocs.map((d) => d.id))
              : new Set<string>();
          for (const doc of vectorDocs) {
            if (failedIds.has(doc.id)) continue;
            if (!succeededIds.has(doc.id)) continue;
            const expectedVersion = expectedVersions.get(doc.id);
            const expectedText = expectedTexts.get(doc.id);
            const currentEntity = this.entities.get(doc.id);
            if (
              currentEntity &&
              expectedVersion !== undefined &&
              expectedText !== undefined &&
              (this.entityVersions.get(doc.id) ?? 0) === expectedVersion
            ) {
              currentEntity.embedding = doc.embedding;
              this.indexedEntityVersions.set(doc.id, expectedVersion);
              this.entityEmbeddedTexts.set(doc.id, expectedText);
              this.pendingEntityEmbeddingIds.delete(doc.id);
              this.markPersistenceDirty();
            }
          }
        });
      } catch (error) {
        if (this.isCancelled(signal, effectiveLifecycle)) {
          return;
        }
        console.warn('[GraphRAGEngine] Failed to generate entity embeddings:', error);
        if (GraphRAGEngine.isNotInitializedError(error)) {
          // Backing dependency is not initialized on a live engine; stop remaining batches after warning once.
          return;
        }
      }
    }
  }

  // ===========================================================================
  // Community Detection (Louvain via graphology)
  // ===========================================================================

  private async ensureCommunitiesFresh(
    signal?: AbortSignal,
    lifecycleSignal?: AbortSignal,
  ): Promise<number> {
    const effectiveLifecycle = lifecycleSignal ?? this.shutdownController.signal;
    while (this.communitiesDirty && !this.isCancelled(signal, effectiveLifecycle)) {
      await this.detectCommunities();
    }
    if (
      this.llmProvider &&
      !this.isCancelled(signal, effectiveLifecycle) &&
      (this.communitiesNeedingSummary.size > 0 ||
        this.communitiesNeedingVector.size > 0 ||
        this.communityVectorResetNeeded)
    ) {
      await this.generateCommunitySummaries(signal, effectiveLifecycle);
    }
    return this.communities.size;
  }

  private async detectCommunities(): Promise<number> {
    if (this.communityRebuildPromise) {
      return this.communityRebuildPromise;
    }
    const run = this.runDetectCommunities().finally(() => {
      if (this.communityRebuildPromise === run) {
        this.communityRebuildPromise = null;
      }
    });
    this.communityRebuildPromise = run;
    return run;
  }

  /**
   * True when a rebuild started at `snapshotTopologyVersion` must not install its result:
   * the engine is shutting down or clearing, or the graph topology changed underneath it.
   */
  private isDetectionInterrupted(snapshotTopologyVersion: number): boolean {
    return (
      this.disposed ||
      this.clearing ||
      this.shutdownController.signal.aborted ||
      this.topologyVersion !== snapshotTopologyVersion
    );
  }

  /**
   * Atomically replaces the community set with a completed rebuild and resets the
   * per-community summary, vector, and revision bookkeeping to match it.
   */
  private installCommunities(next: Map<string, GraphCommunity>): void {
    // Entity frequencies can change during the hierarchy await without a topology change;
    // recompute importance and titles from the current entities before publishing.
    this.refreshCommunityMetrics(next, next.keys());
    this.communities = next;
    this.rebuildEntityCommunityIndex();
    this.communitiesNeedingSummary.clear();
    this.communitiesNeedingVector.clear();
    this.communityRevisions.clear();
    this.communityVectorResetNeeded = true;
    if (this.llmProvider) {
      for (const communityId of next.keys()) {
        this.communitiesNeedingSummary.add(communityId);
      }
    }
    this.communitiesDirty = false;
    this.markPersistenceDirty();
  }

  /**
   * Rebuilds communities into local maps and swaps them in only after the last await.
   * An interrupted rebuild leaves the prior communities in place and `communitiesDirty`
   * set, so the next read or ingest re-runs detection.
   */
  private async runDetectCommunities(): Promise<number> {
    if (this.graph.order < 2) {
      this.installCommunities(new Map());
      return 0;
    }

    // Run community detection matched to the graph backend in use
    const louvainFn = await resolveLouvain(this.graph);
    // Everything from here to the hierarchy await runs synchronously on the current graph.
    const snapshotTopologyVersion = this.topologyVersion;
    if (this.isDetectionInterrupted(snapshotTopologyVersion)) return this.communities.size;
    const next = new Map<string, GraphCommunity>();
    const communityAssignments = louvainFn(this.graph, {
      resolution: this.config.communityResolution ?? 1.0,
      getEdgeWeight: 'weight',
    });

    // Group entities by community
    const communityGroups = new Map<number, string[]>();
    for (const [nodeId, communityId] of Object.entries(communityAssignments)) {
      const cId = communityId as number;
      let group = communityGroups.get(cId);
      if (!group) {
        group = [];
        communityGroups.set(cId, group);
      }
      group.push(nodeId);
    }

    const minSize = this.config.minCommunitySize ?? 2;

    // Single O(E) map from entity ID -> qualifying level-0 community index
    const entityToCommunityIdx = new Map<string, number>();
    const internalRelsByCommunity = new Map<number, string[]>();
    for (const [communityIdx, entityIds] of communityGroups) {
      if (entityIds.length < minSize) continue;
      internalRelsByCommunity.set(communityIdx, []);
      for (const eId of entityIds) {
        entityToCommunityIdx.set(eId, communityIdx);
      }
    }

    // Single O(R) pass over relationships to collect internal edges per community
    for (const [relId, rel] of this.relationships) {
      const srcComm = entityToCommunityIdx.get(rel.sourceEntityId);
      if (srcComm !== undefined && srcComm === entityToCommunityIdx.get(rel.targetEntityId)) {
        internalRelsByCommunity.get(srcComm)!.push(relId);
      }
    }

    const now = new Date().toISOString();

    // Create community objects (Level 0 = most granular)
    for (const [communityIdx, entityIds] of communityGroups) {
      if (entityIds.length < minSize) continue;

      const internalRelIds = internalRelsByCommunity.get(communityIdx) ?? [];

      // Compute importance based on entity frequency and relationship count
      let importance = 0;
      for (const eId of entityIds) {
        const entity = this.entities.get(eId);
        if (entity) importance += entity.frequency;
      }
      importance += internalRelIds.length;

      // Generate title from most frequent entities
      const sortedEntities = entityIds
        .map(id => this.entities.get(id))
        .filter((e): e is GraphEntity => e !== undefined)
        .sort((a, b) => b.frequency - a.frequency);

      const title = sortedEntities
        .slice(0, 3)
        .map(e => e.name)
        .join(', ');

      const community: GraphCommunity = {
        id: `community-${uuidv4().slice(0, 8)}`,
        level: 0,
        parentCommunityId: null,
        childCommunityIds: [],
        entityIds,
        relationshipIds: internalRelIds,
        summary: '', // Will be filled by LLM summarization
        findings: [],
        importance,
        title: title || `Community ${communityIdx}`,
        createdAt: now,
      };

      next.set(community.id, community);
    }

    // Build hierarchy: create higher-level communities by merging small ones
    await this.buildCommunityHierarchy(next);
    if (this.isDetectionInterrupted(snapshotTopologyVersion)) return this.communities.size;
    this.installCommunities(next);

    return next.size;
  }

  private async buildCommunityHierarchy(communities: Map<string, GraphCommunity>): Promise<void> {
    const maxLevels = this.config.maxCommunityLevels ?? 3;
    const now = new Date().toISOString();

    for (let level = 1; level < maxLevels; level++) {
      const prevLevelCommunities = Array.from(communities.values())
        .filter(c => c.level === level - 1);

      if (prevLevelCommunities.length <= 1) break;

      // Build a meta-graph of communities (reuse already-resolved constructor)
      const MetaGraphCtor = await resolveGraph();
      const metaGraph = new MetaGraphCtor({ multi: false, type: 'undirected' });
      const entityToCommunityId = new Map<string, string>();
      for (const comm of prevLevelCommunities) {
        metaGraph.addNode(comm.id);
        for (const eId of comm.entityIds) {
          entityToCommunityId.set(eId, comm.id);
        }
      }

      // Accumulate cross-community relationship weights in a single O(R) pass
      const crossEdges = new Map<string, { commA: string; commB: string; weight: number }>();
      for (const rel of this.relationships.values()) {
        const srcComm = entityToCommunityId.get(rel.sourceEntityId);
        if (srcComm === undefined) continue;
        const tgtComm = entityToCommunityId.get(rel.targetEntityId);
        if (tgtComm === undefined || srcComm === tgtComm) continue;

        const key = GraphRAGEngine.pairKey(srcComm, tgtComm);
        const existing = crossEdges.get(key);
        if (existing) {
          existing.weight += rel.weight;
        } else {
          crossEdges.set(key, { commA: srcComm, commB: tgtComm, weight: rel.weight });
        }
      }

      for (const edge of crossEdges.values()) {
        if (edge.weight <= 0) continue;
        try {
          metaGraph.addEdge(edge.commA, edge.commB, { weight: edge.weight });
        } catch {
          // Edge may already exist
        }
      }

      if (metaGraph.order < 2 || metaGraph.size === 0) break;

      // Run community detection matched to metaGraph backend
      const metaLouvain = await resolveLouvain(metaGraph);
      const metaCommunities = metaLouvain(metaGraph, {
        resolution: (this.config.communityResolution ?? 1.0) * 0.5, // Coarser at higher levels
        getEdgeWeight: 'weight',
      });

      // Group previous-level communities
      const metaGroups = new Map<number, string[]>();
      for (const [commId, metaCommId] of Object.entries(metaCommunities)) {
        const mId = metaCommId as number;
        let group = metaGroups.get(mId);
        if (!group) {
          group = [];
          metaGroups.set(mId, group);
        }
        group.push(commId);
      }

      for (const [, childCommIds] of metaGroups) {
        if (childCommIds.length <= 1) continue;

        const parentId = `community-${uuidv4().slice(0, 8)}`;

        // Merge entity IDs from child communities
        const allEntityIds: string[] = [];
        const allRelIds: string[] = [];
        let totalImportance = 0;

        for (const childId of childCommIds) {
          const child = communities.get(childId);
          if (child) {
            allEntityIds.push(...child.entityIds);
            allRelIds.push(...child.relationshipIds);
            totalImportance += child.importance;
            child.parentCommunityId = parentId;
          }
        }

        const parentTitle = childCommIds
          .map(id => communities.get(id)?.title ?? '')
          .filter(Boolean)
          .slice(0, 3)
          .join(' + ');

        const parent: GraphCommunity = {
          id: parentId,
          level,
          parentCommunityId: null,
          childCommunityIds: childCommIds,
          entityIds: [...new Set(allEntityIds)],
          relationshipIds: [...new Set(allRelIds)],
          summary: '',
          findings: [],
          importance: totalImportance,
          title: parentTitle,
          createdAt: now,
        };

        communities.set(parent.id, parent);
      }
    }
  }

  // ===========================================================================
  // Community Summarization
  // ===========================================================================

  private async generateCommunitySummaries(
    signal?: AbortSignal,
    lifecycleSignal?: AbortSignal,
  ): Promise<void> {
    const effectiveLifecycle = lifecycleSignal ?? this.shutdownController.signal;
    if (!this.llmProvider || this.isCancelled(signal, effectiveLifecycle)) return;

    // Wipe stale ephemeral community vectors ONCE per full community rebuild so
    // partial retries preserve already-upserted community vectors.
    if (this.communityVectorResetNeeded) {
      if (this.vectorStore && this.config.communityCollectionName) {
        const vectorStore = this.vectorStore;
        const collection = this.config.communityCollectionName;
        await this.serializeVectorWrite(async () => {
          if (this.isCancelled(signal, effectiveLifecycle)) return;
          try {
            await vectorStore.delete(collection, undefined, { deleteAll: true });
          } catch {
            // Best-effort only.
          }
          this.communityVectorResetNeeded = false;
        });
      } else {
        this.communityVectorResetNeeded = false;
      }
    }

    if (this.isCancelled(signal, effectiveLifecycle)) return;

    // Prune stale community IDs that no longer exist.
    for (const id of [...this.communitiesNeedingSummary]) {
      if (!this.communities.has(id)) this.communitiesNeedingSummary.delete(id);
    }
    for (const id of [...this.communitiesNeedingVector]) {
      if (!this.communities.has(id)) this.communitiesNeedingVector.delete(id);
    }

    // Summarize and index unfinished communities from leaf level upward
    const levels = new Set(Array.from(this.communities.values()).map(c => c.level));
    const sortedLevels = Array.from(levels).sort((a, b) => a - b);

    for (const level of sortedLevels) {
      if (this.isCancelled(signal, effectiveLifecycle)) return;
      const levelCommunities = Array.from(this.communities.values()).filter(
        c =>
          c.level === level &&
          (!c.summary.trim() ||
            this.communitiesNeedingSummary.has(c.id) ||
            this.communitiesNeedingVector.has(c.id)),
      );

      for (const community of levelCommunities) {
        if (this.isCancelled(signal, effectiveLifecycle)) return;
        try {
          if (!community.summary.trim() || this.communitiesNeedingSummary.has(community.id)) {
            const revBeforeSummary = this.communityRevisions.get(community.id) ?? 0;
            const summary = await this.summarizeCommunity(community);
            if (this.isCancelled(signal, effectiveLifecycle)) return;
            if (this.communities.get(community.id) !== community) continue;
            if ((this.communityRevisions.get(community.id) ?? 0) !== revBeforeSummary) {
              continue;
            }
            if (!summary || summary.trim().length === 0) {
              this.communitiesNeedingSummary.add(community.id);
              continue;
            }
            community.summary = summary;
            community.findings = this.extractFindings(summary);
            this.communitiesNeedingSummary.delete(community.id);
            this.markPersistenceDirty();
            if (this.embeddingManager && this.vectorStore) {
              this.communitiesNeedingVector.add(community.id);
            }
          }

          // Store community summary embedding in vector store inside the serialized write queue
          if (
            this.embeddingManager &&
            this.vectorStore &&
            community.summary.trim().length > 0 &&
            this.communitiesNeedingVector.has(community.id)
          ) {
            if (this.isCancelled(signal, effectiveLifecycle)) return;
            const revBeforeVector = this.communityRevisions.get(community.id) ?? 0;
            const summarySnapshot = community.summary;
            const titleSnapshot = community.title;
            const textContent = `${titleSnapshot}: ${summarySnapshot}`;
            const embedResult = await this.embeddingManager.generateEmbeddings({
              texts: textContent,
              modelId: this.config.embeddingModelId,
            });
            if (this.isCancelled(signal, effectiveLifecycle) || !this.vectorStore) return;
            if ((this.communityRevisions.get(community.id) ?? 0) !== revBeforeVector) continue;
            const vector = embedResult.embeddings[0];
            if (Array.isArray(vector) && vector.length > 0) {
              const vectorStore = this.vectorStore;
              const collection = this.config.communityCollectionName!;
              await this.serializeVectorWrite(async () => {
                if (this.isCancelled(signal, effectiveLifecycle)) return;
                if (this.communities.get(community.id) !== community) return;
                if ((this.communityRevisions.get(community.id) ?? 0) !== revBeforeVector) return;
                if (community.summary !== summarySnapshot) return;
                const upsertResult = await vectorStore.upsert(collection, [{
                  id: community.id,
                  embedding: vector,
                  textContent,
                  metadata: {
                    communityLevel: community.level,
                    entityCount: community.entityIds.length,
                    importance: community.importance,
                  },
                }]);
                if (this.isCancelled(signal, effectiveLifecycle)) return;
                if ((this.communityRevisions.get(community.id) ?? 0) !== revBeforeVector) return;
                const failedIds = new Set((upsertResult?.errors ?? []).map((e) => e.id));
                const succeeded =
                  !failedIds.has(community.id) &&
                  (Array.isArray(upsertResult?.upsertedIds)
                    ? upsertResult.upsertedIds.includes(community.id)
                    : (upsertResult?.failedCount ?? 0) === 0 && (upsertResult?.upsertedCount ?? 1) >= 1);
                if (succeeded) {
                  this.communitiesNeedingVector.delete(community.id);
                }
              });
            }
          }
        } catch (error) {
          if (this.isCancelled(signal, effectiveLifecycle)) {
            return;
          }
          console.warn(`[GraphRAGEngine] Failed to summarize community ${community.id}:`, error);
          if (GraphRAGEngine.isNotInitializedError(error)) {
            return;
          }
        }
      }
    }
  }

  private async summarizeCommunity(community: GraphCommunity): Promise<string> {
    if (!this.llmProvider) return '';

    // Build context from community entities and relationships
    const entityDescriptions = community.entityIds
      .map(id => this.entities.get(id))
      .filter(Boolean)
      .map(e => `- ${e!.name} (${e!.type}): ${e!.description}`)
      .join('\n');

    const relationshipDescriptions = community.relationshipIds
      .map(id => this.relationships.get(id))
      .filter(Boolean)
      .map(r => {
        const src = this.entities.get(r!.sourceEntityId);
        const tgt = this.entities.get(r!.targetEntityId);
        return `- ${src?.name ?? '?'} --[${r!.type}]--> ${tgt?.name ?? '?'}: ${r!.description}`;
      })
      .join('\n');

    // Include child community summaries for higher-level communities
    let childContext = '';
    if (community.childCommunityIds.length > 0) {
      const childSummaries = community.childCommunityIds
        .map(id => this.communities.get(id))
        .filter(Boolean)
        .map(c => `- ${c!.title}: ${c!.summary}`)
        .join('\n');
      childContext = `\nSub-groups:\n${childSummaries}`;
    }

    const prompt = `Summarize the following group of related entities and their relationships.
Provide a concise summary (2-4 sentences) and list 2-3 key findings.

Entities:
${entityDescriptions}

Relationships:
${relationshipDescriptions}
${childContext}

Respond with a clear, informative summary of what this group represents and its significance.`;

    return this.llmProvider.generateText(prompt, {
      maxTokens: this.config.maxSummaryTokens ?? 300,
      temperature: 0,
    });
  }

  private extractFindings(summary: string): string[] {
    // Split summary into sentences as findings
    return summary
      .split(/[.!?]+/)
      .map(s => s.trim())
      .filter(s => s.length > 20)
      .slice(0, 5);
  }

  // ===========================================================================
  // Global Search (community summaries)
  // ===========================================================================

  async globalSearch(
    query: string,
    options?: GraphRAGSearchOptions,
  ): Promise<GlobalSearchResult> {
    this.ensureInitialized();
    const signal = options?.signal;
    const lifecycleSignal = this.shutdownController.signal;

    const startTime = Date.now();
    const emptyResult = (): GlobalSearchResult => ({
      query,
      answer: '',
      communitySummaries: [],
      totalCommunitiesSearched: 0,
      diagnostics: { searchTimeMs: Date.now() - startTime },
    });

    if (this.isCancelled(signal, lifecycleSignal)) {
      return emptyResult();
    }

    if (
      this.communitiesDirty ||
      (this.llmProvider &&
        (this.communitiesNeedingSummary.size > 0 ||
          this.communitiesNeedingVector.size > 0 ||
          this.communityVectorResetNeeded))
    ) {
      await this.ensureCommunitiesFresh(signal, lifecycleSignal);
      if (this.isCancelled(signal, lifecycleSignal)) {
        return emptyResult();
      }
    }

    const topK = options?.topK ?? 10;

    // Search community summaries via vector similarity
    let matchedCommunities: Array<{
      communityId: string;
      level: number;
      title: string;
      summary: string;
      relevanceScore: number;
    }> = [];

    if (this.embeddingManager && this.vectorStore) {
      const embeddingStart = Date.now();
      let queryEmbedResult: Awaited<ReturnType<IEmbeddingManager['generateEmbeddings']>>;
      try {
        queryEmbedResult = await this.embeddingManager.generateEmbeddings({
          texts: query,
          modelId: this.config.embeddingModelId,
        });
      } catch (error) {
        if (this.isCancelled(signal, lifecycleSignal)) return emptyResult();
        throw error;
      }
      const _embeddingTimeMs = Date.now() - embeddingStart;

      if (this.isCancelled(signal, lifecycleSignal) || !this.vectorStore) {
        return emptyResult();
      }

      const queryEmbedding = queryEmbedResult.embeddings[0];
      if (queryEmbedding) {
        let searchResult: Awaited<ReturnType<IVectorStore['query']>>;
        try {
          searchResult = await this.vectorStore.query(
            this.config.communityCollectionName!,
            queryEmbedding,
            {
              topK: topK * 2,
              includeTextContent: true,
              includeMetadata: true,
              minSimilarityScore: options?.minRelevance,
            },
          );
        } catch (error) {
          if (this.isCancelled(signal, lifecycleSignal)) return emptyResult();
          throw error;
        }

        if (this.isCancelled(signal, lifecycleSignal)) {
          return emptyResult();
        }

        // A concurrent removal may have marked topology dirty while we awaited embedding/vector I/O.
        // Omit retained summaries while a rebuild is pending so removed content cannot leak.
        if (!this.communitiesDirty) {
          for (const doc of searchResult.documents) {
            const community = this.communities.get(doc.id);
            if (!community) continue;
            if (!community.summary && this.communitiesNeedingSummary.has(community.id)) continue;

            // Filter by community level
            if (options?.communityLevels && !options.communityLevels.includes(community.level)) {
              continue;
            }

            matchedCommunities.push({
              communityId: community.id,
              level: community.level,
              title: community.title,
              summary: community.summary,
              relevanceScore: doc.similarityScore,
            });
          }
        }
      }
    } else if (!this.communitiesDirty) {
      // Fallback: text-based matching on community summaries
      const queryLower = query.toLowerCase();
      for (const community of this.communities.values()) {
        if (!community.summary && this.communitiesNeedingSummary.has(community.id)) continue;
        const text = `${community.title} ${community.summary}`.toLowerCase();
        if (text.includes(queryLower) || queryLower.split(' ').some(w => text.includes(w))) {
          matchedCommunities.push({
            communityId: community.id,
            level: community.level,
            title: community.title,
            summary: community.summary,
            relevanceScore: 0.5, // Default score for text matching
          });
        }
      }
    }

    // Sort by relevance and take topK
    matchedCommunities.sort((a, b) => b.relevanceScore - a.relevanceScore);
    matchedCommunities = matchedCommunities.slice(0, topK);

    // Synthesize answer from community summaries
    let answer = '';
    if (this.llmProvider && matchedCommunities.length > 0) {
      if (this.isCancelled(signal, lifecycleSignal)) {
        return emptyResult();
      }
      const summaryContext = matchedCommunities
        .map(c => `[${c.title}] (relevance: ${c.relevanceScore.toFixed(2)})\n${c.summary}`)
        .join('\n\n');

      const synthesisStart = Date.now();
      try {
        answer = await this.llmProvider.generateText(
          `Based on the following community summaries, answer the question: "${query}"

${summaryContext}

Provide a comprehensive answer based on the information above.`,
          { maxTokens: 500, temperature: 0 },
        );
      } catch (error) {
        if (this.isCancelled(signal, lifecycleSignal)) return emptyResult();
        throw error;
      }
      if (this.isCancelled(signal, lifecycleSignal)) {
        return emptyResult();
      }
      const synthesisTimeMs = Date.now() - synthesisStart;

      // Audit: record graph global search with LLM synthesis
      if (options?.auditCollector) {
        const auditOp = options.auditCollector.startOperation('graph_global');
        auditOp.setGraphDetails({
          entitiesMatched: 0,
          communitiesSearched: this.communities.size,
          traversalTimeMs: Date.now() - startTime,
        });
        auditOp.addSources(matchedCommunities.map(c => ({
          id: c.communityId,
          originalDocumentId: c.communityId,
          content: c.summary,
          relevanceScore: c.relevanceScore,
          source: `community:${c.title}`,
        })));
        // Estimate LLM tokens for synthesis (~4 chars per token)
        const promptChars = summaryContext.length + query.length + 100;
        const completionChars = answer.length;
        auditOp.setTokenUsage({
          embeddingTokens: 0,
          llmPromptTokens: Math.ceil(promptChars / 4),
          llmCompletionTokens: Math.ceil(completionChars / 4),
          totalTokens: Math.ceil((promptChars + completionChars) / 4),
        });
        auditOp.complete(matchedCommunities.length);
      }

      return {
        query,
        answer,
        communitySummaries: matchedCommunities,
        totalCommunitiesSearched: this.communities.size,
        diagnostics: {
          searchTimeMs: Date.now() - startTime,
          synthesisTimeMs,
        },
      };
    }

    // No LLM: return summaries as-is
    answer = matchedCommunities
      .map(c => `${c.title}: ${c.summary}`)
      .join('\n\n');

    // Audit: record graph global search
    if (options?.auditCollector) {
      const auditOp = options.auditCollector.startOperation('graph_global');
      auditOp.setGraphDetails({
        entitiesMatched: 0,
        communitiesSearched: this.communities.size,
        traversalTimeMs: Date.now() - startTime,
      });
      auditOp.addSources(matchedCommunities.map(c => ({
        id: c.communityId,
        originalDocumentId: c.communityId,
        content: c.summary,
        relevanceScore: c.relevanceScore,
        source: `community:${c.title}`,
      })));
      auditOp.complete(matchedCommunities.length);
    }

    return {
      query,
      answer,
      communitySummaries: matchedCommunities,
      totalCommunitiesSearched: this.communities.size,
      diagnostics: { searchTimeMs: Date.now() - startTime },
    };
  }

  // ===========================================================================
  // Local Search (entity + graph traversal)
  // ===========================================================================

  async localSearch(
    query: string,
    options?: GraphRAGSearchOptions,
  ): Promise<LocalSearchResult> {
    this.ensureInitialized();
    const signal = options?.signal;
    const lifecycleSignal = this.shutdownController.signal;

    const startTime = Date.now();
    const emptyResult = (): LocalSearchResult => ({
      query,
      entities: [],
      relationships: [],
      communityContext: [],
      augmentedContext: '',
      diagnostics: {
        searchTimeMs: Date.now() - startTime,
        graphTraversalTimeMs: 0,
      },
    });

    if (this.isCancelled(signal, lifecycleSignal)) {
      return emptyResult();
    }

    if (this.pendingEntityEmbeddingIds.size > 0) {
      await this.retryPendingEntityEmbeddings(signal);
      if (this.isCancelled(signal, lifecycleSignal)) {
        return emptyResult();
      }
    }

    if (this.communitiesDirty) {
      await this.ensureCommunitiesFresh(signal, lifecycleSignal);
      if (this.isCancelled(signal, lifecycleSignal)) {
        return emptyResult();
      }
    }

    const topK = options?.topK ?? 10;

    // Step 1: Find relevant entities via vector similarity
    let matchedEntities: Array<GraphEntity & { relevanceScore: number }> = [];

    if (this.embeddingManager && this.vectorStore) {
      const embeddingStart = Date.now();
      let queryEmbedResult: Awaited<ReturnType<IEmbeddingManager['generateEmbeddings']>>;
      try {
        queryEmbedResult = await this.embeddingManager.generateEmbeddings({
          texts: query,
          modelId: this.config.embeddingModelId,
        });
      } catch (error) {
        if (this.isCancelled(signal, lifecycleSignal)) return emptyResult();
        throw error;
      }
      const _embeddingTimeMs = Date.now() - embeddingStart;

      if (this.isCancelled(signal, lifecycleSignal) || !this.vectorStore) {
        return emptyResult();
      }

      const queryEmbedding = queryEmbedResult.embeddings[0];
      if (queryEmbedding) {
        // Over-fetch by the number of pending/obsolete entity vectors so excluding stale versions
        // happens before applying the `topK` cut and never crowds out fresh entity matches.
        let staleAllowance = 0;
        for (const entity of this.entities.values()) {
          const expectedVersion = this.entityVersions.get(entity.id) ?? 0;
          if (
            this.pendingEntityEmbeddingIds.has(entity.id) ||
            (this.config.generateEntityEmbeddings && this.indexedEntityVersions.get(entity.id) !== expectedVersion)
          ) {
            staleAllowance += 1;
          }
        }
        let searchResult: Awaited<ReturnType<IVectorStore['query']>>;
        try {
          searchResult = await this.vectorStore.query(
            this.config.entityCollectionName!,
            queryEmbedding,
            {
              topK: topK * 2 + staleAllowance,
              includeTextContent: true,
              includeMetadata: true,
              minSimilarityScore: options?.minRelevance,
            },
          );
        } catch (error) {
          if (this.isCancelled(signal, lifecycleSignal)) return emptyResult();
          throw error;
        }

        if (this.isCancelled(signal, lifecycleSignal)) {
          return emptyResult();
        }

        for (const doc of searchResult.documents) {
          if (this.pendingEntityEmbeddingIds.has(doc.id)) continue;
          const entity = this.entities.get(doc.id);
          if (!entity) continue;
          const expectedVersion = this.entityVersions.get(doc.id) ?? 0;
          if (
            this.config.generateEntityEmbeddings &&
            this.indexedEntityVersions.get(doc.id) !== expectedVersion
          ) {
            continue;
          }
          const storedVersion = doc.metadata?.entityVersion;
          if (
            typeof storedVersion === 'number' &&
            !this.loadedUnmodifiedEntityIds.has(doc.id) &&
            storedVersion !== expectedVersion
          ) {
            continue;
          }
          matchedEntities.push({ ...entity, relevanceScore: doc.similarityScore });
        }
      }
    } else {
      // Fallback: text-based matching
      const queryLower = query.toLowerCase();
      for (const entity of this.entities.values()) {
        const text = `${entity.name} ${entity.description}`.toLowerCase();
        if (text.includes(queryLower) || queryLower.split(' ').some(w => text.includes(w))) {
          matchedEntities.push({ ...entity, relevanceScore: 0.5 });
        }
      }
    }

    matchedEntities.sort((a, b) => b.relevanceScore - a.relevanceScore);
    matchedEntities = matchedEntities.slice(0, topK);

    // Step 2: Graph expansion - find connected entities and relationships in O(deg(e))
    const graphStart = Date.now();
    const expandedEntityIds = new Set(matchedEntities.map(e => e.id));
    const relatedRelationships: GraphRelationship[] = [];
    const seenRelIds = new Set<string>();

    for (const entity of matchedEntities) {
      if (!this.graph.hasNode(entity.id)) continue;

      // Get 1-hop neighbors
      const neighbors = this.graph.neighbors(entity.id);
      for (const neighborId of neighbors) {
        expandedEntityIds.add(neighborId);
      }

      // Collect incident relationships via O(deg(e)) adjacency index
      const incidentRelIds = this.relationshipsByEntity.get(entity.id);
      if (incidentRelIds) {
        for (const relId of incidentRelIds) {
          if (seenRelIds.has(relId)) continue;
          const rel = this.relationships.get(relId);
          if (rel) {
            seenRelIds.add(relId);
            relatedRelationships.push(rel);
          }
        }
      }
    }
    const graphTraversalTimeMs = Date.now() - graphStart;

    // Step 3: Find community context for matched entities in O(levels) per entity
    const communityContext: Array<{
      communityId: string;
      title: string;
      summary: string;
      level: number;
    }> = [];

    const seenCommunities = new Set<string>();
    // While a rebuild is pending, the retained community map may still describe removed
    // documents; omit community summaries until membership is current again.
    const communityEntities = this.communitiesDirty ? [] : matchedEntities;
    for (const entity of communityEntities) {
      const communityIds = this.entityToCommunities.get(entity.id);
      if (!communityIds) continue;
      for (const communityId of communityIds) {
        if (seenCommunities.has(communityId)) continue;
        const community = this.communities.get(communityId);
        if (!community) continue;
        seenCommunities.add(communityId);
        communityContext.push({
          communityId: community.id,
          title: community.title,
          summary: community.summary,
          level: community.level,
        });
      }
    }

    // Step 4: Build augmented context string
    const entityContext = matchedEntities
      .map(e => `${e.name} (${e.type}): ${e.description}`)
      .join('\n');

    const relContext = relatedRelationships
      .slice(0, 20)
      .map(r => {
        const src = this.entities.get(r.sourceEntityId);
        const tgt = this.entities.get(r.targetEntityId);
        return `${src?.name ?? '?'} --[${r.type}]--> ${tgt?.name ?? '?'}`;
      })
      .join('\n');

    const commContext = communityContext
      .map(c => `[${c.title}]: ${c.summary}`)
      .join('\n');

    const augmentedContext = [
      '## Entities',
      entityContext,
      '',
      '## Relationships',
      relContext,
      '',
      '## Community Context',
      commContext,
    ].join('\n');

    // Audit: record graph local search
    if (options?.auditCollector) {
      const auditOp = options.auditCollector.startOperation('graph_local');
      auditOp.setGraphDetails({
        entitiesMatched: matchedEntities.length,
        communitiesSearched: seenCommunities.size,
        traversalTimeMs: graphTraversalTimeMs,
      });
      auditOp.addSources(matchedEntities.map(e => ({
        id: e.id,
        originalDocumentId: e.sourceDocumentIds[0] ?? e.id,
        content: `${e.name} (${e.type}): ${e.description}`,
        relevanceScore: e.relevanceScore,
        source: `entity:${e.name}`,
      })));
      auditOp.complete(matchedEntities.length);
    }

    return {
      query,
      entities: matchedEntities,
      relationships: relatedRelationships,
      communityContext,
      augmentedContext,
      diagnostics: {
        searchTimeMs: Date.now() - startTime,
        graphTraversalTimeMs,
      },
    };
  }

  // ===========================================================================
  // Query Methods
  // ===========================================================================

  async getEntities(options?: { type?: string; limit?: number }): Promise<GraphEntity[]> {
    this.ensureInitialized();
    let results = Array.from(this.entities.values());
    if (options?.type) {
      results = results.filter(e => e.type === options.type);
    }
    return results.slice(0, options?.limit ?? 100);
  }

  /** Synchronously look up an entity by its canonical id, or undefined if absent. */
  getEntityById(entityId: string): GraphEntity | undefined {
    return this.entities.get(entityId);
  }

  async getRelationships(entityId: string): Promise<GraphRelationship[]> {
    this.ensureInitialized();
    const incidentRelIds = this.relationshipsByEntity.get(entityId);
    if (!incidentRelIds) return [];
    const results: GraphRelationship[] = [];
    for (const relId of incidentRelIds) {
      const rel = this.relationships.get(relId);
      if (rel) results.push(rel);
    }
    return results;
  }

  async getCommunities(level?: number): Promise<GraphCommunity[]> {
    this.ensureInitialized();
    while (this.communitiesDirty && !this.isCancelled()) {
      await this.detectCommunities();
    }
    let results = Array.from(this.communities.values());
    if (level !== undefined) {
      results = results.filter(c => c.level === level);
    }
    return results.sort((a, b) => b.importance - a.importance);
  }

  async getStats(): Promise<{
    totalEntities: number;
    totalRelationships: number;
    totalCommunities: number;
    communityLevels: number;
    documentsIngested: number;
  }> {
    this.ensureInitialized();
    const levels = new Set(Array.from(this.communities.values()).map(c => c.level));
    return {
      totalEntities: this.entities.size,
      totalRelationships: this.relationships.size,
      totalCommunities: this.communities.size,
      communityLevels: levels.size,
      documentsIngested: this.ingestedDocumentIds.size,
    };
  }

  async clear(): Promise<void> {
    this.clearing = true;
    this.shutdownController.abort();
    try {
      await this.communityRebuildPromise?.catch(() => undefined);
      await this.vectorWriteChain.catch(() => undefined);
      this.entities.clear();
      this.entitiesByNormalizedName.clear();
      this.relationships.clear();
      this.relationshipsByPair.clear();
      this.relationshipsByEntity.clear();
      this.communities.clear();
      this.entityToCommunities.clear();
      this.communitiesDirty = false;
      this.communitiesNeedingSummary.clear();
      this.communitiesNeedingVector.clear();
      this.communityRevisions.clear();
      this.communityVectorResetNeeded = false;
      this.ingestedDocumentIds.clear();
      this.ingestedDocumentHashes.clear();
      this.documentEntityContributions.clear();
      this.documentRelationshipContributions.clear();
      this.pendingEntityEmbeddingIds.clear();
      this.entityVersions.clear();
      this.indexedEntityVersions.clear();
      this.entityEmbeddedTexts.clear();
      this.loadedUnmodifiedEntityIds.clear();
      const ClearGraphCtor = await resolveGraph();
      this.graph = new ClearGraphCtor({ multi: false, type: 'undirected' });

      if (this.persistenceAdapter) {
        // The in-memory snapshot is empty, so this runs only the deletes.
        await this.persistAll({ force: true });
      } else {
        this.persistenceDirty = false;
      }
    } finally {
      this.clearing = false;
      if (!this.disposed) {
        this.shutdownController = new AbortController();
      }
    }
  }

  async shutdown(): Promise<void> {
    const wasInitialized = this.isInitialized;
    this.disposed = true;
    this.shutdownController.abort();
    await this.communityRebuildPromise?.catch(() => undefined);
    await this.vectorWriteChain.catch(() => undefined);
    if (wasInitialized && this.persistenceAdapter) {
      await this.persistAll({ force: true });
    }
    this.entities.clear();
    this.entitiesByNormalizedName.clear();
    this.relationships.clear();
    this.relationshipsByPair.clear();
    this.relationshipsByEntity.clear();
    this.communities.clear();
    this.entityToCommunities.clear();
    this.communitiesDirty = false;
    this.communitiesNeedingSummary.clear();
    this.communitiesNeedingVector.clear();
    this.communityRevisions.clear();
    this.communityVectorResetNeeded = false;
    this.persistenceDirty = false;
    this.pendingEntityEmbeddingIds.clear();
    this.entityVersions.clear();
    this.indexedEntityVersions.clear();
    this.entityEmbeddedTexts.clear();
    this.loadedUnmodifiedEntityIds.clear();
    this.isInitialized = false;
  }

  // ===========================================================================
  // Persistence (sql-storage-adapter)
  // ===========================================================================

  private async createPersistenceSchema(): Promise<void> {
    if (!this.persistenceAdapter) return;

    await this.persistenceAdapter.exec(`
      CREATE TABLE IF NOT EXISTS ${this.tablePrefix}entities (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        description TEXT,
        properties_json TEXT,
        embedding_json TEXT,
        source_document_ids_json TEXT,
        frequency INTEGER DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ${this.tablePrefix}relationships (
        id TEXT PRIMARY KEY,
        source_entity_id TEXT NOT NULL,
        target_entity_id TEXT NOT NULL,
        type TEXT NOT NULL,
        description TEXT,
        weight REAL DEFAULT 1.0,
        properties_json TEXT,
        source_document_ids_json TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (source_entity_id) REFERENCES ${this.tablePrefix}entities(id),
        FOREIGN KEY (target_entity_id) REFERENCES ${this.tablePrefix}entities(id)
      );

      CREATE TABLE IF NOT EXISTS ${this.tablePrefix}communities (
        id TEXT PRIMARY KEY,
        level INTEGER NOT NULL,
        parent_community_id TEXT,
        child_community_ids_json TEXT,
        entity_ids_json TEXT,
        relationship_ids_json TEXT,
        summary TEXT,
        findings_json TEXT,
        importance REAL DEFAULT 0,
        title TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ${this.tablePrefix}ingested_documents (
        document_id TEXT PRIMARY KEY,
        ingested_at TEXT NOT NULL,
        content_hash TEXT
      );

      CREATE TABLE IF NOT EXISTS ${this.tablePrefix}document_entities (
        document_id TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        entity_name TEXT,
        entity_type TEXT,
        description TEXT,
        frequency INTEGER NOT NULL,
        PRIMARY KEY (document_id, entity_id)
      );

      CREATE TABLE IF NOT EXISTS ${this.tablePrefix}document_relationships (
        document_id TEXT NOT NULL,
        relationship_id TEXT NOT NULL,
        source_entity_id TEXT NOT NULL,
        target_entity_id TEXT NOT NULL,
        type TEXT NOT NULL,
        description TEXT,
        weight REAL NOT NULL,
        PRIMARY KEY (document_id, relationship_id)
      );

      CREATE INDEX IF NOT EXISTS idx_${this.tablePrefix}entities_type
        ON ${this.tablePrefix}entities(type);

      CREATE INDEX IF NOT EXISTS idx_${this.tablePrefix}entities_name
        ON ${this.tablePrefix}entities(name);

      CREATE INDEX IF NOT EXISTS idx_${this.tablePrefix}relationships_source
        ON ${this.tablePrefix}relationships(source_entity_id);

      CREATE INDEX IF NOT EXISTS idx_${this.tablePrefix}relationships_target
        ON ${this.tablePrefix}relationships(target_entity_id);

      CREATE INDEX IF NOT EXISTS idx_${this.tablePrefix}communities_level
        ON ${this.tablePrefix}communities(level);
    `);

    // Migration: add content_hash to tables created before the column existed.
    //
    // The column is read first and added only when that read fails. On
    // Postgres an ALTER TABLE takes an ACCESS EXCLUSIVE lock even when the
    // column exists; the lock waits behind every open reader of the table (a
    // pg_dump reads it for its whole run) and later queries queue behind it.
    let hasContentHash = false;
    try {
      await this.persistenceAdapter.get(
        `SELECT content_hash FROM ${this.tablePrefix}ingested_documents LIMIT 0`,
      );
      hasContentHash = true;
    } catch {
      // The column is missing: add it below.
    }
    if (!hasContentHash) {
      try {
        await this.persistenceAdapter.exec(
          `ALTER TABLE ${this.tablePrefix}ingested_documents ADD COLUMN content_hash TEXT;`,
        );
      } catch {
        // ignore duplicate column / unsupported
      }
    }
  }

  private async loadFromPersistence(): Promise<GraphEntity[]> {
    if (!this.persistenceAdapter) return [];
    const loadedEntitiesWithEmbedding: GraphEntity[] = [];

    // Load entities
    const entityRows = await this.persistenceAdapter.all<any>(
      `SELECT * FROM ${this.tablePrefix}entities`,
    );
    for (const row of entityRows) {
      const entity: GraphEntity = {
        id: row.id,
        name: row.name,
        type: row.type,
        description: row.description ?? '',
        properties: row.properties_json ? JSON.parse(row.properties_json) : {},
        embedding: row.embedding_json ? JSON.parse(row.embedding_json) : undefined,
        sourceDocumentIds: row.source_document_ids_json ? JSON.parse(row.source_document_ids_json) : [],
        frequency: row.frequency ?? 1,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
      this.entities.set(entity.id, entity);
      this.entitiesByNormalizedName.set(entity.name.toLowerCase().trim(), entity);
      this.bumpEntityVersion(entity.id);
      if (Array.isArray(entity.embedding) && entity.embedding.length > 0) {
        loadedEntitiesWithEmbedding.push(entity);
      } else if (this.config.generateEntityEmbeddings) {
        this.pendingEntityEmbeddingIds.add(entity.id);
      }
      this.graph.addNode(entity.id, { name: entity.name, type: entity.type });
    }

    // Load relationships
    const relRows = await this.persistenceAdapter.all<any>(
      `SELECT * FROM ${this.tablePrefix}relationships`,
    );
    for (const row of relRows) {
      const rel: GraphRelationship = {
        id: row.id,
        sourceEntityId: row.source_entity_id,
        targetEntityId: row.target_entity_id,
        type: row.type,
        description: row.description ?? '',
        weight: row.weight ?? 1.0,
        properties: row.properties_json ? JSON.parse(row.properties_json) : {},
        sourceDocumentIds: row.source_document_ids_json ? JSON.parse(row.source_document_ids_json) : [],
        createdAt: row.created_at,
      };
      this.relationships.set(rel.id, rel);
      this.relationshipsByPair.set(GraphRAGEngine.pairKey(rel.sourceEntityId, rel.targetEntityId), rel);
      this.indexRelationshipForEntities(rel);
      if (this.graph.hasNode(rel.sourceEntityId) && this.graph.hasNode(rel.targetEntityId)) {
        try {
          (this.graph as any).addEdgeWithKey?.(
            rel.id,
            rel.sourceEntityId,
            rel.targetEntityId,
            { id: rel.id, type: rel.type, weight: rel.weight },
          );
          if (!(this.graph as any).addEdgeWithKey) {
            this.graph.addEdge(rel.sourceEntityId, rel.targetEntityId, {
              id: rel.id,
              type: rel.type,
              weight: rel.weight,
            });
          }
        } catch {
          // Edge may already exist
        }
      }
    }

    // Load communities
    const commRows = await this.persistenceAdapter.all<any>(
      `SELECT * FROM ${this.tablePrefix}communities`,
    );
    for (const row of commRows) {
      const community: GraphCommunity = {
        id: row.id,
        level: row.level,
        parentCommunityId: row.parent_community_id ?? null,
        childCommunityIds: row.child_community_ids_json ? JSON.parse(row.child_community_ids_json) : [],
        entityIds: row.entity_ids_json ? JSON.parse(row.entity_ids_json) : [],
        relationshipIds: row.relationship_ids_json ? JSON.parse(row.relationship_ids_json) : [],
        summary: row.summary ?? '',
        findings: row.findings_json ? JSON.parse(row.findings_json) : [],
        importance: row.importance ?? 0,
        title: row.title ?? '',
        createdAt: row.created_at,
      };
      this.communities.set(community.id, community);
    }
    this.rebuildEntityCommunityIndex();

    // Load ingested document IDs (and content hashes when available)
    this.ingestedDocumentIds.clear();
    this.ingestedDocumentHashes.clear();
    this.documentEntityContributions.clear();
    this.documentRelationshipContributions.clear();
    try {
      const docRows = await this.persistenceAdapter.all<any>(
        `SELECT document_id, content_hash FROM ${this.tablePrefix}ingested_documents`,
      );
      for (const row of docRows) {
        this.ingestedDocumentIds.add(row.document_id);
        if (row.content_hash) {
          this.ingestedDocumentHashes.set(row.document_id, String(row.content_hash));
        }
      }
    } catch {
      const docRows = await this.persistenceAdapter.all<any>(
        `SELECT document_id FROM ${this.tablePrefix}ingested_documents`,
      );
      for (const row of docRows) {
        this.ingestedDocumentIds.add(row.document_id);
      }
    }

    // Load per-document contribution tables (if present).
    try {
      const docEntityRows = await this.persistenceAdapter.all<any>(
        `SELECT document_id, entity_id, entity_name, entity_type, description, frequency FROM ${this.tablePrefix}document_entities`,
      );
      for (const row of docEntityRows) {
        const docId = String(row.document_id);
        const entityId = String(row.entity_id);
        const map = this.documentEntityContributions.get(docId) ?? new Map<string, DocumentEntityContribution>();
        map.set(entityId, {
          entityId,
          name: row.entity_name ? String(row.entity_name) : '',
          type: row.entity_type ? String(row.entity_type) : 'concept',
          description: row.description ? String(row.description) : '',
          frequency: Number(row.frequency ?? 1),
        });
        this.documentEntityContributions.set(docId, map);
      }

      const docRelRows = await this.persistenceAdapter.all<any>(
        `SELECT document_id, relationship_id, source_entity_id, target_entity_id, type, description, weight FROM ${this.tablePrefix}document_relationships`,
      );
      for (const row of docRelRows) {
        const docId = String(row.document_id);
        const relationshipId = String(row.relationship_id);
        const map =
          this.documentRelationshipContributions.get(docId) ??
          new Map<string, DocumentRelationshipContribution>();
        map.set(relationshipId, {
          relationshipId,
          sourceEntityId: String(row.source_entity_id),
          targetEntityId: String(row.target_entity_id),
          type: String(row.type),
          description: row.description ? String(row.description) : '',
          weight: Number(row.weight ?? 1.0),
        });
        this.documentRelationshipContributions.set(docId, map);
      }
    } catch {
      // Older persistence states may not have these tables; updates will require a rebuild.
    }

    // A save can stop after writing contributions but before listing the document.
    // Without a hash, the next ingest replaces those contributions even for identical text.
    for (const id of this.documentEntityContributions.keys()) this.ingestedDocumentIds.add(id);
    for (const id of this.documentRelationshipContributions.keys()) this.ingestedDocumentIds.add(id);
    const missingContributions = (id: string) =>
      !this.documentEntityContributions.has(id) && !this.documentRelationshipContributions.has(id);
    const hasMissingSource = (rows: Iterable<GraphEntity | GraphRelationship>) => {
      for (const row of rows) {
        if (row.sourceDocumentIds.some(missingContributions)) return true;
      }
      return false;
    };
    if (hasMissingSource(this.entities.values()) || hasMissingSource(this.relationships.values())) {
      contentSafeConsole.warn('The saved graph is partial. Call clear() and send the documents again to rebuild it.');
    }

    this.persistenceDirty = false;
    return loadedEntitiesWithEmbedding;
  }

  /** Serialize standalone saves so their deletes and inserts cannot interleave. */
  private async persistAll(options?: { force?: boolean }): Promise<void> {
    const adapter = this.persistenceAdapter;
    if (!adapter) return;
    // A queued save may be waiting for the caller's transaction to end.
    if (typeof process !== 'undefined' && process.versions?.node) {
      const { activeTransactionOf, runWithSavepoint } = await import('../../store/adapterTransactionLock.js');
      const active = activeTransactionOf((adapter.adapter ?? adapter) as StorageAdapter);
      if (active) {
        // The caller can roll back, so the graph stays marked for the next save.
        this.markPersistenceDirty();
        return runWithSavepoint(active, trx => this.writeSnapshot(trx, true));
      }
    }

    const force = options?.force === true;
    const run = this.persistChain.then(() => this.persistAllNow(force));
    this.persistChain = run.catch(() => undefined);
    return run;
  }

  private async persistAllNow(force = false): Promise<void> {
    if (!this.persistenceAdapter) return;
    if (!force && !this.persistenceDirty) return;
    const versionBeforePersist = this.stateVersion;

    try {
      await this.replaceSnapshot(this.persistenceAdapter);
    } catch (error) {
      // Retry the snapshot on the next save, including after a rollback.
      this.markPersistenceDirty();
      throw error;
    }

    if (this.stateVersion === versionBeforePersist) {
      this.persistenceDirty = false;
    }
  }

  private captureSnapshot() {
    // Copy mutable rows before yielding. Embeddings are replaced as a whole and serialized one at a time.
    const documents = Array.from(this.ingestedDocumentIds, id => [id, this.ingestedDocumentHashes.get(id)] as const);
    const entities = Array.from(this.entities.values(), entity => ({
      ...entity, sourceDocumentIds: [...entity.sourceDocumentIds],
    }));
    const relationships = Array.from(this.relationships.values(), rel => ({
      ...rel, sourceDocumentIds: [...rel.sourceDocumentIds],
    }));
    // A pending rebuild means these communities are stale. Reload will detect them again.
    const communities = this.communitiesDirty ? [] : Array.from(this.communities.values(), community => ({ ...community }));
    const documentEntities = Array.from(this.documentEntityContributions, ([id, rows]) =>
      [id, Array.from(rows.values(), row => ({ ...row }))] as const);
    const documentRelationships = Array.from(this.documentRelationshipContributions, ([id, rows]) =>
      [id, Array.from(rows.values(), row => ({ ...row }))] as const);
    return { documents, entities, relationships, communities, documentEntities, documentRelationships };
  }

  private async replaceSnapshot(adapter: PersistenceAdapter): Promise<void> {
    const storage = adapter.adapter ?? adapter;
    // Only these adapters keep unrelated statements out of a new transaction.
    const isolated = storage.kind === 'better-sqlite3' || storage.kind?.includes('postgres');
    const capabilities = adapter.capabilities ?? storage.capabilities;
    if (isolated && typeof adapter.transaction === 'function' && capabilities?.has('transactions') !== false) {
      return adapter.transaction(trx => this.writeSnapshot(trx, true));
    }
    return this.writeSnapshot(adapter, false);
  }

  private async writeSnapshot(db: PersistenceAdapter, inTransaction: boolean): Promise<void> {
    // Without a transaction, a document must be unlisted until all its rows are in place.
    const deletes = [
      'ingested_documents', 'document_relationships', 'document_entities', 'communities', 'relationships', 'entities',
    ].map(table => `DELETE FROM ${this.tablePrefix}${table};`);
    // The graph is read when this save's turn to write has come: a save that waited for another caller's transaction
    // writes what that caller saved too. Without a transaction of its own, the first statement is what waits.
    let snapshot: ReturnType<GraphRAGEngine['captureSnapshot']>;
    if (inTransaction) {
      snapshot = this.captureSnapshot();
      for (const sql of deletes) await db.run(sql);
    } else {
      await db.exec(deletes.join('\n'));
      snapshot = this.captureSnapshot();
    }

    // Persist entities.
    //
    // `INSERT OR REPLACE` is SQLite-only; Postgres chokes with
    // "syntax error at or near OR" at position 8 (right after
    // "INSERT "). Previously every wilds-ai compile against the
    // production Postgres adapter logged `graphrag_seed_failed`,
    // silently dropping GraphRAG seeds for every new blueprint.
    // The `INSERT ... ON CONFLICT (id) DO UPDATE SET ...` form is
    // portable across Postgres + SQLite >= 3.24 (default since 2018),
    // and the `EXCLUDED.<col>` reference pulls the proposed insert
    // value without re-binding parameters.
    for (const entity of snapshot.entities) {
      await db.run(
        `INSERT INTO ${this.tablePrefix}entities
         (id, name, type, description, properties_json, embedding_json, source_document_ids_json, frequency, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           type = EXCLUDED.type,
           description = EXCLUDED.description,
           properties_json = EXCLUDED.properties_json,
           embedding_json = EXCLUDED.embedding_json,
           source_document_ids_json = EXCLUDED.source_document_ids_json,
           frequency = EXCLUDED.frequency,
           created_at = EXCLUDED.created_at,
           updated_at = EXCLUDED.updated_at`,
        [
          entity.id,
          entity.name,
          entity.type,
          entity.description,
          JSON.stringify(entity.properties),
          entity.embedding ? JSON.stringify(entity.embedding) : null,
          JSON.stringify(entity.sourceDocumentIds),
          entity.frequency,
          entity.createdAt,
          entity.updatedAt,
        ],
      );
    }

    // Persist relationships (see entity comment above for the
    // INSERT OR REPLACE → ON CONFLICT migration rationale).
    for (const rel of snapshot.relationships) {
      await db.run(
        `INSERT INTO ${this.tablePrefix}relationships
         (id, source_entity_id, target_entity_id, type, description, weight, properties_json, source_document_ids_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           source_entity_id = EXCLUDED.source_entity_id,
           target_entity_id = EXCLUDED.target_entity_id,
           type = EXCLUDED.type,
           description = EXCLUDED.description,
           weight = EXCLUDED.weight,
           properties_json = EXCLUDED.properties_json,
           source_document_ids_json = EXCLUDED.source_document_ids_json,
           created_at = EXCLUDED.created_at`,
        [
          rel.id,
          rel.sourceEntityId,
          rel.targetEntityId,
          rel.type,
          rel.description,
          rel.weight,
          JSON.stringify(rel.properties),
          JSON.stringify(rel.sourceDocumentIds),
          rel.createdAt,
        ],
      );
    }

    for (const community of snapshot.communities) {
      await db.run(
        `INSERT INTO ${this.tablePrefix}communities
         (id, level, parent_community_id, child_community_ids_json, entity_ids_json, relationship_ids_json, summary, findings_json, importance, title, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           level = EXCLUDED.level,
           parent_community_id = EXCLUDED.parent_community_id,
           child_community_ids_json = EXCLUDED.child_community_ids_json,
           entity_ids_json = EXCLUDED.entity_ids_json,
           relationship_ids_json = EXCLUDED.relationship_ids_json,
           summary = EXCLUDED.summary,
           findings_json = EXCLUDED.findings_json,
           importance = EXCLUDED.importance,
           title = EXCLUDED.title,
           created_at = EXCLUDED.created_at`,
        [
          community.id,
          community.level,
          community.parentCommunityId,
          JSON.stringify(community.childCommunityIds),
          JSON.stringify(community.entityIds),
          JSON.stringify(community.relationshipIds),
          community.summary,
          JSON.stringify(community.findings),
          community.importance,
          community.title,
          community.createdAt,
        ],
      );
    }

    // Persist per-document contribution tables (used for safe re-ingest updates).
    for (const [docId, rows] of snapshot.documentEntities) {
      for (const contrib of rows) {
        await db.run(
          `INSERT INTO ${this.tablePrefix}document_entities (document_id, entity_id, entity_name, entity_type, description, frequency)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            docId,
            contrib.entityId,
            contrib.name ?? null,
            contrib.type ?? null,
            contrib.description ?? null,
            contrib.frequency,
          ],
        );
      }
    }

    for (const [docId, rows] of snapshot.documentRelationships) {
      for (const contrib of rows) {
        await db.run(
          `INSERT INTO ${this.tablePrefix}document_relationships (document_id, relationship_id, source_entity_id, target_entity_id, type, description, weight)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            docId,
            contrib.relationshipId,
            contrib.sourceEntityId,
            contrib.targetEntityId,
            contrib.type,
            contrib.description ?? null,
            contrib.weight,
          ],
        );
      }
    }

    for (const [docId, hash] of snapshot.documents) {
      await db.run(
        `INSERT INTO ${this.tablePrefix}ingested_documents (document_id, ingested_at, content_hash) VALUES (?, ?, ?)`,
        [docId, new Date().toISOString(), hash ?? null],
      );
    }
  }

  private recomputeEntityAggregates(entityId: string): {
    contentChanged: boolean;
  } {
    const entity = this.entities.get(entityId);
    if (!entity) return { contentChanged: false };

    const prevText = GraphRAGEngine.entityEmbeddingText(entity);
    const prevType = entity.type;
    const prevDescription = entity.description;

    // Frequency, type, and description are derived from per-document contributions.
    let frequency = 0;
    const typeCounts = new Map<string, number>();
    const descriptions: string[] = [];
    const seenDescriptions = new Set<string>();

    for (const docId of entity.sourceDocumentIds) {
      const contrib = this.documentEntityContributions.get(docId)?.get(entityId);
      if (!contrib) continue;
      const f = Number.isFinite(contrib.frequency) ? contrib.frequency : 1;
      frequency += f;

      const t = (contrib.type || 'concept').toLowerCase();
      typeCounts.set(t, (typeCounts.get(t) ?? 0) + f);

      const desc = (contrib.description || '').trim();
      if (desc && !seenDescriptions.has(desc)) {
        seenDescriptions.add(desc);
        descriptions.push(desc);
      }
    }

    entity.frequency = Math.max(0, frequency);

    if (typeCounts.size > 0) {
      let bestType = entity.type;
      let bestScore = -1;
      for (const [t, score] of typeCounts) {
        if (score > bestScore) {
          bestType = t;
          bestScore = score;
        }
      }
      entity.type = bestType;
    }

    entity.description = descriptions.slice(0, 5).join(' ').trim();
    entity.updatedAt = new Date().toISOString();

    const nextText = GraphRAGEngine.entityEmbeddingText(entity);
    const textChanged = nextText !== prevText;
    const textDiffersFromCached =
      this.entityEmbeddedTexts.has(entityId) && this.entityEmbeddedTexts.get(entityId) !== nextText;
    const hasLiveVector = this.hasCurrentEntityVector(entity);
    if (
      textChanged ||
      !hasLiveVector ||
      this.entityEmbeddedTexts.get(entityId) !== nextText
    ) {
      this.bumpEntityVersion(entityId);
      if (textChanged || textDiffersFromCached) {
        entity.embedding = undefined;
        this.indexedEntityVersions.delete(entityId);
        this.entityEmbeddedTexts.delete(entityId);
      }
      if (this.config.generateEntityEmbeddings && this.embeddingManager && this.vectorStore) {
        entity.embedding = undefined;
        this.pendingEntityEmbeddingIds.add(entityId);
      }
    }

    return {
      contentChanged: entity.description !== prevDescription || entity.type !== prevType,
    };
  }

  private recomputeRelationshipAggregates(relationshipId: string): {
    contentChanged: boolean;
    sourceEntityId: string;
    targetEntityId: string;
  } | null {
    const rel = this.relationships.get(relationshipId);
    if (!rel) return null;

    const prevDescription = rel.description;
    const descriptions: string[] = [];
    const seen = new Set<string>();
    for (const docId of rel.sourceDocumentIds) {
      const contrib = this.documentRelationshipContributions.get(docId)?.get(relationshipId);
      if (!contrib) continue;
      const desc = (contrib.description || '').trim();
      if (desc && !seen.has(desc)) {
        seen.add(desc);
        descriptions.push(desc);
      }
    }
    rel.description = descriptions.length > 0 ? descriptions.slice(0, 5).join(' ').trim() : '';

    try {
      (this.graph as any).setEdgeAttribute?.(relationshipId, 'weight', rel.weight);
    } catch {
      // ignore
    }

    return {
      contentChanged: rel.description !== prevDescription,
      sourceEntityId: rel.sourceEntityId,
      targetEntityId: rel.targetEntityId,
    };
  }

  private async hydrateDocumentContributionsFromPersistence(documentId: string): Promise<void> {
    if (!this.persistenceAdapter) return;

    if (!this.documentEntityContributions.has(documentId)) {
      try {
        const rows = await this.persistenceAdapter.all<any>(
          `SELECT entity_id, entity_name, entity_type, description, frequency FROM ${this.tablePrefix}document_entities WHERE document_id = ?`,
          [documentId],
        );
        const map = new Map<string, DocumentEntityContribution>();
        for (const row of rows) {
          const entityId = String(row.entity_id);
          map.set(entityId, {
            entityId,
            name: row.entity_name ? String(row.entity_name) : '',
            type: row.entity_type ? String(row.entity_type) : 'concept',
            description: row.description ? String(row.description) : '',
            frequency: Number(row.frequency ?? 1),
          });
        }
        this.documentEntityContributions.set(documentId, map);
      } catch {
        // ignore
      }
    }

    if (!this.documentRelationshipContributions.has(documentId)) {
      try {
        const rows = await this.persistenceAdapter.all<any>(
          `SELECT relationship_id, source_entity_id, target_entity_id, type, description, weight FROM ${this.tablePrefix}document_relationships WHERE document_id = ?`,
          [documentId],
        );
        const map = new Map<string, DocumentRelationshipContribution>();
        for (const row of rows) {
          const relationshipId = String(row.relationship_id);
          map.set(relationshipId, {
            relationshipId,
            sourceEntityId: String(row.source_entity_id),
            targetEntityId: String(row.target_entity_id),
            type: String(row.type),
            description: row.description ? String(row.description) : '',
            weight: Number(row.weight ?? 1.0),
          });
        }
        this.documentRelationshipContributions.set(documentId, map);
      } catch {
        // ignore
      }
    }
  }

  private removeDocumentContributionsSync(documentId: string): {
    touchedEntityIds: Set<string>;
    touchedRelationshipIds: Set<string>;
    entitiesNeedingEmbedding: Set<string>;
    deletedEntityIds: string[];
  } {
    const touchedEntityIds = new Set<string>();
    const touchedRelationshipIds = new Set<string>();
    const entitiesNeedingEmbedding = new Set<string>();
    const deletedEntityIds: string[] = [];

    const entityContribs = this.documentEntityContributions.get(documentId);
    const relContribs = this.documentRelationshipContributions.get(documentId);

    if (!entityContribs && !relContribs) {
      throw new Error(`No contribution records found for document '${documentId}'.`);
    }

    // Remove relationship contributions first (edges depend on nodes).
    if (relContribs) {
      for (const contrib of relContribs.values()) {
        const rel = this.relationships.get(contrib.relationshipId);
        if (!rel) continue;

        rel.weight = (Number.isFinite(rel.weight) ? rel.weight : 0) - contrib.weight;
        rel.sourceDocumentIds = rel.sourceDocumentIds.filter((id) => id !== documentId);
        touchedRelationshipIds.add(rel.id);
        if (contrib.weight !== 0) {
          this.markTopologyDirty();
        }

        if (rel.weight <= 0 || rel.sourceDocumentIds.length === 0) {
          this.relationships.delete(rel.id);
          this.unindexRelationshipForEntities(rel);
          this.markTopologyDirty();
          const pKey = GraphRAGEngine.pairKey(rel.sourceEntityId, rel.targetEntityId);
          if (this.relationshipsByPair.get(pKey)?.id === rel.id) {
            this.relationshipsByPair.delete(pKey);
          }
          try {
            (this.graph as any).dropEdge?.(rel.id);
          } catch {
            // ignore
          }
        } else {
          try {
            (this.graph as any).setEdgeAttribute?.(rel.id, 'weight', rel.weight);
          } catch {
            // ignore
          }
        }
      }
    }

    if (entityContribs) {
      for (const contrib of entityContribs.values()) {
        const entity = this.entities.get(contrib.entityId);
        if (!entity) continue;

        entity.frequency = (Number.isFinite(entity.frequency) ? entity.frequency : 0) - contrib.frequency;
        entity.sourceDocumentIds = entity.sourceDocumentIds.filter((id) => id !== documentId);
        touchedEntityIds.add(entity.id);
        entitiesNeedingEmbedding.add(entity.id);

        if (entity.frequency <= 0 || entity.sourceDocumentIds.length === 0) {
          // Drop incident relationships in O(deg(entity)).
          const incidentRelIds = this.relationshipsByEntity.get(entity.id);
          if (incidentRelIds) {
            for (const relId of [...incidentRelIds]) {
              const rel = this.relationships.get(relId);
              if (!rel) continue;
              this.relationships.delete(relId);
              this.unindexRelationshipForEntities(rel);
              const pKey = GraphRAGEngine.pairKey(rel.sourceEntityId, rel.targetEntityId);
              if (this.relationshipsByPair.get(pKey)?.id === relId) {
                this.relationshipsByPair.delete(pKey);
              }
              touchedRelationshipIds.add(relId);
              this.markTopologyDirty();
              try {
                (this.graph as any).dropEdge?.(relId);
              } catch {
                // ignore
              }
            }
          }

          this.entities.delete(entity.id);
          const normalized = entity.name.toLowerCase().trim();
          if (this.entitiesByNormalizedName.get(normalized)?.id === entity.id) {
            this.entitiesByNormalizedName.delete(normalized);
          }
          this.pendingEntityEmbeddingIds.delete(entity.id);
          this.entityVersions.delete(entity.id);
          this.indexedEntityVersions.delete(entity.id);
          this.entityEmbeddedTexts.delete(entity.id);
          this.loadedUnmodifiedEntityIds.delete(entity.id);
          this.markTopologyDirty();
          deletedEntityIds.push(entity.id);
          try {
            (this.graph as any).dropNode?.(entity.id);
          } catch {
            // ignore
          }
        }
      }
    }

    this.documentEntityContributions.delete(documentId);
    this.documentRelationshipContributions.delete(documentId);
    this.ingestedDocumentHashes.delete(documentId);

    return { touchedEntityIds, touchedRelationshipIds, entitiesNeedingEmbedding, deletedEntityIds };
  }
}
