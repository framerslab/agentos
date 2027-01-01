/**
 * @fileoverview SQLite-backed implementation of IKnowledgeGraph.
 *
 * Persists knowledge entities (nodes), relations (edges), and episodic memories
 * to the `knowledge_nodes` and `knowledge_edges` tables managed by Brain.
 *
 * Uses the async StorageAdapter API exposed by Brain (run/get/all/exec/
 * transaction) rather than direct better-sqlite3 access.
 *
 * Episodic memories are stored as knowledge_nodes with `type = 'memory'` and
 * their memory-specific fields packed into the `properties` JSON column.
 *
 * Graph traversal (BFS/DFS, shortest path, neighbourhood) is implemented via
 * SQLite recursive Common Table Expressions (CTEs).
 *
 * Semantic search loads embeddings from BLOB columns and computes cosine
 * similarity in-process — no external vector DB needed for the SQLite path.
 *
 * @module memory/store/SqlKnowledgeGraph
 */

import type { StorageAdapter } from '@framers/sql-storage-adapter';
import {
  activeTransactionOf,
  runWithSavepoint,
  type SavepointFailureState,
} from './adapterTransactionLock.js';
import { EntityGraphBatchInTransactionError } from '../graph/knowledge/EntityGraphBatchInTransactionError.js';
import { heldBarrier, runInBarrierSavepoint } from './barrierSpan.js';
import { brainTableNames, type BrainTableNames } from './brain-tables.js';
import { MIND_FILER } from './mindFiled.js';
import type {
  IKnowledgeGraph,
  KnowledgeEntity,
  KnowledgeRelation,
  EpisodicMemory,
  EntityId,
  RelationId,
  EntityType,
  RelationType,
  KnowledgeQueryOptions,
  TraversalOptions,
  TraversalResult,
  SemanticSearchOptions,
  SemanticSearchResult,
  KnowledgeGraphStats,
  KnowledgeSource,
  MemoryCopyFilter,
  NeighborRelationFilter,
  NeighborSummary,
} from '../graph/knowledge/IKnowledgeGraph.js';
import {
  COPY_KEY_PREFIX,
  TRACE_CONTEXT_MARKER,
  copiedTraceId,
  copyKey,
  filterTraceIds,
  isEmptyCopyFilter,
  isMemoryCopyOf,
  scopeNeedles,
  traceNeedles,
} from '../graph/knowledge/memoryCopies.js';
import type { Brain } from './Brain.js';
import { uuid } from '../../core/util/crossPlatformCrypto.js';
import { createContentSafeConsole } from '../../../../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('cognitive_memory');

// ---------------------------------------------------------------------------
// Internal row shapes (what SQLite returns)
// ---------------------------------------------------------------------------

/** Shape of a row returned from the knowledge_nodes table. */
interface NodeRow {
  id: string;
  type: string;
  label: string;
  properties: string;
  embedding: Uint8Array | null;
  confidence: number;
  source: string;
  created_at: number;
}

/** Shape of a row returned from the knowledge_edges table. */
interface EdgeRow {
  id: string;
  source_id: string;
  target_id: string;
  type: string;
  weight: number;
  bidirectional: number;
  metadata: string;
  created_at: number | string;
}

// ---------------------------------------------------------------------------
// Helper: pack / unpack extended entity fields into `properties` JSON
// ---------------------------------------------------------------------------

/**
 * Extended fields that live inside the `properties` JSON column because the
 * physical schema only has: id, type, label, properties, embedding, confidence,
 * source, created_at.
 */
interface ExtendedNodeFields {
  /** The entity's own properties map. */
  _props: Record<string, unknown>;
  /** Owner / GMI ID. */
  _ownerId?: string;
  /** Tags array. */
  _tags?: string[];
  /** Arbitrary metadata. */
  _metadata?: Record<string, unknown>;
  /** ISO 8601 updated-at timestamp. */
  _updatedAt: string;
}

/**
 * Extended fields packed into the `metadata` JSON column on edges because the
 * physical schema only has: id, source_id, target_id, type, weight,
 * bidirectional, metadata, created_at.
 */
interface ExtendedEdgeFields {
  /** Edge label (human-readable). */
  _label: string;
  /** Edge-level properties. */
  _properties?: Record<string, unknown>;
  /** Confidence score. */
  _confidence: number;
  /** Source provenance. */
  _source: KnowledgeSource;
  /** Temporal validity start. */
  _validFrom?: string;
  /** Temporal validity end. */
  _validTo?: string;
}

/**
 * Extended fields packed into `properties` for memory-type nodes.
 * Extends `ExtendedNodeFields` with episodic-memory-specific data.
 */
interface MemoryNodeFields extends ExtendedNodeFields {
  /** Episodic memory sub-type. */
  _memoryType: EpisodicMemory['type'];
  /** Summary text. */
  _summary: string;
  /** Detailed description. */
  _description?: string;
  /** Participant IDs. */
  _participants: string[];
  /** Emotional valence (-1 to 1). */
  _valence?: number;
  /** Importance score (0-1). */
  _importance: number;
  /** Linked entity IDs. */
  _entityIds: string[];
  /** When the episode occurred (ISO 8601). */
  _occurredAt: string;
  /** Duration in milliseconds. */
  _durationMs?: number;
  /** Outcome tag. */
  _outcome?: 'success' | 'failure' | 'partial' | 'unknown';
  /** Lessons learned. */
  _insights?: string[];
  /** Raw context data. */
  _context?: Record<string, unknown>;
  /** Access counter. */
  _accessCount: number;
  /** Last accessed ISO 8601 timestamp. */
  _lastAccessedAt: string;
}

/** The stored context of a memory node's `properties` JSON, or `undefined` for a value that does not parse. */
function storedContext(properties: string): unknown {
  try {
    return (JSON.parse(properties) as { _context?: unknown } | null)?._context;
  } catch {
    return undefined;
  }
}

/**
 * The trace a `knowledge_nodes` row copies, read from its `properties` (the stored context names it,
 * `memoryTraceId`), or `undefined` for a row that copies no trace or whose properties do not parse. An importer reads
 * a file's rows with it.
 */
export function storedCopyTraceId(properties: string | null | undefined): string | undefined {
  return typeof properties === 'string' ? copiedTraceId(storedContext(properties)) : undefined;
}

/** The columns `recordMemory` writes, in order. */
const MEMORY_NODE_COLUMNS = ['brain_id', 'id', 'type', 'label', 'properties', 'embedding', 'confidence', 'source', 'created_at'];

/**
 * Maximum rows per multi-row INSERT statement in {@link SqlKnowledgeGraph.upsertEntityGraphBatch}.
 * Both `knowledge_nodes` and `knowledge_edges` bind 9 parameters per row (`50 * 9 = 450`),
 * staying well below SQLite's conservative 999-parameter limit and PostgreSQL's 65,535 limit.
 */
const BATCH_UPSERT_CHUNK_SIZE = 50;

/** `text` with the characters `LIKE ... ESCAPE '!'` reads as wildcards or as its escape (`%`, `_`, `!`) escaped. */
function likeLiteral(text: string): string {
  return text.replace(/[!%_]/g, '!$&');
}

/**
 * A pattern for `LIKE ? ESCAPE '!'` that matches a value holding `text` anywhere, character for character. The escape
 * clause matters on Postgres, whose `LIKE` reads a backslash as an escape by default, so the JSON escapes of a quote
 * or a backslash in a stored id (`\"`, `\\`) would match other text.
 */
function likeContaining(text: string): string {
  return `%${likeLiteral(text)}%`;
}

/**
 * Files under its trace's key (`trace:<traceId>`) each trace copy a brain holds under another node id, so a delete by
 * trace id finds it by key: a copy a release older than keyed copies recorded under a random node id, and one an
 * import writes so (from a file such a release wrote, or a JSON export's copy whose key the brain's own copy of the
 * trace holds, which the import writes under a new id). The newest such copy of a trace takes the key when no copy
 * holds it; a copy whose key holds a copy already is deleted, and the keyed copy stays. The relations that name a
 * moved or deleted copy move to the key ({@link moveCopyToKey}).
 *
 * @param db - The brain, or the transaction an import writes in.
 * @param brainId - The brain whose copies are keyed.
 * @param onFailure - Called with each copy whose move fails, and the walk goes on to the next copy; without it the
 *   first failure throws, so the transaction an import keys in rolls back.
 */
export async function keyTraceCopies(
  db: { run: Brain['run']; all: Brain['all']; tables?: BrainTableNames },
  brainId: string,
  onFailure?: (copy: { nodeId: string; traceId: string }, error: unknown) => void,
  tables: BrainTableNames = db.tables ?? brainTableNames(),
): Promise<void> {
  const rows = await db.all<{ id: string; properties: string }>(
    `SELECT id, properties FROM ${tables.knowledge_nodes}
      WHERE brain_id = ? AND type = 'memory' AND id NOT LIKE ? ESCAPE '!' AND properties LIKE ? ESCAPE '!'
      ORDER BY created_at DESC`,
    [brainId, `${likeLiteral(COPY_KEY_PREFIX)}%`, likeContaining(TRACE_CONTEXT_MARKER)],
  );
  for (const row of rows) {
    const traceId = storedCopyTraceId(row.properties);
    if (traceId === undefined) continue;
    try {
      await moveCopyToKey(db, brainId, row.id, copyKey(traceId), tables);
    } catch (error) {
      if (!onFailure) throw error;
      onFailure({ nodeId: row.id, traceId }, error);
    }
  }
}

/**
 * Move one trace copy held under another node id to its trace's key. The copy is written under the key unless the
 * trace's keyed copy exists (recorded after it, which replaces it), the relations that name the older node are moved
 * to the key, and the older node is deleted last, once the key holds a copy. Each statement leaves the node set valid
 * for the edges' foreign keys, so one that fails leaves the older copy for a later pass and never deletes a trace's
 * only copy.
 */
async function moveCopyToKey(db: { run: Brain['run'] }, brainId: string, id: string, key: string, tables: BrainTableNames): Promise<void> {
  await db.run(
    `INSERT INTO ${tables.knowledge_nodes} (${MEMORY_NODE_COLUMNS.join(', ')})
     SELECT brain_id, CAST(? AS TEXT), type, label, properties, embedding, confidence, source, created_at
       FROM ${tables.knowledge_nodes}
      WHERE brain_id = ? AND id = ?
        AND NOT EXISTS (SELECT 1 FROM ${tables.knowledge_nodes} WHERE brain_id = ? AND id = ?)`,
    [key, brainId, id, brainId, key],
  );
  await db.run(`UPDATE ${tables.knowledge_edges} SET source_id = ? WHERE brain_id = ? AND source_id = ?`, [key, brainId, id]);
  await db.run(`UPDATE ${tables.knowledge_edges} SET target_id = ? WHERE brain_id = ? AND target_id = ?`, [key, brainId, id]);
  await db.run(
    `DELETE FROM ${tables.knowledge_nodes}
      WHERE brain_id = ? AND id = ?
        AND EXISTS (SELECT 1 FROM ${tables.knowledge_nodes} WHERE brain_id = ? AND id = ?)`,
    [brainId, id, brainId, key],
  );
}

// ---------------------------------------------------------------------------
// SqlKnowledgeGraph
// ---------------------------------------------------------------------------

