/**
 * @file IKnowledgeGraph.ts
 * @description Knowledge Graph interface for storing and querying
 * entities, relationships, episodic memories, and semantic knowledge.
 *
 * @module AgentOS/Knowledge
 * @version 1.0.0
 */

// ============================================================================
// Core Types
// ============================================================================

/**
 * Unique identifier for entities and relations
 */
export type EntityId = string;
export type RelationId = string;

/**
 * Represents an entity (node) in the knowledge graph
 */
export interface KnowledgeEntity {
  /** Unique entity ID */
  id: EntityId;
  /** Entity type (person, concept, event, location, etc.) */
  type: EntityType;
  /** Human-readable label */
  label: string;
  /** Entity properties/attributes */
  properties: Record<string, unknown>;
  /** Vector embedding for similarity search */
  embedding?: number[];
  /** Confidence score (0-1) */
  confidence: number;
  /** Source of this knowledge */
  source: KnowledgeSource;
  /** Creation timestamp */
  createdAt: string;
  /** Last updated timestamp */
  updatedAt: string;
  /** Associated GMI or user ID */
  ownerId?: string;
  /** Tags for categorization */
  tags?: string[];
  /** Additional metadata */
  metadata?: Record<string, unknown>;
}

/**
 * Entity types in the knowledge graph
 */
export type EntityType =
  | 'person'
  | 'organization'
  | 'location'
  | 'event'
  | 'concept'
  | 'fact'
  | 'skill'
  | 'preference'
  | 'memory'
  | 'goal'
  | 'task'
  | 'document'
  | 'code'
  | 'custom';

/**
 * Source of knowledge
 */
export interface KnowledgeSource {
  /** Source type */
  type: 'user_input' | 'conversation' | 'rag_ingest' | 'web_search' | 'inference' | 'system';
  /** Source reference (conversation ID, document ID, URL, etc.) */
  reference?: string;
  /** Timestamp of extraction */
  timestamp: string;
  /** Extraction method */
  method?: string;
}

/**
 * Represents a relationship (edge) between entities
 */
export interface KnowledgeRelation {
  /** Unique relation ID */
  id: RelationId;
  /** Source entity ID */
  sourceId: EntityId;
  /** Target entity ID */
  targetId: EntityId;
  /** Relation type */
  type: RelationType;
  /** Relation label (e.g., "works_at", "knows", "caused_by") */
  label: string;
  /** Relation properties */
  properties?: Record<string, unknown>;
  /** Relation strength/weight (0-1) */
  weight: number;
  /** Is this relation bidirectional? */
  bidirectional: boolean;
  /** Confidence score */
  confidence: number;
  /** Source of this relation */
  source: KnowledgeSource;
  /** Creation timestamp */
  createdAt: string;
  /** Temporal validity (when was this relation true?) */
  validFrom?: string;
  validTo?: string;
}

/**
 * Relation types
 */
export type RelationType =
  | 'is_a'           // Taxonomy (cat IS_A animal)
  | 'part_of'        // Composition (wheel PART_OF car)
  | 'related_to'     // General association
  | 'causes'         // Causation
  | 'precedes'       // Temporal sequence
  | 'located_in'     // Spatial
  | 'created_by'     // Attribution
  | 'used_for'       // Purpose
  | 'has_property'   // Attribute
  | 'knows'          // Social
  | 'prefers'        // Preference
  | 'learned'        // Episodic
  | 'similar_to'     // Similarity
  | 'opposite_of'    // Contrast
  | 'custom';

// ============================================================================
// Episodic Memory Types
// ============================================================================

/**
 * Represents an episodic memory (specific experience/event)
 */
export interface EpisodicMemory {
  /** Unique memory ID */
  id: string;
  /** Memory type */
  type: 'conversation' | 'task' | 'discovery' | 'error' | 'success' | 'interaction';
  /** Summary of the episode */
  summary: string;
  /** Detailed description */
  description?: string;
  /** Participants (user IDs, GMI IDs) */
  participants: string[];
  /** Emotional valence (-1 to 1, negative to positive) */
  valence?: number;
  /** Importance score (0-1) */
  importance: number;
  /** Associated entity IDs */
  entityIds: EntityId[];
  /** Vector embedding */
  embedding?: number[];
  /** When did this happen? */
  occurredAt: string;
  /** Duration in milliseconds */
  durationMs?: number;
  /** Outcome/result */
  outcome?: 'success' | 'failure' | 'partial' | 'unknown';
  /** Lessons learned */
  insights?: string[];
  /** Raw context data */
  context?: Record<string, unknown>;
  /** Creation timestamp */
  createdAt: string;
  /** Access count (for decay/reinforcement) */
  accessCount: number;
  /** Last accessed timestamp */
  lastAccessedAt: string;
}

/**
 * Which episodic records {@link IKnowledgeGraph.deleteMemories} deletes: those whose `context.memoryTraceId` is one
 * of `traceIds`, and those whose `context.scope` and `context.scopeId` are one of `scopes`. A pair, not a bare scope
 * id: one id names several scopes (`user:42` and `organization:42`).
 */
export interface MemoryCopyFilter {
  traceIds?: readonly string[];
  scopes?: ReadonlyArray<{ scope: string; scopeId: string }>;
}

// ============================================================================
// Query Types
// ============================================================================

/**
 * Options for querying the knowledge graph
 */
export interface KnowledgeQueryOptions {
  /** Filter by entity types */
  entityTypes?: EntityType[];
  /** Filter by relation types */
  relationTypes?: RelationType[];
  /** Filter by owner */
  ownerId?: string;
  /** Filter by tags */
  tags?: string[];
  /** Minimum confidence threshold */
  minConfidence?: number;
  /** Include embeddings in results */
  includeEmbeddings?: boolean;
  /** Maximum results */
  limit?: number;
  /** Offset for pagination */
  offset?: number;
  /** Time range filter */
  timeRange?: {
    from?: string;
    to?: string;
  };
}

/**
 * Options for graph traversal
 */
export interface TraversalOptions {
  /** Maximum depth to traverse */
  maxDepth?: number;
  /** Relation types to follow */
  relationTypes?: RelationType[];
  /** Direction of traversal */
  direction?: 'outgoing' | 'incoming' | 'both';
  /** Minimum relation weight */
  minWeight?: number;
  /** Maximum nodes to visit */
  maxNodes?: number;
}

/**
 * Result of a graph traversal
 */
export interface TraversalResult {
  /** Starting entity */
  root: KnowledgeEntity;
  /** Discovered entities by depth level */
  levels: Array<{
    depth: number;
    entities: KnowledgeEntity[];
    relations: KnowledgeRelation[];
  }>;
  /** Total entities found */
  totalEntities: number;
  /** Total relations traversed */
  totalRelations: number;
}

/**
 * Semantic search options
 */
export interface SemanticSearchOptions {
  /** Query text */
  query: string;
  /** Search scope */
  scope?: 'entities' | 'memories' | 'all';
  /** Entity types to search */
  entityTypes?: EntityType[];
  /** Maximum results */
  topK?: number;
  /** Minimum similarity threshold (0-1) */
  minSimilarity?: number;
  /** Owner filter */
  ownerId?: string;
}

/**
 * Semantic search result
 */
export interface SemanticSearchResult {
  /** Matched entity or memory */
  item: KnowledgeEntity | EpisodicMemory;
  /** Item type */
  type: 'entity' | 'memory';
  /** Similarity score (0-1) */
  similarity: number;
  /** Related entities */
  relatedEntities?: KnowledgeEntity[];
}

// ============================================================================
// Knowledge Graph Interface
// ============================================================================

/**
 * Statistics about the knowledge graph
 */
export interface KnowledgeGraphStats {
  totalEntities: number;
  totalRelations: number;
  totalMemories: number;
  entitiesByType: Record<EntityType, number>;
  relationsByType: Record<RelationType, number>;
  avgConfidence: number;
  oldestEntry: string;
  newestEntry: string;
}

/**
 * Which relations of an entity a grouped neighbour read ({@link IKnowledgeGraph.getNeighborSummaries}) counts. Every
 * relation touches the entity, in either direction.
 */