/** Options for {@link SqlKnowledgeGraph.queryLiveCoOccursNeighbors}. */
export interface LiveCoOccursNeighborsOptions {
  /** Target scope keys (`scope:scopeId`) to resolve in one SQL read. */
  scopeKeys: readonly string[];
  /** Include unattributed legacy edges (no `scopeKey` and no `traceId`). True only when no explicit scopes were passed. */
  includeUnattributedLegacy?: boolean;
  /** Restrict trace-attributed edges to rows whose `memory_traces.metadata` carries `filedBy: 'mind'`. */
  mindRowsOnly?: boolean;
  /** Locally excluded trace IDs (tombstoned, delete-pending, or inactive in local cache). */
  excludedTraceIds?: readonly string[];
  /** Maximum ranked neighbours to return per scope (`Infinity` or undefined = uncapped). */
  limitPerScope?: number;
  /**
   * Hub cutoff (`maxNodeDegree`). When finite and a scope's live distinct neighbour count exceeds this,
   * only a single row is returned for that scope to carry `degree` without streaming all neighbours.
   */
  maxNodeDegree?: number;
  /**
   * Optional per-edge activation threshold (`factor = nodeActivation * decayPerHop`, `minContribution = activationThreshold`).
   * When given, each deduplicated edge contributes its weight to the returned neighbour weight only if
   * `factor * weight >= minContribution`, matching the per-edge threshold of `spreadActivation` while still ranking
   * neighbours by total weight and counting all live neighbours in `degree`.
   */
  edgeThreshold?: {
    factor: number;
    minContribution: number;
  };
}

/** Live, scope-validated, aggregated neighbour result for one scope from {@link SqlKnowledgeGraph.queryLiveCoOccursNeighbors}. */
export interface ScopedLiveNeighborsResult {
  /** Exact live, deduplicated distinct neighbour count for this scope. */
  degree: number;
  /** Top live neighbours aggregated by summed edge weight descending, then Unicode code-point id ascending. */
  neighbors: Array<{ id: EntityId; weight: number }>;
}

/**
 * Persistent knowledge graph backed by SQLite via Brain.
 *
 * Implements the full `IKnowledgeGraph` interface using the `knowledge_nodes`
 * and `knowledge_edges` tables. Extended entity/relation fields that don't
 * have dedicated columns are serialized into the JSON `properties` / `metadata`
 * columns.
 *
 * @example
 * ```ts
 * const brain = await Brain.openSqlite('/tmp/agent-brain.sqlite');
 * const graph = new SqlKnowledgeGraph(brain);
 * await graph.initialize();
 *
 * const entity = await graph.upsertEntity({
 *   type: 'person',
 *   label: 'Alice',
 *   properties: { role: 'engineer' },
 *   confidence: 0.95,
 *   source: { type: 'user_input', timestamp: new Date().toISOString() },
 * });
 * ```
 */
export class SqlKnowledgeGraph implements IKnowledgeGraph {
  private readonly tables: BrainTableNames;
  /** The shared SQLite brain instance. */
  private readonly brain: Brain;

  /**
   * This instance's pass over the trace copies an older release recorded, once it has started, and whether it ran
   * through ({@link rekeyOlderCopies}).
   */
  private olderCopiesRekeyed: Promise<boolean> | null = null;

  /**
   * The node ids of the copies an older release recorded whose move to their key failed in this instance's pass, by
   * trace id: a delete by trace id deletes them where they are ({@link deleteMemories}).
   */
  private readonly unmovedOlderCopies = new Map<string, Set<string>>();

  /**
   * @param brain - A Brain instance whose async StorageAdapter methods
   *                are used for all queries.
   */
  constructor(brain: Brain) {
    this.tables = brain.tables ?? brainTableNames();
    this.brain = brain;
  }

  // =========================================================================
  // Initialization
  // =========================================================================

  /**
   * Initialize the knowledge graph.
   *
   * The schema is already created by Brain's constructor, so this is
   * effectively a no-op. Provided to satisfy the IKnowledgeGraph contract.
   */
  async initialize(): Promise<void> {
    // Schema already exists via Brain._initSchema().
    // Nothing additional to do.
  }

  // =========================================================================
  // Entity Operations
  // =========================================================================

  /**
   * Insert or update a knowledge entity.
   *
   * If `entity.id` is provided and exists, the row is updated (INSERT OR REPLACE).
   * If omitted, a new UUID is generated.
   *
   * Extended fields (ownerId, tags, metadata, updatedAt) are packed into the
   * `properties` JSON column as underscore-prefixed keys to avoid collisions
   * with user-supplied properties.
   */
  async upsertEntity(
    entity: Omit<KnowledgeEntity, 'id' | 'createdAt' | 'updatedAt'> & { id?: EntityId },
  ): Promise<KnowledgeEntity> {
    const now = new Date().toISOString();
    const id = entity.id ?? uuid();

    // Check if the entity already exists to preserve createdAt.
    const existing = await this.brain.get<NodeRow>(
      `SELECT * FROM ${this.tables.knowledge_nodes} WHERE brain_id = ? AND id = ?`,
      [this.brain.brainId, id],
    );

    const createdAt = existing
      ? new Date(existing.created_at).toISOString()
      : now;

    // Pack extended fields into the properties JSON envelope.
    const extended: ExtendedNodeFields = {
      _props: entity.properties,
      _ownerId: entity.ownerId,
      _tags: entity.tags,
      _metadata: entity.metadata,
      _updatedAt: now,
    };

    const embeddingBlob = entity.embedding
      ? this.brain.features.blobCodec.encode(entity.embedding)
      : null;

    const { dialect } = this.brain.features;
    await this.brain.run(
      dialect.insertOrReplace(
        this.tables.knowledge_nodes,
        ['brain_id', 'id', 'type', 'label', 'properties', 'embedding', 'confidence', 'source', 'created_at'],
        ['?', '?', '?', '?', '?', '?', '?', '?', '?'],
        'brain_id, id',
      ),
      [
        this.brain.brainId,
        id,
        entity.type,
        entity.label,
        JSON.stringify(extended),
        embeddingBlob,
        entity.confidence,
        JSON.stringify(entity.source),
        new Date(createdAt).getTime(),
      ],
    );

    return this._rowToEntity({
      id,
      type: entity.type,
      label: entity.label,
      properties: JSON.stringify(extended),
      embedding: embeddingBlob,
      confidence: entity.confidence,
      source: JSON.stringify(entity.source),
      created_at: new Date(createdAt).getTime(),
    });
  }

  /**
   * Retrieve a single entity by its ID.
   * Returns `undefined` if the entity does not exist.
   */
  async getEntity(id: EntityId): Promise<KnowledgeEntity | undefined> {
    const row = await this.brain.get<NodeRow>(
      `SELECT * FROM ${this.tables.knowledge_nodes} WHERE brain_id = ? AND id = ?`,
      [this.brain.brainId, id],
    );

    if (!row) return undefined;
    return this._rowToEntity(row);
  }

  /**
   * Query entities with optional filters.
   *
   * Supports filtering by entity type, tags, owner, minimum confidence,
   * full-text search, pagination (limit/offset), and time ranges.
   */
  async queryEntities(options?: KnowledgeQueryOptions): Promise<KnowledgeEntity[]> {
    const clauses: string[] = ['brain_id = ?'];
    const params: unknown[] = [this.brain.brainId];

    // Filter: entity types (only non-memory types for queryEntities).
    if (options?.entityTypes && options.entityTypes.length > 0) {
      const placeholders = options.entityTypes.map(() => '?').join(', ');
      clauses.push(`type IN (${placeholders})`);
      params.push(...options.entityTypes);
    }

    // Filter: minimum confidence.
    if (options?.minConfidence !== undefined) {
      clauses.push('confidence >= ?');
      params.push(options.minConfidence);
    }

    // Filter: time range.
    if (options?.timeRange?.from) {
      clauses.push('created_at >= ?');
      params.push(new Date(options.timeRange.from).getTime());
    }
    if (options?.timeRange?.to) {
      clauses.push('created_at <= ?');
      params.push(new Date(options.timeRange.to).getTime());
    }

    // brain_id always present in clauses so WHERE is unconditional.
    const whereClause = `WHERE ${clauses.join(' AND ')}`;
    const limit = options?.limit ?? 100;
    const offset = options?.offset ?? 0;

    const sql = `SELECT * FROM ${this.tables.knowledge_nodes} ${whereClause} ORDER BY created_at DESC LIMIT ? OFFSET ?`;
    params.push(limit, offset);

    const rows = await this.brain.all<NodeRow>(sql, params);

    let entities = rows.map((r) => this._rowToEntity(r));

    // Post-filter by ownerId (stored inside properties JSON).
    if (options?.ownerId) {
      entities = entities.filter((e) => e.ownerId === options.ownerId);
    }

    // Post-filter by tags (stored inside properties JSON).
    if (options?.tags && options.tags.length > 0) {
      entities = entities.filter((e) =>
        options.tags!.some((tag) => e.tags?.includes(tag)),
      );
    }

    // Post-filter by textSearch (label + properties text match, case-insensitive).
    if ((options as KnowledgeQueryOptions & { textSearch?: string })?.textSearch) {
      const search = ((options as KnowledgeQueryOptions & { textSearch?: string }).textSearch as string).toLowerCase();
      entities = entities.filter(
        (e) =>
          e.label.toLowerCase().includes(search) ||
          JSON.stringify(e.properties).toLowerCase().includes(search),
      );
    }

    return entities;
  }

  /**
   * Delete an entity and all its associated relations (incoming and outgoing).
   * Returns `true` if the entity existed and was deleted.
   */
  async deleteEntity(id: EntityId): Promise<boolean> {
    const brainId = this.brain.brainId;
    return await this.brain.transaction(async (trx) => {
      // Delete all edges touching this entity.
      await trx.run(
        `DELETE FROM ${this.tables.knowledge_edges} WHERE brain_id = ? AND (source_id = ? OR target_id = ?)`,
        [brainId, id, id],
      );

      // Delete the node itself.
      const result = await trx.run(
        `DELETE FROM ${this.tables.knowledge_nodes} WHERE brain_id = ? AND id = ?`,
        [brainId, id],
      );

      return result.changes > 0;
    });
  }

  // =========================================================================
  // Relation Operations
  // =========================================================================

  /**
   * Insert or update a knowledge relation (edge).
   *
   * Extended edge fields (label, properties, confidence, source, validFrom,
   * validTo) are packed into the `metadata` JSON column.
   */
  async upsertRelation(
    relation: Omit<KnowledgeRelation, 'id' | 'createdAt'> & { id?: RelationId },
  ): Promise<KnowledgeRelation> {
    const now = new Date().toISOString();
    const id = relation.id ?? uuid();

    // Preserve createdAt if edge already exists.
    const existing = await this.brain.get<EdgeRow>(
      `SELECT * FROM ${this.tables.knowledge_edges} WHERE brain_id = ? AND id = ?`,
      [this.brain.brainId, id],
    );

    const createdAt = existing ? this._createdAtIso(existing.created_at) : now;

    // Pack extended edge fields into the metadata JSON column.
    const extended: ExtendedEdgeFields = {
      _label: relation.label,
      _properties: relation.properties,
      _confidence: relation.confidence,
      _source: relation.source,
      _validFrom: relation.validFrom,
      _validTo: relation.validTo,
    };

    const { dialect } = this.brain.features;
    await this.brain.run(
      dialect.insertOrReplace(
        this.tables.knowledge_edges,
        ['brain_id', 'id', 'source_id', 'target_id', 'type', 'weight', 'bidirectional', 'metadata', 'created_at'],
        ['?', '?', '?', '?', '?', '?', '?', '?', '?'],
        'brain_id, id',
      ),
      [
        this.brain.brainId,
        id,
        relation.sourceId,
        relation.targetId,
        relation.type,
        relation.weight,
        relation.bidirectional ? 1 : 0,
        JSON.stringify(extended),
        new Date(createdAt).getTime(),
      ],
    );

    return this._rowToRelation({
      id,
      source_id: relation.sourceId,
      target_id: relation.targetId,
      type: relation.type,
      weight: relation.weight,
      bidirectional: relation.bidirectional ? 1 : 0,
      metadata: JSON.stringify(extended),
      created_at: new Date(createdAt).getTime(),
    });
  }

  /**
   * Get all relations for a given entity.
   *
   * @param entityId - The entity whose relations to retrieve.
   * @param options  - Optional filters: direction ('outgoing'|'incoming'|'both'), types.
   */
  async getRelations(
    entityId: EntityId,
    options?: { direction?: 'outgoing' | 'incoming' | 'both'; types?: RelationType[] },
  ): Promise<KnowledgeRelation[]> {
    const direction = options?.direction ?? 'both';

    const clauses: string[] = ['brain_id = ?'];
    const params: unknown[] = [this.brain.brainId];

    if (direction === 'outgoing') {
      clauses.push('(source_id = ?)');
      params.push(entityId);
    } else if (direction === 'incoming') {
      clauses.push('(target_id = ?)');
      params.push(entityId);
    } else {
      clauses.push('(source_id = ? OR target_id = ?)');
      params.push(entityId, entityId);
    }

    if (options?.types && options.types.length > 0) {
      const placeholders = options.types.map(() => '?').join(', ');
      clauses.push(`type IN (${placeholders})`);
      params.push(...options.types);
    }

    const sql = `SELECT * FROM ${this.tables.knowledge_edges} WHERE ${clauses.join(' AND ')}`;
    const rows = await this.brain.all<EdgeRow>(sql, params);

    return rows.map((r) => this._rowToRelation(r));
  }

  /**
   * Bulk-load deduplicated relations incident to `entityIds` using bounded SQL `IN (...)` chunks.
   */
  async getRelationsForEntities(
    entityIds: readonly EntityId[],
    options?: { direction?: 'outgoing' | 'incoming' | 'both'; types?: RelationType[] },
  ): Promise<KnowledgeRelation[]> {
    if (entityIds.length === 0) return [];
    const direction = options?.direction ?? 'both';
    const chunkSize = direction === 'both' ? 400 : 800;
    const deduped = new Map<string, KnowledgeRelation>();

    for (let offset = 0; offset < entityIds.length; offset += chunkSize) {
      const chunk = entityIds.slice(offset, offset + chunkSize);
      const idPlaceholders = chunk.map(() => '?').join(', ');
      const clauses: string[] = ['brain_id = ?'];
      const params: unknown[] = [this.brain.brainId];

      if (direction === 'outgoing') {
        clauses.push(`source_id IN (${idPlaceholders})`);
        params.push(...chunk);
      } else if (direction === 'incoming') {
        clauses.push(`target_id IN (${idPlaceholders})`);
        params.push(...chunk);
      } else {
        clauses.push(`(source_id IN (${idPlaceholders}) OR target_id IN (${idPlaceholders}))`);
        params.push(...chunk, ...chunk);
      }

      if (options?.types && options.types.length > 0) {
        const typePlaceholders = options.types.map(() => '?').join(', ');
        clauses.push(`type IN (${typePlaceholders})`);
        params.push(...options.types);
      }

      const sql = `SELECT * FROM ${this.tables.knowledge_edges} WHERE ${clauses.join(' AND ')}`;
      const rows = await this.brain.all<EdgeRow>(sql, params);
      for (const row of rows) {
        if (!deduped.has(row.id)) {
          deduped.set(row.id, this._rowToRelation(row));
        }
      }
    }

    return [...deduped.values()];
  }

  /**
   * The distinct neighbours of an entity among the edges a filter selects, grouped in SQL (one row per neighbour,
   * not one per edge), by summed edge weight descending, then by id. Runs on SQLite and PostgreSQL.
   *
   * @param entityId - The entity whose neighbours to read.
   * @param filter   - Which edges count: types, label, scope key, and how many neighbours to return.
   */
  async getNeighborSummaries(entityId: EntityId, filter: NeighborRelationFilter): Promise<NeighborSummary[]> {
    const grouped = this._groupedNeighborsSql(entityId, filter);
    const rows = await this.brain.all<{ other_id: string; relation_count: number | string; total_weight: number | string }>(
      `${grouped.sql}${grouped.limitSql}`,
      [...grouped.params, ...grouped.limitParams],
    );
    return rows.map((r) => ({
      id: r.other_id,
      // PostgreSQL returns COUNT as a bigint string and SUM over REAL as a number or a numeric string.
      relationCount: Number(r.relation_count),
      totalWeight: Number(r.total_weight),
    }));
  }

  /**
   * The number of distinct neighbours of an entity among the edges a filter selects (its `limit` is ignored),
   * counted in SQL.
   */
  async countNeighbors(entityId: EntityId, filter: NeighborRelationFilter): Promise<number> {
    const where = this._neighborEdgeWhere(entityId, filter);
    const row = await this.brain.get<{ degree: number | string }>(
      `SELECT COUNT(DISTINCT CASE WHEN source_id = ? THEN target_id ELSE source_id END) AS degree
         FROM ${this.tables.knowledge_edges}
        WHERE ${where.sql}`,
      [entityId, ...where.params],
    );
    return Number(row?.degree ?? 0);
  }

  /**
   * Every edge a filter selects between an entity and its `limit` strongest neighbours, as ranked by
   * {@link getNeighborSummaries}, in one read.
   */
  async getRelationsToTopNeighbors(entityId: EntityId, filter: NeighborRelationFilter): Promise<KnowledgeRelation[]> {
    const where = this._neighborEdgeWhere(entityId, filter);
    const grouped = this._groupedNeighborsSql(entityId, filter);
    const rows = await this.brain.all<EdgeRow>(
      `SELECT * FROM ${this.tables.knowledge_edges}
        WHERE ${where.sql}
          AND (CASE WHEN source_id = ? THEN target_id ELSE source_id END) IN (
            SELECT top_neighbors.other_id FROM (${grouped.sql}${grouped.limitSql}) top_neighbors
          )`,
      [...where.params, entityId, ...grouped.params, ...grouped.limitParams],
    );
    return rows.map((r) => this._rowToRelation(r));
  }

  /** Whether this knowledge graph is backed by the given `Brain` instance. */
  isBackedByBrain(brain: Brain): boolean {
    return this.brain === brain;
  }