export interface NeighborRelationFilter {
  /** Relation types to count; all types when absent or empty. */
  types?: RelationType[];
  /** Relation label to count (`KnowledgeRelation.label`); all labels when absent. */
  label?: string;
  /**
   * The `properties.scopeKey` a relation must carry; any scope when absent. A relation with no string scope key is
   * counted too only when {@link includeUnscoped} is true.
   */
  scopeKey?: string;
  /** With {@link scopeKey}: also count relations that carry no `properties.scopeKey`. @default false */
  includeUnscoped?: boolean;
  /** Maximum neighbours to return; all when absent. */
  limit?: number;
}

/** One neighbour of an entity in a grouped neighbour read. */
export interface NeighborSummary {
  /** The neighbour's entity id. */
  id: EntityId;
  /** Relations between the entity and this neighbour that the filter selected. */
  relationCount: number;
  /** The summed weight of those relations. */
  totalWeight: number;
}

/**
 * Interface for the Knowledge Graph system
 */
export interface IKnowledgeGraph {
  // ============ Initialization ============
  
  /**
   * Initialize the knowledge graph
   */
  initialize(): Promise<void>;

  // ============ Entity Operations ============
  
  /**
   * Add or update an entity
   */
  upsertEntity(entity: Omit<KnowledgeEntity, 'id' | 'createdAt' | 'updatedAt'> & { id?: EntityId }): Promise<KnowledgeEntity>;

  /**
   * Get entity by ID
   */
  getEntity(id: EntityId): Promise<KnowledgeEntity | undefined>;

  /**
   * Query entities
   */
  queryEntities(options?: KnowledgeQueryOptions): Promise<KnowledgeEntity[]>;

  /**
   * Delete an entity and its relations
   */
  deleteEntity(id: EntityId): Promise<boolean>;

  // ============ Relation Operations ============
  
  /**
   * Add or update a relation
   */
  upsertRelation(relation: Omit<KnowledgeRelation, 'id' | 'createdAt'> & { id?: RelationId }): Promise<KnowledgeRelation>;

  /**
   * Get relations for an entity
   */
  getRelations(entityId: EntityId, options?: { direction?: 'outgoing' | 'incoming' | 'both'; types?: RelationType[] }): Promise<KnowledgeRelation[]>;

  /**
   * Optional: bulk-load deduplicated relations incident to a batch of entity IDs.
   * Backends without this method fall back to per-entity {@link getRelations}.
   */
  getRelationsForEntities?(
    entityIds: readonly EntityId[],
    options?: { direction?: 'outgoing' | 'incoming' | 'both'; types?: RelationType[] },
  ): Promise<KnowledgeRelation[]>;

  /**
   * Optional: the distinct neighbours of an entity among the relations a {@link NeighborRelationFilter} selects,
   * grouped by the backend (one row per neighbour, not one per relation), strongest first: by summed relation weight,
   * then by id. Backends without it are read through {@link getRelations}.
   */
  getNeighborSummaries?(entityId: EntityId, filter: NeighborRelationFilter): Promise<NeighborSummary[]>;

  /**
   * Optional: the number of distinct neighbours of an entity among the relations a {@link NeighborRelationFilter}
   * selects (its `limit` is ignored), counted by the backend without reading the relations.
   */
  countNeighbors?(entityId: EntityId, filter: NeighborRelationFilter): Promise<number>;

  /**
   * Optional: every relation a {@link NeighborRelationFilter} selects between an entity and its `limit` strongest
   * neighbours, as ranked by {@link getNeighborSummaries}, in one read.
   */
  getRelationsToTopNeighbors?(entityId: EntityId, filter: NeighborRelationFilter): Promise<KnowledgeRelation[]>;

  /**
   * Delete a relation
   */
  deleteRelation(id: RelationId): Promise<boolean>;