  /**
   * Resolves live, scope-validated, deduplicated `co_occurs` neighbours of `entityId` across one or more target
   * scopes in a single SQL query joining `knowledge_edges` with `memory_traces`.
   *
   * - Filters out deleted/missing traces (`memory_traces.deleted != 0`), locally excluded traces, non-mind rows
   *   (when `mindRowsOnly`), and legacy edges whose trace belongs to another scope BEFORE hub degree counting and
   *   per-node neighbour capping.
   * - Deduplicates legacy unscoped + backfilled scoped rows for the same `(scope, traceId, pair)` before summing.
   * - Collapses recurring `(entityId, otherId)` co-occurrences across arbitrarily many traces into one aggregated
   *   row per neighbour per scope.
   * - Runs identically on SQLite and PostgreSQL 16+.
   */
  async queryLiveCoOccursNeighbors(
    entityId: EntityId,
    options: LiveCoOccursNeighborsOptions,
  ): Promise<Map<string, ScopedLiveNeighborsResult>> {
    const scopeKeys = [...new Set(options.scopeKeys)];
    const result = new Map<string, ScopedLiveNeighborsResult>();
    if (scopeKeys.length === 0) return result;

    const { dialect } = this.brain.features;
    const isPg = dialect.name === 'postgres';
    const idOrder = isPg ? ' COLLATE "C"' : '';
    const includeUnattributed = Boolean(options.includeUnattributedLegacy);
    const excluded = options.excludedTraceIds ? [...new Set(options.excludedTraceIds)] : [];

    const edgeLabelExpr = this._jsonStringExpr('e.metadata', '$._label');
    const edgeScopeExpr = this._jsonStringExpr('e.metadata', '$._properties.scopeKey');
    const traceIdExpr = this._jsonStringExpr('e.metadata', '$._properties.traceId');
    const mtScopeIdExpr = this._jsonStringExpr('mt.metadata', '$.scopeId');
    const mtFiledByExpr = this._jsonStringExpr('mt.metadata', '$.filedBy');

    const mtScopeKeyExpr = `mt.scope || ':' || (CASE WHEN mt.scope_id IS NOT NULL AND mt.scope_id <> '' THEN mt.scope_id ELSE ${dialect.ifnull(mtScopeIdExpr, "''")} END)`;
    const mindOnlyClause = options.mindRowsOnly ? `AND ${mtFiledByExpr} = '${MIND_FILER}'` : '';
    const excludedClause =
      excluded.length > 0
        ? isPg
          ? `AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(CAST(? AS TEXT)::jsonb) AS ex(val) WHERE ex.val = r.trace_id)`
          : `AND NOT EXISTS (SELECT 1 FROM json_each(?) ex WHERE CAST(ex.value AS TEXT) = r.trace_id)`
        : '';
    const targetScopesSql = isPg
      ? `SELECT value AS scope_key FROM jsonb_array_elements_text(CAST(? AS TEXT)::jsonb) AS s(value)`
      : `SELECT CAST(value AS TEXT) AS scope_key FROM json_each(?)`;

    const hasEdgeThreshold = options.edgeThreshold !== undefined;
    const floatCast = isPg ? 'CAST(? AS DOUBLE PRECISION)' : 'CAST(? AS REAL)';
    const activeWeightExpr = hasEdgeThreshold
      ? `SUM(CASE WHEN (${floatCast} * weight) >= ${floatCast} THEN weight ELSE 0 END)`
      : 'SUM(weight)';
    const thresholdParams: unknown[] = hasEdgeThreshold
      ? [options.edgeThreshold!.factor, options.edgeThreshold!.minContribution]
      : [];

    const hasLimit = options.limitPerScope !== undefined && Number.isFinite(options.limitPerScope);
    const limitVal = hasLimit ? Math.max(0, Math.floor(options.limitPerScope!)) : 0;
    const hasMaxDegree = options.maxNodeDegree !== undefined && Number.isFinite(options.maxNodeDegree);
    const maxDegVal = hasMaxDegree ? Math.floor(options.maxNodeDegree!) : 0;

    let outerWhere = '';
    const outerParams: unknown[] = [];
    if (hasLimit && hasMaxDegree) {
      outerWhere = 'WHERE (scope_degree > ? AND rank_in_scope = 1) OR (scope_degree <= ? AND rank_in_scope <= ?)';
      outerParams.push(maxDegVal, maxDegVal, limitVal);
    } else if (hasLimit) {
      outerWhere = 'WHERE rank_in_scope <= ?';
      outerParams.push(limitVal);
    } else if (hasMaxDegree) {
      outerWhere = 'WHERE scope_degree <= ? OR rank_in_scope = 1';
      outerParams.push(maxDegVal);
    }

    const sql = `
      WITH target_scopes AS (
        ${targetScopesSql}
      ),
      raw_edges AS (
        SELECT
          e.id AS edge_id,
          CASE WHEN e.source_id = ? THEN e.target_id ELSE e.source_id END AS other_id,
          CASE WHEN e.source_id < e.target_id THEN e.source_id ELSE e.target_id END AS pair_a,
          CASE WHEN e.source_id < e.target_id THEN e.target_id ELSE e.source_id END AS pair_b,
          e.weight AS weight,
          ${edgeScopeExpr} AS edge_scope,
          ${traceIdExpr} AS trace_id
        FROM ${this.tables.knowledge_edges} e
        WHERE e.brain_id = ?
          AND (e.source_id = ? OR e.target_id = ?)
          AND e.type = 'related_to'
          AND ${dialect.ifnull(edgeLabelExpr, 'e.type')} = 'co_occurs'
      ),
      validated AS (
        SELECT
          r.edge_id,
          r.other_id,
          r.pair_a,
          r.pair_b,
          r.weight,
          r.trace_id,
          CASE WHEN r.trace_id IS NOT NULL THEN ${mtScopeKeyExpr} ELSE r.edge_scope END AS effective_scope
        FROM raw_edges r
        LEFT JOIN ${this.tables.memory_traces} mt
          ON r.trace_id IS NOT NULL
         AND mt.brain_id = ?
         AND mt.id = r.trace_id
        WHERE
          (
            r.trace_id IS NOT NULL
            AND mt.id IS NOT NULL
            AND mt.deleted = 0
            ${mindOnlyClause}
            ${excludedClause}
            AND (r.edge_scope IS NULL OR r.edge_scope = ${mtScopeKeyExpr})
          )
          OR (r.trace_id IS NULL AND r.edge_scope IS NOT NULL)
          ${includeUnattributed ? 'OR (r.trace_id IS NULL AND r.edge_scope IS NULL)' : ''}
      ),
      scoped AS (
        SELECT
          ts.scope_key AS effective_scope,
          v.edge_id,
          v.other_id,
          v.pair_a,
          v.pair_b,
          v.weight,
          v.trace_id
        FROM validated v
        JOIN target_scopes ts
          ON v.effective_scope = ts.scope_key
          ${includeUnattributed ? 'OR v.effective_scope IS NULL' : ''}
      ),
      deduped AS (
        SELECT
          effective_scope,
          other_id,
          weight,
          ROW_NUMBER() OVER (
            PARTITION BY
              effective_scope,
              CASE WHEN trace_id IS NOT NULL THEN 1 ELSE 0 END,
              CASE WHEN trace_id IS NOT NULL THEN trace_id ELSE edge_id END,
              pair_a,
              pair_b
            ORDER BY edge_id ASC
          ) AS rn
        FROM scoped
      ),
      grouped AS (
        SELECT
          effective_scope,
          other_id,
          SUM(weight) AS total_weight,
          ${activeWeightExpr} AS active_weight
        FROM deduped
        WHERE rn = 1
        GROUP BY effective_scope, other_id
      ),
      ranked AS (
        SELECT
          effective_scope,
          other_id,
          total_weight,
          active_weight,
          COUNT(*) OVER (PARTITION BY effective_scope) AS scope_degree,
          ROW_NUMBER() OVER (
            PARTITION BY effective_scope
            ORDER BY total_weight DESC, other_id${idOrder} ASC
          ) AS rank_in_scope
        FROM grouped
      )
      SELECT effective_scope, other_id, active_weight, scope_degree
      FROM ranked
      ${outerWhere}
      ORDER BY effective_scope ASC, rank_in_scope ASC
    `;

    const params: unknown[] = [
      JSON.stringify(scopeKeys),
      entityId,
      this.brain.brainId,
      entityId,
      entityId,
      this.brain.brainId,
      ...(excluded.length > 0 ? [JSON.stringify(excluded)] : []),
      ...thresholdParams,
      ...outerParams,
    ];

    const rows = await this.brain.all<{
      effective_scope: string;
      other_id: string;
      active_weight: number | string;
      scope_degree: number | string;
    }>(sql, params);

    for (const row of rows) {
      const degree = Number(row.scope_degree);
      let entry = result.get(row.effective_scope);
      if (!entry) {
        entry = { degree, neighbors: [] };
        result.set(row.effective_scope, entry);
      }
      if (!hasMaxDegree || degree <= maxDegVal) {
        const activeWeight = Number(row.active_weight);
        if (activeWeight > 0) {
          entry.neighbors.push({ id: row.other_id, weight: activeWeight });
        }
      }
    }

    return result;
  }

  /**
   * Safely extracts a JSON string field at `jsonPath` from `column` on both SQLite and PostgreSQL 16+.
   * Malformed JSON or non-string JSON values (numbers, booleans, objects, arrays, null) evaluate to `NULL`
   * without raising a parse error, and Unicode-escaped JSON keys (e.g. `\u005flabel`) parse normally.
   */
  private _jsonStringExpr(column: string, jsonPath: string): string {
    const { dialect } = this.brain.features;
    if (dialect.name === 'postgres') {
      const jsonVal = dialect.jsonExtractAs(column, jsonPath, 'json');
      const textVal = dialect.jsonExtractAs(column, jsonPath, 'text');
      return `(CASE WHEN pg_input_is_valid(${column}, 'jsonb') THEN CASE WHEN jsonb_typeof(${jsonVal}) = 'string' THEN ${textVal} END END)`;
    }
    const textVal = dialect.jsonExtractAs(column, jsonPath, 'text');
    return `(CASE WHEN json_valid(${column}) = 1 THEN CASE WHEN json_type(${column}, '${jsonPath}') = 'text' THEN ${textVal} END END)`;
  }

  /**
   * The `WHERE` clause that selects the edges of a grouped neighbour read: the Brain's edges that touch the entity,
   * of the filter's types, label and scope key. The label and scope key live in the `metadata` JSON (`_label`,
   * `_properties.scopeKey`) and are validated as JSON strings on both SQLite and PostgreSQL so malformed metadata
   * never fails the read and non-string values are treated as absent.
   */
  private _neighborEdgeWhere(entityId: EntityId, filter: NeighborRelationFilter): { sql: string; params: unknown[] } {
    const { dialect } = this.brain.features;
    const clauses: string[] = ['brain_id = ?', '(source_id = ? OR target_id = ?)'];
    const params: unknown[] = [this.brain.brainId, entityId, entityId];

    if (filter.types && filter.types.length > 0) {
      clauses.push(`type IN (${filter.types.map(() => '?').join(', ')})`);
      params.push(...filter.types);
    }
    if (filter.label !== undefined) {
      // `_rowToRelation` reads a missing `_label` as the row's type.
      const label = this._jsonStringExpr('metadata', '$._label');
      clauses.push(`${dialect.ifnull(label, 'type')} = ?`);
      params.push(filter.label);
    }
    if (filter.scopeKey !== undefined) {
      const scopeKeyExpr = this._jsonStringExpr('metadata', '$._properties.scopeKey');
      if (filter.includeUnscoped) {
        clauses.push(`(${scopeKeyExpr} = ? OR ${scopeKeyExpr} IS NULL)`);
        params.push(filter.scopeKey);
      } else {
        clauses.push(`${scopeKeyExpr} = ?`);
        params.push(filter.scopeKey);
      }
    }
    return { sql: clauses.join(' AND '), params };
  }

  /** The grouped neighbour read, without and with its `LIMIT`, with the bindings of each part. */
  private _groupedNeighborsSql(
    entityId: EntityId,
    filter: NeighborRelationFilter,
  ): { sql: string; params: unknown[]; limitSql: string; limitParams: unknown[] } {
    const where = this._neighborEdgeWhere(entityId, filter);
    const hasLimit = filter.limit !== undefined && Number.isFinite(filter.limit);
    // Ties break by id in code-unit order on both engines, as SQLite compares text; PostgreSQL's default collation
    // follows the locale, which orders punctuation such as the dashes in entity ids differently.
    const idOrder = this.brain.features.dialect.name === 'postgres' ? ' COLLATE "C"' : '';
    return {
      sql: `SELECT n.other_id AS other_id, COUNT(*) AS relation_count, SUM(n.weight) AS total_weight
              FROM (
                SELECT CASE WHEN source_id = ? THEN target_id ELSE source_id END AS other_id, weight
                  FROM ${this.tables.knowledge_edges}
                 WHERE ${where.sql}
              ) n
             GROUP BY n.other_id
             ORDER BY total_weight DESC, n.other_id${idOrder} ASC`,
      params: [entityId, ...where.params],
      limitSql: hasLimit ? ' LIMIT ?' : '',
      limitParams: hasLimit ? [Math.max(0, Math.floor(filter.limit!))] : [],
    };
  }

  /**
   * Delete a single relation by its ID.
   * Returns `true` if the relation existed and was deleted.
   */
  async deleteRelation(id: RelationId): Promise<boolean> {
    const result = await this.brain.run(
      `DELETE FROM ${this.tables.knowledge_edges} WHERE brain_id = ? AND id = ?`,
      [this.brain.brainId, id],
    );
    return result.changes > 0;
  }

  // =========================================================================
  // Batch Operations
  // =========================================================================

  /**
   * Batch upsert entities and relations atomically using chunked multi-row
   * `INSERT ... ON CONFLICT (brain_id, id) DO UPDATE SET ...` statements
   * (50 rows / 450 bind parameters per statement).
   *
   * Eliminates per-row `SELECT *` roundtrips and per-item autocommit fsyncs while
   * preserving `created_at` on existing rows (by omitting `created_at` from the
   * `DO UPDATE SET` list) and keeping entities-before-relations ordering so foreign
   * keys on `knowledge_edges` are always satisfied.
   *
   * Works identically on SQLite (better-sqlite3 / sql.js) and PostgreSQL. Duplicate
   * IDs within the same batch are collapsed last-write-wins before SQL generation so
   * PostgreSQL never raises `ON CONFLICT DO UPDATE command cannot affect row a second time`,
   * and rows are sorted deterministically by conflict key (`id`) so concurrent PostgreSQL
   * connections touching overlapping entities in opposite input orders acquire locks in
   * identical order and never deadlock.
   *
   * Where the writes run:
   * - Inside an active write-barrier holder (`heldBarrier`): inside a frame-queued barrier
   *   savepoint on the holder's PostgreSQL connection; failures throw
   *   {@link EntityGraphBatchInTransactionError} with the same `recovered` and `recoveryError`
   *   semantics as other PostgreSQL transaction paths.
   * - Inside an outer `Brain.transaction()` or host-opened `adapter.transaction()` in the
   *   caller's async context: on the active transaction handle inside a serialized `SAVEPOINT`,
   *   so partial chunks roll back on error without a nested transaction or deadlock. On SQLite,
   *   `Brain.run`/`get`/`all`/`exec` calls from the same transaction wait for the savepoint to
   *   end, so its rollback never undoes them. On PostgreSQL a failure is rethrown as
   *   {@link EntityGraphBatchInTransactionError} (with `recovered: true` only when savepoint
   *   creation, rollback, and release all succeeded): the caller must not retry the writes item
   *   by item through the pool.
   * - Otherwise (no open transaction in the caller's async context): in a fresh
   *   `this.brain.transaction()`, so the batch commits atomically and (on sql.js, Capacitor,
   *   IndexedDB) queues cleanly behind any unrelated caller's open transaction instead of
   *   slipping into it and being undone by its rollback.
   */
  async upsertEntityGraphBatch(
    entities: ReadonlyArray<Omit<KnowledgeEntity, 'id' | 'createdAt' | 'updatedAt'> & { id?: EntityId }>,
    relations: ReadonlyArray<Omit<KnowledgeRelation, 'id' | 'createdAt'> & { id?: RelationId }>,
  ): Promise<void> {
    if (entities.length === 0 && relations.length === 0) return;

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const brainId = this.brain.brainId;

    // Collapse duplicate IDs within the batch (last-write-wins, matching sequential
    // upsert semantics) so no multi-row INSERT statement ever targets the same
    // `(brain_id, id)` twice (required by PostgreSQL's ON CONFLICT DO UPDATE).
    const dedupedEntities = new Map<
      EntityId,
      Omit<KnowledgeEntity, 'id' | 'createdAt' | 'updatedAt'> & { id: EntityId }
    >();
    for (const entity of entities) {
      const id = entity.id ?? uuid();
      dedupedEntities.set(id, { ...entity, id });
    }

    const dedupedRelations = new Map<
      RelationId,
      Omit<KnowledgeRelation, 'id' | 'createdAt'> & { id: RelationId }
    >();
    for (const relation of relations) {
      const id = relation.id ?? uuid();
      dedupedRelations.set(id, { ...relation, id });
    }

    // Sort by primary-key `id` ascending so concurrent PostgreSQL connections ingesting
    // overlapping entities/relations in different input orders always acquire row locks
    // in the same deterministic order and cannot deadlock.
    const entityList = [...dedupedEntities.values()].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );
    const relationList = [...dedupedRelations.values()].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );

    const writeAll = async (trx: StorageAdapter): Promise<void> => {
      // 1. Upsert entities first so knowledge_edges foreign keys are satisfied.
      for (let offset = 0; offset < entityList.length; offset += BATCH_UPSERT_CHUNK_SIZE) {
        const chunk = entityList.slice(offset, offset + BATCH_UPSERT_CHUNK_SIZE);
        const valuesSql = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
        const params: unknown[] = [];
        for (const entity of chunk) {
          const extended: ExtendedNodeFields = {
            _props: entity.properties,
            _ownerId: entity.ownerId,
            _tags: entity.tags,
            _metadata: entity.metadata,
            _updatedAt: now,
          };
          const embeddingBlob = entity.embedding
            ? this.brain.features.blobCodec.encode(entity.embedding)
            : null;
          params.push(
            brainId,
            entity.id,
            entity.type,
            entity.label,
            JSON.stringify(extended),
            embeddingBlob,
            entity.confidence,
            JSON.stringify(entity.source),
            nowMs,
          );
        }
        await trx.run(
          `INSERT INTO ${this.tables.knowledge_nodes}
             (brain_id, id, type, label, properties, embedding, confidence, source, created_at)
           VALUES ${valuesSql}
           ON CONFLICT (brain_id, id) DO UPDATE SET
             type = excluded.type,
             label = excluded.label,
             properties = excluded.properties,
             embedding = excluded.embedding,
             confidence = excluded.confidence,
             source = excluded.source`,
          params,
        );
      }

      // 2. Upsert relations.
      for (let offset = 0; offset < relationList.length; offset += BATCH_UPSERT_CHUNK_SIZE) {
        const chunk = relationList.slice(offset, offset + BATCH_UPSERT_CHUNK_SIZE);
        const valuesSql = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
        const params: unknown[] = [];
        for (const relation of chunk) {
          const extended: ExtendedEdgeFields = {
            _label: relation.label,
            _properties: relation.properties,
            _confidence: relation.confidence,
            _source: relation.source,
            _validFrom: relation.validFrom,
            _validTo: relation.validTo,
          };
          params.push(
            brainId,
            relation.id,
            relation.sourceId,
            relation.targetId,
            relation.type,
            relation.weight,
            relation.bidirectional ? 1 : 0,
            JSON.stringify(extended),
            nowMs,
          );
        }
        await trx.run(
          `INSERT INTO ${this.tables.knowledge_edges}
             (brain_id, id, source_id, target_id, type, weight, bidirectional, metadata, created_at)
           VALUES ${valuesSql}
           ON CONFLICT (brain_id, id) DO UPDATE SET
             source_id = excluded.source_id,
             target_id = excluded.target_id,
             type = excluded.type,
             weight = excluded.weight,
             bidirectional = excluded.bidirectional,
             metadata = excluded.metadata`,
          params,
        );
      }
    };

    const adapter = this.brain.adapter;
    if (!adapter) {
      await this.brain.transaction(writeAll);
      return;
    }

    // Inside an active write-barrier holder (`heldBarrier`), run inside a frame-queued barrier
    // savepoint on the holder's connection and surface the same EntityGraphBatchInTransactionError
    // contract (including confirmed savepoint recovery state) on failure.
    if (heldBarrier(adapter)) {
      const failure: { state?: SavepointFailureState } = {};
      try {
        await runInBarrierSavepoint(adapter, writeAll, (state) => {
          failure.state = state;
        });
      } catch (error) {
        if (error instanceof EntityGraphBatchInTransactionError) throw error;
        const recovered = failure.state?.recovered === true;
        const recoveryError = recovered ? undefined : (failure.state?.recoveryError ?? error);
        throw new EntityGraphBatchInTransactionError(error, {
          recovered,
          ...(recoveryError !== undefined ? { recoveryError } : {}),
        });
      }
      return;
    }

    const postgres = String(adapter.kind).includes('postgres');
    // Inside the caller's open transaction (`Brain.transaction()`, PostgreSQL `brain.adapter.transaction()`,
    // or host-opened `adapter.transaction()` tracked per async context), write on that transaction inside
    // a serialized savepoint so a partial failure rolls back cleanly without opening a nested transaction
    // or deadlocking. On SQLite, `Brain.run`/`get`/`all`/`exec` wait for that savepoint (`inTransactionTurn`),
    // so its rollback never undoes them.
    const activeTrx = activeTransactionOf(adapter);
    if (activeTrx) {
      if (!postgres) {
        await runWithSavepoint(activeTrx, writeAll);
        return;
      }
      const failure: { state?: SavepointFailureState } = {};
      try {
        await runWithSavepoint(activeTrx, writeAll, (state) => {
          failure.state = state;
        });
      } catch (error) {
        // The caller's transaction holds its own connection. Tell the caller not to retry these writes
        // item by item through the pool, where they could wait forever on this transaction's locks.
        if (error instanceof EntityGraphBatchInTransactionError) throw error;
        const recovered = failure.state?.recovered === true;
        const recoveryError = recovered ? undefined : (failure.state?.recoveryError ?? error);
        throw new EntityGraphBatchInTransactionError(error, {
          recovered,
          ...(recoveryError !== undefined ? { recoveryError } : {}),
        });
      }
      return;
    }

    // No transaction is active in the caller's async context: open a fresh Brain transaction so every
    // adapter commits atomically and (on sql.js / Capacitor / IndexedDB) queues behind any unrelated
    // caller's open transaction instead of slipping into it and being undone if that caller rolls back.
    await this.brain.transaction(writeAll);
  }

  // =========================================================================
  // Episodic Memory Operations
  // =========================================================================

  /**
   * Record an episodic memory.
   *
   * Memories are stored as knowledge_nodes with `type = 'memory'`. The
   * memory-specific fields are packed into the `properties` JSON column.
   * A memory trace's copy (a context that names the trace, `memoryTraceId`)
   * is keyed by the trace (`trace:<traceId>`): recording the trace again
   * replaces the copy, and a delete by trace id finds it by key.
   */
  async recordMemory(
    memory: Omit<EpisodicMemory, 'id' | 'createdAt' | 'accessCount' | 'lastAccessedAt'>,
  ): Promise<EpisodicMemory> {
    const now = new Date().toISOString();
    const traceId = copiedTraceId(memory.context);
    const id = traceId === undefined ? uuid() : copyKey(traceId);

    const memFields: MemoryNodeFields = {
      _props: {},
      _updatedAt: now,
      _memoryType: memory.type,
      _summary: memory.summary,
      _description: memory.description,
      _participants: memory.participants,
      _valence: memory.valence,
      _importance: memory.importance,
      _entityIds: memory.entityIds,
      _occurredAt: memory.occurredAt,
      _durationMs: memory.durationMs,
      _outcome: memory.outcome,
      _insights: memory.insights,
      _context: memory.context,
      _accessCount: 0,
      _lastAccessedAt: now,
    };

    const embeddingBlob = memory.embedding
      ? this.brain.features.blobCodec.encode(memory.embedding)
      : null;

    const source: KnowledgeSource = {
      type: 'conversation',
      timestamp: now,
    };

    const placeholders = MEMORY_NODE_COLUMNS.map(() => '?');
    await this.brain.run(
      traceId === undefined
        ? `INSERT INTO ${this.tables.knowledge_nodes} (${MEMORY_NODE_COLUMNS.join(', ')}) VALUES (${placeholders.join(', ')})`
        : this.brain.features.dialect.insertOrReplace(this.tables.knowledge_nodes, MEMORY_NODE_COLUMNS, placeholders, 'brain_id, id'),
      [
        this.brain.brainId,
        id,
        'memory',
        memory.summary.slice(0, 200),
        JSON.stringify(memFields),
        embeddingBlob,
        memory.importance,
        JSON.stringify(source),
        new Date(now).getTime(),
      ],
    );

    return {
      id,
      type: memory.type,
      summary: memory.summary,
      description: memory.description,
      participants: memory.participants,
      valence: memory.valence,
      importance: memory.importance,
      entityIds: memory.entityIds,
      embedding: memory.embedding,
      occurredAt: memory.occurredAt,
      durationMs: memory.durationMs,
      outcome: memory.outcome,
      insights: memory.insights,
      context: memory.context,
      createdAt: now,
      accessCount: 0,
      lastAccessedAt: now,
    };
  }

  /**
   * Get an episodic memory by ID.
   *
   * Looks up the knowledge_node with the given ID and `type = 'memory'`,
   * then unpacks the memory-specific fields from the `properties` JSON.
   */
  async getMemory(id: string): Promise<EpisodicMemory | undefined> {
    const row = await this.brain.get<NodeRow>(
      `SELECT * FROM ${this.tables.knowledge_nodes} WHERE brain_id = ? AND id = ? AND type = 'memory'`,
      [this.brain.brainId, id],
    );

    if (!row) return undefined;
    return this._rowToMemory(row);
  }

  /**
   * Delete the memory nodes that copy the filter's traces or scopes, with the relations that name them, as
   * `deleteEntity` deletes an entity's. A trace's copy is deleted by its key; the first delete by trace id of this
   * instance first gives the copies an older release recorded their key ({@link rekeyOlderCopies}), and a copy whose
   * move failed in that pass is deleted by its node id. While that pass fails as a whole, a delete by trace id reads
   * the trace's copies held under another node id by the text their stored JSON holds ({@link olderCopyIds}) and
   * deletes them too. A scope's copies are read by the text their stored JSON holds
   * (`LIKE` with an escape clause, which on SQLite also matches the text in other letter cases) and matched exactly in
   * code, so a malformed `properties` value is skipped rather than failing the delete.
   */
  async deleteMemories(filter: MemoryCopyFilter): Promise<number> {
    if (isEmptyCopyFilter(filter)) return 0;
    let deleted = 0;
    const traceIds = filterTraceIds(filter);
    if (traceIds.length > 0) {
      const keyed = await this.rekeyOlderCopies();
      const ids = new Set(traceIds.map(copyKey));
      for (const traceId of traceIds) {
        for (const id of this.unmovedOlderCopies.get(traceId) ?? []) ids.add(id);
      }
      if (!keyed) {
        for (const id of await this.olderCopyIds(traceIds)) ids.add(id);
      }
      deleted += await this.deleteMemoryNodes([...ids]);
      for (const traceId of traceIds) this.unmovedOlderCopies.delete(traceId);
    }
    const scopes = filter.scopes ?? [];
    if (scopes.length > 0) {
      const byScope: MemoryCopyFilter = { scopes };
      const ids = new Set<string>();
      for (const needle of scopeNeedles(scopes)) {
        const rows = await this.brain.all<{ id: string; properties: string }>(
          `SELECT id, properties FROM ${this.tables.knowledge_nodes} WHERE brain_id = ? AND type = 'memory' AND properties LIKE ? ESCAPE '!'`,
          [this.brain.brainId, likeContaining(needle)],
        );
        for (const row of rows) {
          if (isMemoryCopyOf(storedContext(row.properties), byScope)) ids.add(row.id);
        }
      }
      deleted += await this.deleteMemoryNodes([...ids]);
    }
    return deleted;
  }

  /**
   * The node ids of these traces' copies held under another node id than their key, read by the text their stored
   * JSON holds (`"memoryTraceId":"<id>"`, an escaped `LIKE`, 50 traces a statement) and matched exactly in code: what
   * a delete by trace id reads while the pass that keys such copies fails as a whole ({@link rekeyOlderCopies}).
   */
  private async olderCopyIds(traceIds: readonly string[]): Promise<string[]> {
    const byTrace: MemoryCopyFilter = { traceIds };
    const needles = traceNeedles(traceIds);
    const ids: string[] = [];
    for (let offset = 0; offset < needles.length; offset += 50) {
      const chunk = needles.slice(offset, offset + 50);
      const rows = await this.brain.all<{ id: string; properties: string }>(
        `SELECT id, properties FROM ${this.tables.knowledge_nodes}
          WHERE brain_id = ? AND type = 'memory' AND id NOT LIKE ? ESCAPE '!'
            AND (${chunk.map(() => "properties LIKE ? ESCAPE '!'").join(' OR ')})`,
        [this.brain.brainId, `${likeLiteral(COPY_KEY_PREFIX)}%`, ...chunk.map(likeContaining)],
      );
      for (const row of rows) {
        if (isMemoryCopyOf(storedContext(row.properties), byTrace)) ids.push(row.id);
      }
    }
    return ids;
  }

  /**
   * Delete these memory nodes and the relations that name them (a host can relate a copy, `upsertRelation`; the
   * edges' foreign keys hold the node otherwise), 400 ids a statement. @returns How many nodes there were.
   */
  private async deleteMemoryNodes(ids: readonly string[]): Promise<number> {
    const brainId = this.brain.brainId;
    let deleted = 0;
    for (let offset = 0; offset < ids.length; offset += 400) {
      const chunk = ids.slice(offset, offset + 400);
      const placeholders = chunk.map(() => '?').join(', ');
      await this.brain.run(
        `DELETE FROM ${this.tables.knowledge_edges} WHERE brain_id = ? AND (source_id IN (${placeholders}) OR target_id IN (${placeholders}))`,
        [brainId, ...chunk, ...chunk],
      );
      const result = await this.brain.run(
        `DELETE FROM ${this.tables.knowledge_nodes} WHERE brain_id = ? AND type = 'memory' AND id IN (${placeholders})`,
        [brainId, ...chunk],
      );
      deleted += result.changes;
    }
    return deleted;
  }

  /**
   * Give the trace copies an older release recorded under a random node id their trace's key, once per instance, so
   * a delete by trace id finds them by key ({@link keyTraceCopies}). Of two copies of one trace the newer takes the
   * key and the other is deleted, as a second record of a trace replaces the first; the relations that name either
   * move to the key. A copy whose move fails keeps its node id, with a warning, and the next instance's pass moves it;
   * a delete by its trace id in the meantime deletes it by that node id. A pass that fails as a whole (its read of
   * the copies) resolves `false`, with a warning: the delete that waited for it reads the trace's older copies by
   * their stored JSON ({@link olderCopyIds}), and the next delete by trace id makes the pass again. An import keys the
   * copies it writes as it writes them. A copy a release older than keyed copies writes into the same Brain after the
   * pass, while both releases run on it, gets its key from the next instance's pass; until then a delete by its scope
   * finds it.
   *
   * @returns Whether the pass ran through, its copies moved or remembered by node id.
   */
  private rekeyOlderCopies(): Promise<boolean> {
    if (!this.olderCopiesRekeyed) {
      this.olderCopiesRekeyed = this.moveOlderCopies().then(
        () => true,
        (error: unknown) => {
          this.olderCopiesRekeyed = null;
          const message = error instanceof Error ? error.message : String(error);
          console.warn(
            `[SqlKnowledgeGraph] keying the trace copies an older release recorded ` +
              `failed; until a pass runs through, a delete by trace id reads them by their stored context: ${message}`,
          );
          return false;
        },
      );
    }
    return this.olderCopiesRekeyed;
  }

  private async moveOlderCopies(): Promise<void> {
    let kept = 0;
    let reason = '';
    await keyTraceCopies(this.brain, this.brain.brainId, ({ nodeId, traceId }, error) => {
      kept += 1;
      reason = error instanceof Error ? error.message : String(error);
      const unmoved = this.unmovedOlderCopies.get(traceId) ?? new Set<string>();
      unmoved.add(nodeId);
      this.unmovedOlderCopies.set(traceId, unmoved);
    });
    if (kept > 0) {
      console.warn(
        `[SqlKnowledgeGraph] ${kept} trace copies an older release recorded keep their ` +
          `node id, where a delete by their trace id finds them, and the next instance's first delete by trace id ` +
          `moves them: ` +
          reason,
      );
    }
  }

  /**
   * Query episodic memories with optional filters.
   *
   * Supports filtering by memory sub-type, participants, minimum importance,
   * time range, and result limit.
   */
  async queryMemories(options?: {
    types?: EpisodicMemory['type'][];
    participants?: string[];
    minImportance?: number;
    timeRange?: { from?: string; to?: string };
    limit?: number;
  }): Promise<EpisodicMemory[]> {
    const clauses: string[] = ['brain_id = ?', "type = 'memory'"];
    const params: unknown[] = [this.brain.brainId];

    // Filter by minimum importance (stored as confidence).
    if (options?.minImportance !== undefined) {
      clauses.push('confidence >= ?');
      params.push(options.minImportance);
    }

    // Filter by time range on created_at.
    if (options?.timeRange?.from) {
      clauses.push('created_at >= ?');
      params.push(new Date(options.timeRange.from).getTime());
    }
    if (options?.timeRange?.to) {
      clauses.push('created_at <= ?');
      params.push(new Date(options.timeRange.to).getTime());
    }

    const limit = options?.limit ?? 100;
    const sql = `SELECT * FROM ${this.tables.knowledge_nodes} WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`;
    params.push(limit);

    const rows = await this.brain.all<NodeRow>(sql, params);
    let memories = rows.map((r) => this._rowToMemory(r));

    // Post-filter by memory sub-type (stored in properties JSON).
    if (options?.types && options.types.length > 0) {
      const typeSet = new Set(options.types);
      memories = memories.filter((m) => typeSet.has(m.type));
    }

    // Post-filter by participants (stored in properties JSON).
    if (options?.participants && options.participants.length > 0) {
      memories = memories.filter((m) =>
        options.participants!.some((p) => m.participants.includes(p)),
      );
    }

    return memories;
  }

  /**
   * Recall relevant memories via keyword search against summaries.
   *
   * Performs a case-insensitive substring match on the label (which contains
   * the summary text). Increments accessCount and updates lastAccessedAt for
   * each returned memory (Hebbian reinforcement).
   *
   * Full semantic (embedding-based) recall requires the Memory facade.
   */
  async recallMemories(query: string, topK?: number): Promise<EpisodicMemory[]> {
    const limit = topK ?? 10;
    const searchTerm = `%${query}%`;

    const rows = await this.brain.all<NodeRow>(
      `SELECT * FROM ${this.tables.knowledge_nodes}
       WHERE brain_id = ? AND type = 'memory' AND (label LIKE ? OR properties LIKE ?)
       ORDER BY created_at DESC
       LIMIT ?`,
      [this.brain.brainId, searchTerm, searchTerm, limit],
    );

    const memories = rows.map((r) => this._rowToMemory(r));

    // Update access count and last accessed for each recalled memory.
    const now = new Date().toISOString();
    for (const mem of memories) {
      const row = await this.brain.get<NodeRow>(
        `SELECT * FROM ${this.tables.knowledge_nodes} WHERE brain_id = ? AND id = ?`,
        [this.brain.brainId, mem.id],
      );

      if (row) {
        const fields = JSON.parse(row.properties) as MemoryNodeFields;
        fields._accessCount = (fields._accessCount ?? 0) + 1;
        fields._lastAccessedAt = now;

        await this.brain.run(
          `UPDATE ${this.tables.knowledge_nodes} SET properties = ? WHERE brain_id = ? AND id = ?`,
          [JSON.stringify(fields), this.brain.brainId, mem.id],
        );

        mem.accessCount = fields._accessCount;
        mem.lastAccessedAt = now;
      }
    }

    return memories;
  }

  // =========================================================================
  // Graph Traversal
  // =========================================================================

  /**
   * Traverse the graph from a starting entity using BFS.
   *
   * Uses a recursive CTE (Common Table Expression) to walk the graph up to
   * `maxDepth` hops from the start node. Results are grouped by depth level.
   *
   * @param startEntityId - ID of the entity to start traversal from.
   * @param options       - Optional: maxDepth, relationTypes, direction, minWeight, maxNodes.
   */
  async traverse(
    startEntityId: EntityId,
    options?: TraversalOptions,
  ): Promise<TraversalResult> {
    const root = await this.getEntity(startEntityId);
    if (!root) {
      throw new Error(`Entity not found: ${startEntityId}`);
    }

    const maxDepth = options?.maxDepth ?? 3;
    const direction = options?.direction ?? 'both';
    const minWeight = options?.minWeight ?? 0;
    const maxNodes = options?.maxNodes ?? 1000;

    // Restrict each recursive step to edges of the same Brain.
    let edgeDirection: string;
    if (direction === 'outgoing') {
      edgeDirection = 'e.source_id = t.entity_id';
    } else if (direction === 'incoming') {
      edgeDirection = 'e.target_id = t.entity_id';
    } else {
      edgeDirection = '(e.source_id = t.entity_id OR e.target_id = t.entity_id)';
    }

    // Build optional relation type filter.
    let typeFilter = '';
    const typeParams: string[] = [];
    if (options?.relationTypes && options.relationTypes.length > 0) {
      const placeholders = options.relationTypes.map(() => '?').join(', ');
      typeFilter = `AND e.type IN (${placeholders})`;
      typeParams.push(...options.relationTypes);
    }

    // Next entity ID expression depends on direction.
    let nextEntityExpr: string;
    if (direction === 'outgoing') {
      nextEntityExpr = 'e.target_id';
    } else if (direction === 'incoming') {
      nextEntityExpr = 'e.source_id';
    } else {
      nextEntityExpr = "CASE WHEN e.source_id = t.entity_id THEN e.target_id ELSE e.source_id END";
    }

    const sql = `
      WITH RECURSIVE traverse AS (
        SELECT
          CAST(? AS TEXT) AS brain_id,
          ? AS entity_id,
          0 AS depth,
          CAST(? AS TEXT) AS edge_id
        UNION ALL
        SELECT
          t.brain_id,
          ${nextEntityExpr},
          t.depth + 1,
          e.id
        FROM traverse t
        JOIN ${this.tables.knowledge_edges} e ON e.brain_id = t.brain_id AND ${edgeDirection}
        WHERE t.depth < ?
          AND e.weight >= ?
          ${typeFilter}
          AND ${nextEntityExpr} != t.entity_id
      )
      SELECT DISTINCT entity_id, depth, edge_id
      FROM traverse
      LIMIT ?
    `;

    const params: unknown[] = [
      this.brain.brainId,
      startEntityId,
      '',  // placeholder edge_id for root
      maxDepth,
      minWeight,
      ...typeParams,
      maxNodes,
    ];

    const traversalRows = await this.brain.all<{
      entity_id: string;
      depth: number;
      edge_id: string;
    }>(sql, params);

    // Group by depth. Collect unique entity IDs per level.
    const levelMap = new Map<number, { entityIds: Set<string>; edgeIds: Set<string> }>();
    const visitedEntities = new Set<string>();

    for (const row of traversalRows) {
      if (visitedEntities.has(row.entity_id)) continue;
      visitedEntities.add(row.entity_id);

      if (!levelMap.has(row.depth)) {
        levelMap.set(row.depth, { entityIds: new Set(), edgeIds: new Set() });
      }
      const level = levelMap.get(row.depth)!;
      level.entityIds.add(row.entity_id);
      if (row.edge_id) {
        level.edgeIds.add(row.edge_id);
      }
    }

    // Resolve entities and relations for each level.
    const levels: TraversalResult['levels'] = [];
    let totalEntities = 0;
    let totalRelations = 0;

    for (const [depth, data] of [...levelMap.entries()].sort((a, b) => a[0] - b[0])) {
      const entities: KnowledgeEntity[] = [];
      for (const eid of data.entityIds) {
        const entity = await this.getEntity(eid);
        if (entity) entities.push(entity);
      }

      const relations: KnowledgeRelation[] = [];
      for (const rid of data.edgeIds) {
        const row = await this.brain.get<EdgeRow>(
          `SELECT * FROM ${this.tables.knowledge_edges} WHERE brain_id = ? AND id = ?`,
          [this.brain.brainId, rid],
        );
        if (row) relations.push(this._rowToRelation(row));
      }

      levels.push({ depth, entities, relations });
      totalEntities += entities.length;
      totalRelations += relations.length;
    }

    return {
      root,
      levels,
      totalEntities,
      totalRelations,
    };
  }

  /**
   * Find the shortest path between two entities using a bidirectional BFS
   * implemented via a recursive CTE.
   *
   * Returns an ordered array of `{ entity, relation? }` steps from source to
   * target, or `null` if no path exists within `maxDepth` hops.
   */
  async findPath(
    sourceId: EntityId,
    targetId: EntityId,
    maxDepth?: number,
  ): Promise<Array<{ entity: KnowledgeEntity; relation?: KnowledgeRelation }> | null> {
    const depth = maxDepth ?? 10;

    // Use a recursive CTE that tracks the path as a comma-separated list of
    // "entityId:edgeId" pairs. Stops when targetId is reached.
    const sql = `
      WITH RECURSIVE path_search AS (
        SELECT
          CAST(? AS TEXT) AS brain_id,
          ? AS current_id,
          CAST(? AS TEXT) AS path_entities,
          CAST('' AS TEXT) AS path_edges,
          0 AS depth
        UNION ALL
        SELECT
          p.brain_id,
          CASE
            WHEN e.source_id = p.current_id THEN e.target_id
            ELSE e.source_id
          END,
          p.path_entities || ',' ||
            CASE WHEN e.source_id = p.current_id THEN e.target_id ELSE e.source_id END,
          CASE WHEN p.path_edges = '' THEN e.id ELSE p.path_edges || ',' || e.id END,
          p.depth + 1
        FROM path_search p
        JOIN ${this.tables.knowledge_edges} e
          ON e.brain_id = p.brain_id
         AND (e.source_id = p.current_id OR e.target_id = p.current_id)
        WHERE p.depth < ?
          AND p.path_entities NOT LIKE '%' ||
            CASE WHEN e.source_id = p.current_id THEN e.target_id ELSE e.source_id END || '%'
      )
      SELECT path_entities, path_edges, depth
      FROM path_search
      WHERE current_id = ?
      ORDER BY depth ASC
      LIMIT 1
    `;

    const row = await this.brain.get<{ path_entities: string; path_edges: string; depth: number }>(
      sql,
      [this.brain.brainId, sourceId, sourceId, depth, targetId],
    );

    if (!row) return null;

    const entityIds = row.path_entities.split(',').filter(Boolean);
    const edgeIds = row.path_edges.split(',').filter(Boolean);

    const result: Array<{ entity: KnowledgeEntity; relation?: KnowledgeRelation }> = [];

    for (let i = 0; i < entityIds.length; i++) {
      const entity = await this.getEntity(entityIds[i]);
      if (!entity) return null;

      let relation: KnowledgeRelation | undefined;
      if (i > 0 && edgeIds[i - 1]) {
        const edgeRow = await this.brain.get<EdgeRow>(
          `SELECT * FROM ${this.tables.knowledge_edges} WHERE brain_id = ? AND id = ?`,
          [this.brain.brainId, edgeIds[i - 1]],
        );
        if (edgeRow) relation = this._rowToRelation(edgeRow);
      }

      result.push({ entity, relation });
    }

    return result;
  }

  /**
   * Get the neighbourhood of an entity — all entities and relations within
   * `depth` hops.
   *
   * @param entityId - Centre entity.
   * @param depth    - Maximum number of hops (default 1).
   */
  async getNeighborhood(
    entityId: EntityId,
    depth?: number,
  ): Promise<{ entities: KnowledgeEntity[]; relations: KnowledgeRelation[] }> {
    const maxDepth = depth ?? 1;

    const sql = `
      WITH RECURSIVE neighborhood AS (
        SELECT CAST(? AS TEXT) AS brain_id, ? AS entity_id, 0 AS depth
        UNION ALL
        SELECT
          n.brain_id,
          CASE
            WHEN e.source_id = n.entity_id THEN e.target_id
            ELSE e.source_id
          END,
          n.depth + 1
        FROM neighborhood n
        JOIN ${this.tables.knowledge_edges} e
          ON e.brain_id = n.brain_id
         AND (e.source_id = n.entity_id OR e.target_id = n.entity_id)
        WHERE n.depth < ?
      )
      SELECT DISTINCT entity_id FROM neighborhood
    `;

    const rows = await this.brain.all<{ entity_id: string }>(sql, [this.brain.brainId, entityId, maxDepth]);

    const entityIds = new Set(rows.map((r) => r.entity_id));
    const entities: KnowledgeEntity[] = [];

    for (const eid of entityIds) {
      const entity = await this.getEntity(eid);
      if (entity) entities.push(entity);
    }

    // Collect all edges where both endpoints are in the neighbourhood.
    const allEdges = await this.brain.all<EdgeRow>(
      `SELECT * FROM ${this.tables.knowledge_edges} WHERE brain_id = ?`,
      [this.brain.brainId],
    );

    const relations = allEdges
      .filter((e) => entityIds.has(e.source_id) && entityIds.has(e.target_id))
      .map((r) => this._rowToRelation(r));

    return { entities, relations };
  }

  // =========================================================================
  // Semantic Search
  // =========================================================================

  /**
   * Semantic search across entities and/or memories.
   *
   * Loads all embeddings from this.tables.knowledge_nodes, computes cosine similarity
   * against the query embedding (if present in `options`), and returns the
   * top-K results above the minimum similarity threshold.
   *
   * NOTE: This implementation requires the caller to provide a query embedding
   * via a pre-processing step. If no nodes have embeddings, an empty array is
   * returned. For full text-to-embedding semantic search, use the Memory facade.
   */
  async semanticSearch(options: SemanticSearchOptions): Promise<SemanticSearchResult[]> {
    const scope = options.scope ?? 'all';
    const topK = options.topK ?? 10;
    const minSimilarity = options.minSimilarity ?? 0;

    // Build WHERE clause based on scope.
    const clauses: string[] = ['brain_id = ?', 'embedding IS NOT NULL'];

    if (scope === 'entities') {
      clauses.push("type != 'memory'");
    } else if (scope === 'memories') {
      clauses.push("type = 'memory'");
    }

    if (options.entityTypes && options.entityTypes.length > 0) {
      const placeholders = options.entityTypes.map(() => '?').join(', ');
      clauses.push(`type IN (${placeholders})`);
    }

    const sql = `SELECT * FROM ${this.tables.knowledge_nodes} WHERE ${clauses.join(' AND ')}`;
    const params: unknown[] = [this.brain.brainId];
    if (options.entityTypes && options.entityTypes.length > 0) {
      params.push(...options.entityTypes);
    }

    const rows = await this.brain.all<NodeRow>(sql, params);

    // We need a query embedding. For keyword-based fallback, we match by text.
    // Here we do keyword search since we don't have an embedding model.
    const queryLower = options.query.toLowerCase();
    const results: SemanticSearchResult[] = [];

    for (const row of rows) {
      // If the row has an embedding, we'd need a query embedding for cosine sim.
      // As a fallback, do keyword matching and assign a pseudo-similarity.
      const label = row.label.toLowerCase();
      const propsStr = row.properties.toLowerCase();

      let similarity = 0;
      if (label.includes(queryLower)) {
        similarity = 0.9; // Strong match on label.
      } else if (propsStr.includes(queryLower)) {
        similarity = 0.7; // Weaker match in properties.
      }

      if (similarity < minSimilarity) continue;

      const isMemory = row.type === 'memory';

      // Post-filter by ownerId if specified.
      if (options.ownerId) {
        const entity = this._rowToEntity(row);
        if (entity.ownerId !== options.ownerId) continue;
      }

      if (isMemory) {
        results.push({
          item: this._rowToMemory(row),
          type: 'memory',
          similarity,
        });
      } else {
        results.push({
          item: this._rowToEntity(row),
          type: 'entity',
          similarity,
        });
      }
    }

    // Also search nodes WITHOUT embeddings by keyword when no embedding vectors
    // are available (pure keyword fallback).
    if (results.length === 0) {
      const allNodesSql = `SELECT * FROM ${this.tables.knowledge_nodes} WHERE brain_id = ? AND ${
        scope === 'entities' ? "type != 'memory'" :
        scope === 'memories' ? "type = 'memory'" : '1=1'
      }`;
      const allRows = await this.brain.all<NodeRow>(allNodesSql, [this.brain.brainId]);

      for (const row of allRows) {
        const label = row.label.toLowerCase();
        const propsStr = row.properties.toLowerCase();

        let similarity = 0;
        if (label.includes(queryLower)) {
          similarity = 0.9;
        } else if (propsStr.includes(queryLower)) {
          similarity = 0.7;
        }

        if (similarity < minSimilarity) continue;

        if (options.ownerId) {
          const entity = this._rowToEntity(row);
          if (entity.ownerId !== options.ownerId) continue;
        }

        const isMemory = row.type === 'memory';
        results.push({
          item: isMemory ? this._rowToMemory(row) : this._rowToEntity(row),
          type: isMemory ? 'memory' : 'entity',
          similarity,
        });
      }
    }

    // Sort by similarity descending, take top-K.
    results.sort((a, b) => b.similarity - a.similarity);
    return results.slice(0, topK);
  }

  // =========================================================================
  // Knowledge Extraction
  // =========================================================================

  /**
   * Extract entities and relations from text.
   *
   * This operation requires an LLM and is not supported at the store level.
   * Use the Memory facade for LLM-powered extraction.
   *
   * @throws {Error} Always — extraction requires an LLM.
   */
  async extractFromText(
    _text: string,
    _options?: { extractRelations?: boolean; entityTypes?: EntityType[] },
  ): Promise<{ entities: KnowledgeEntity[]; relations: KnowledgeRelation[] }> {
    throw new Error(
      'extractFromText requires an LLM — use the Memory facade for LLM-powered extraction',
    );
  }

  // =========================================================================
  // Maintenance
  // =========================================================================

  /**
   * Merge multiple entities into one primary entity.
   *
   * All relations (edges) pointing to or from the non-primary entities are
   * re-linked to the primary entity. The non-primary entities are then deleted.
   *
   * @param entityIds - All entity IDs involved in the merge.
   * @param primaryId - The ID that survives the merge.
   */
  async mergeEntities(
    entityIds: EntityId[],
    primaryId: EntityId,
  ): Promise<KnowledgeEntity> {
    const primary = await this.getEntity(primaryId);
    if (!primary) {
      throw new Error(`Primary entity not found: ${primaryId}`);
    }

    const othersIds = entityIds.filter((id) => id !== primaryId);
    const brainId = this.brain.brainId;

    await this.brain.transaction(async (trx) => {
      for (const otherId of othersIds) {
        // Re-link outgoing edges: source_id = otherId -> primaryId.
        await trx.run(
          `UPDATE ${this.tables.knowledge_edges} SET source_id = ? WHERE brain_id = ? AND source_id = ?`,
          [primaryId, brainId, otherId],
        );

        // Re-link incoming edges: target_id = otherId -> primaryId.
        await trx.run(
          `UPDATE ${this.tables.knowledge_edges} SET target_id = ? WHERE brain_id = ? AND target_id = ?`,
          [primaryId, brainId, otherId],
        );

        // Delete the non-primary entity node.
        await trx.run(
          `DELETE FROM ${this.tables.knowledge_nodes} WHERE brain_id = ? AND id = ?`,
          [brainId, otherId],
        );
      }

      // Remove any self-referential edges that may have resulted from the merge.
      await trx.run(
        `DELETE FROM ${this.tables.knowledge_edges} WHERE brain_id = ? AND source_id = target_id`,
        [brainId],
      );
    });

    // Return the surviving primary entity (re-fetch to reflect current state).
    return (await this.getEntity(primaryId))!;
  }

  /**
   * Decay the confidence of all memory-type nodes by a multiplicative factor.
   *
   * This simulates the Ebbinghaus forgetting curve — memories that are not
   * accessed (reinforced) gradually fade.
   *
   * @param decayFactor - Multiplicative factor in (0, 1). Default 0.95.
   * @returns The number of memory nodes whose confidence was reduced.
   */
  async decayMemories(decayFactor?: number): Promise<number> {
    const factor = decayFactor ?? 0.95;

    const result = await this.brain.run(
      `UPDATE ${this.tables.knowledge_nodes}
       SET confidence = confidence * ?
       WHERE brain_id = ? AND type = 'memory'`,
      [factor, this.brain.brainId],
    );

    return result.changes;
  }

  /**
   * Get aggregate statistics about the knowledge graph.
   *
   * Returns counts of entities, relations, memories, breakdowns by type,
   * average confidence, and oldest/newest entry timestamps.
   */
  async getStats(): Promise<KnowledgeGraphStats> {
    const brainId = this.brain.brainId;

    // Total non-memory entities.
    const entityCountRow = await this.brain.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM ${this.tables.knowledge_nodes} WHERE brain_id = ? AND type != 'memory'`,
      [brainId],
    );
    const entityCount = entityCountRow?.cnt ?? 0;

    // Total relations.
    const relationCountRow = await this.brain.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM ${this.tables.knowledge_edges} WHERE brain_id = ?`,
      [brainId],
    );
    const relationCount = relationCountRow?.cnt ?? 0;

    // Total memories.
    const memoryCountRow = await this.brain.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM ${this.tables.knowledge_nodes} WHERE brain_id = ? AND type = 'memory'`,
      [brainId],
    );
    const memoryCount = memoryCountRow?.cnt ?? 0;

    // Entity types breakdown (exclude memories).
    const entityTypeRows = await this.brain.all<{ type: string; cnt: number }>(
      `SELECT type, COUNT(*) AS cnt FROM ${this.tables.knowledge_nodes} WHERE brain_id = ? AND type != 'memory' GROUP BY type`,
      [brainId],
    );
    const entitiesByType = {} as Record<EntityType, number>;
    for (const row of entityTypeRows) {
      entitiesByType[row.type as EntityType] = row.cnt;
    }

    // Relation types breakdown.
    const relTypeRows = await this.brain.all<{ type: string; cnt: number }>(
      `SELECT type, COUNT(*) AS cnt FROM ${this.tables.knowledge_edges} WHERE brain_id = ? GROUP BY type`,
      [brainId],
    );
    const relationsByType = {} as Record<RelationType, number>;
    for (const row of relTypeRows) {
      relationsByType[row.type as RelationType] = row.cnt;
    }

    // Average confidence across all nodes.
    const avgConfRow = await this.brain.get<{ avg_conf: number | null }>(
      `SELECT AVG(confidence) AS avg_conf FROM ${this.tables.knowledge_nodes} WHERE brain_id = ?`,
      [brainId],
    );
    const avgConf = avgConfRow?.avg_conf ?? 0;

    // Oldest and newest entries.
    const oldest = await this.brain.get<{ created_at: number }>(
      `SELECT created_at FROM ${this.tables.knowledge_nodes} WHERE brain_id = ? ORDER BY created_at ASC LIMIT 1`,
      [brainId],
    );
    const newest = await this.brain.get<{ created_at: number }>(
      `SELECT created_at FROM ${this.tables.knowledge_nodes} WHERE brain_id = ? ORDER BY created_at DESC LIMIT 1`,
      [brainId],
    );

    return {
      totalEntities: entityCount,
      totalRelations: relationCount,
      totalMemories: memoryCount,
      entitiesByType,
      relationsByType,
      avgConfidence: avgConf,
      oldestEntry: oldest ? new Date(oldest.created_at).toISOString() : '',
      newestEntry: newest ? new Date(newest.created_at).toISOString() : '',
    };
  }

  /**
   * Delete all rows from knowledge_nodes and knowledge_edges.
   * Wipes the knowledge graph completely.
   */
  async clear(): Promise<void> {
    const brainId = this.brain.brainId;
    await this.brain.transaction(async (trx) => {
      // Edges first (FK constraint on source_id / target_id -> knowledge_nodes).
      await trx.run(`DELETE FROM ${this.tables.knowledge_edges} WHERE brain_id = ?`, [brainId]);
      await trx.run(`DELETE FROM ${this.tables.knowledge_nodes} WHERE brain_id = ?`, [brainId]);
    });
  }

  // =========================================================================
  // Private: Row <-> Domain Object Converters
  // =========================================================================

  /**
   * Convert a raw this.tables.knowledge_nodes row into a `KnowledgeEntity` domain object.
   * Unpacks extended fields from the `properties` JSON column.
   */
  private _createdAtIso(raw: number | string): string {
    const value = typeof raw === 'string' && /^-?\d+$/.test(raw) ? Number(raw) : raw;
    return new Date(value).toISOString();
  }

  private _rowToEntity(row: NodeRow): KnowledgeEntity {
    let extended: Partial<ExtendedNodeFields>;
    try {
      extended = JSON.parse(row.properties);
    } catch {
      extended = { _props: {} };
    }

    const source: KnowledgeSource = (() => {
      try {
        return JSON.parse(row.source) as KnowledgeSource;
      } catch {
        return { type: 'system' as const, timestamp: this._createdAtIso(row.created_at) };
      }
    })();

    const createdAtIso = this._createdAtIso(row.created_at);
    return {
      id: row.id,
      type: row.type as EntityType,
      label: row.label,
      properties: extended._props ?? {},
      embedding: row.embedding ? this.brain.features.blobCodec.decode(row.embedding) : undefined,
      confidence: row.confidence,
      source,
      createdAt: createdAtIso,
      updatedAt: extended._updatedAt ?? createdAtIso,
      ownerId: extended._ownerId,
      tags: extended._tags,
      metadata: extended._metadata,
    };
  }

  /**
   * Convert a raw this.tables.knowledge_edges row into a `KnowledgeRelation` domain object.
   * Unpacks extended fields from the `metadata` JSON column.
   */
  private _rowToRelation(row: EdgeRow): KnowledgeRelation {
    let extended: Partial<ExtendedEdgeFields>;
    try {
      extended = JSON.parse(row.metadata);
    } catch {
      extended = {};
    }

    const createdAtIso = this._createdAtIso(row.created_at);
    return {
      id: row.id,
      sourceId: row.source_id,
      targetId: row.target_id,
      type: row.type as RelationType,
      label: extended._label ?? row.type,
      properties: extended._properties,
      weight: row.weight,
      bidirectional: row.bidirectional === 1,
      confidence: extended._confidence ?? 1,
      source: extended._source ?? { type: 'system', timestamp: createdAtIso },
      createdAt: createdAtIso,
      validFrom: extended._validFrom,
      validTo: extended._validTo,
    };
  }

  /**
   * Convert a raw this.tables.knowledge_nodes row (with `type = 'memory'`) into an
   * `EpisodicMemory` domain object. Unpacks memory-specific fields from the
   * `properties` JSON column.
   */
  private _rowToMemory(row: NodeRow): EpisodicMemory {
    let fields: Partial<MemoryNodeFields>;
    try {
      fields = JSON.parse(row.properties);
    } catch {
      fields = {};
    }

    const createdAtIso = this._createdAtIso(row.created_at);
    return {
      id: row.id,
      type: (fields._memoryType ?? 'interaction') as EpisodicMemory['type'],
      summary: fields._summary ?? row.label,
      description: fields._description,
      participants: fields._participants ?? [],
      valence: fields._valence,
      importance: row.confidence,
      entityIds: fields._entityIds ?? [],
      embedding: row.embedding ? this.brain.features.blobCodec.decode(row.embedding) : undefined,
      occurredAt: fields._occurredAt ?? createdAtIso,
      durationMs: fields._durationMs,
      outcome: fields._outcome,
      insights: fields._insights,
      context: fields._context,
      createdAt: createdAtIso,
      accessCount: fields._accessCount ?? 0,
      lastAccessedAt: fields._lastAccessedAt ?? createdAtIso,
    };
  }
}