  /**
   * Batch upsert entities and relations in a single backend operation (for example,
   * one SQL transaction with chunked multi-row upserts) to avoid per-item roundtrips
   * during high-fanout entity-graph ingestion.
   *
   * Implementations upsert all `entities` before `relations` so foreign-key constraints
   * are satisfied, preserve `createdAt` on existing rows, and treat empty inputs as a
   * no-op. Optional: callers fall back to `upsertEntity` and `upsertRelation` when absent.
   *
   * When a batch runs inside an open transaction on a connection-scoped backend (such as
   * PostgreSQL, including inside a write-barrier holder) and fails, implementations throw
   * `EntityGraphBatchInTransactionError` with `recovered: true` only when the savepoint was
   * confirmed created, rolled back, and released (otherwise `recovered: false` with
   * `recoveryError`). Callers must never fall back to per-item `upsertEntity` or
   * `upsertRelation` calls after that error, because those calls run on another pooled
   * connection; retrying `upsertEntityGraphBatch` itself stays on the same transaction when
   * `recovered` is `true`.
   */
  upsertEntityGraphBatch?(
    entities: ReadonlyArray<Omit<KnowledgeEntity, 'id' | 'createdAt' | 'updatedAt'> & { id?: EntityId }>,
    relations: ReadonlyArray<Omit<KnowledgeRelation, 'id' | 'createdAt'> & { id?: RelationId }>,
  ): Promise<void>;

  // ============ Episodic Memory Operations ============
  
  /**
   * Record an episodic memory. A record whose context names a memory trace (`memoryTraceId`, as `MemoryStore.store`
   * writes it) is the trace's copy; the in-memory, SQL and Neo4j graphs keep one copy per trace, so recording the
   * trace again replaces it.
   */
  recordMemory(memory: Omit<EpisodicMemory, 'id' | 'createdAt' | 'accessCount' | 'lastAccessedAt'>): Promise<EpisodicMemory>;

  /**
   * Get memory by ID
   */
  getMemory(id: string): Promise<EpisodicMemory | undefined>;

  /**
   * Query episodic memories
   */
  queryMemories(options?: {
    types?: EpisodicMemory['type'][];
    participants?: string[];
    minImportance?: number;
    timeRange?: { from?: string; to?: string };
    limit?: number;
  }): Promise<EpisodicMemory[]>;

  /**
   * Recall relevant memories (updates access count)
   */
  recallMemories(query: string, topK?: number): Promise<EpisodicMemory[]>;

  /**
   * Delete the episodic records that copy memory traces ({@link MemoryCopyFilter}). `MemoryStore.store` records each
   * trace here with its full text, so a deleted trace takes its record with it. Optional: a graph without it keeps
   * its records, and `CognitiveMemoryManager.deleteScope` reports it as not reached.
   *
   * @returns The number of records deleted.
   */
  deleteMemories?(filter: MemoryCopyFilter): Promise<number>;

  // ============ Graph Traversal ============
  
  /**
   * Traverse the graph from a starting entity
   */
  traverse(startEntityId: EntityId, options?: TraversalOptions): Promise<TraversalResult>;

  /**
   * Find shortest path between two entities
   */
  findPath(sourceId: EntityId, targetId: EntityId, maxDepth?: number): Promise<Array<{ entity: KnowledgeEntity; relation?: KnowledgeRelation }> | null>;

  /**
   * Get neighborhood of an entity
   */
  getNeighborhood(entityId: EntityId, depth?: number): Promise<{ entities: KnowledgeEntity[]; relations: KnowledgeRelation[] }>;

  // ============ Semantic Search ============
  
  /**
   * Semantic search across entities and memories
   */
  semanticSearch(options: SemanticSearchOptions): Promise<SemanticSearchResult[]>;

  // ============ Knowledge Extraction ============
  
  /**
   * Extract entities and relations from text
   */
  extractFromText(text: string, options?: { extractRelations?: boolean; entityTypes?: EntityType[] }): Promise<{
    entities: KnowledgeEntity[];
    relations: KnowledgeRelation[];
  }>;

  // ============ Maintenance ============
  
  /**
   * Merge duplicate entities
   */
  mergeEntities(entityIds: EntityId[], primaryId: EntityId): Promise<KnowledgeEntity>;

  /**
   * Decay old memories (reduce importance over time)
   */
  decayMemories(decayFactor?: number): Promise<number>;

  /**
   * Get knowledge graph statistics
   */
  getStats(): Promise<KnowledgeGraphStats>;

  /**
   * Clear all knowledge
   */
  clear(): Promise<void>;
}



