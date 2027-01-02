/**
 * @fileoverview Production memory graph backend wrapping IKnowledgeGraph.
 *
 * Maps memory graph operations to the existing IKnowledgeGraph interface:
 * - Nodes = KnowledgeEntity of type 'memory'
 * - Edges = KnowledgeRelation with memory-specific labels
 * - Reads each memory's relations for spreading activation
 * - Leverages existing Neo4j backend at scale
 *
 * @module agentos/memory/graph/KnowledgeGraphMemoryGraph
 */

import { sha256 } from '../../core/util/crossPlatformCrypto.js';
import type { IKnowledgeGraph, KnowledgeRelation } from './knowledge/IKnowledgeGraph.js';
import type {
  IMemoryGraph,
  MemoryGraphNodeMeta,
  MemoryEdge,
  MemoryEdgeType,
  SpreadingActivationConfig,
  ActivatedNode,
  MemoryCluster,
} from './IMemoryGraph.js';
import { spreadActivation } from './SpreadingActivation.js';

// ---------------------------------------------------------------------------
// Edge type mapping
// ---------------------------------------------------------------------------

const EDGE_TYPE_TO_LABEL: Record<MemoryEdgeType, string> = {
  SHARED_ENTITY: 'related_to',
  TEMPORAL_SEQUENCE: 'precedes',
  SAME_TOPIC: 'similar_to',
  CONTRADICTS: 'opposite_of',
  SUPERSEDES: 'related_to',
  CAUSED_BY: 'causes',
  CO_ACTIVATED: 'related_to',
  SCHEMA_INSTANCE: 'is_a',
};

const LABEL_TO_EDGE_TYPE: Record<string, MemoryEdgeType> = {
  related_to: 'SHARED_ENTITY',
  precedes: 'TEMPORAL_SEQUENCE',
  similar_to: 'SAME_TOPIC',
  opposite_of: 'CONTRADICTS',
  causes: 'CAUSED_BY',
  is_a: 'SCHEMA_INSTANCE',
};

function labelToEdgeType(label: string, properties?: Record<string, unknown>): MemoryEdgeType {
  // Prefer explicit memoryEdgeType stored in properties
  if (properties?.memoryEdgeType) return properties.memoryEdgeType as MemoryEdgeType;
  if (label in EDGE_TYPE_TO_LABEL) return label as MemoryEdgeType;
  return LABEL_TO_EDGE_TYPE[label] ?? 'SHARED_ENTITY';
}

function isSymmetric(type: MemoryEdgeType): boolean {
  return type === 'SHARED_ENTITY' || type === 'SAME_TOPIC' || type === 'CO_ACTIVATED';
}

function orderedEdge(edge: MemoryEdge): MemoryEdge {
  return isSymmetric(edge.type) && edge.sourceId > edge.targetId
    ? { ...edge, sourceId: edge.targetId, targetId: edge.sourceId }
    : edge;
}

async function relationId({ type, sourceId, targetId }: MemoryEdge): Promise<string> {
  return (await sha256(JSON.stringify(['mem_link', type, sourceId, targetId]))).slice(0, 32);
}

function connects(edge: Pick<MemoryEdge, 'sourceId' | 'targetId'>, a: string, b: string): boolean {
  return (edge.sourceId === a && edge.targetId === b) || (edge.sourceId === b && edge.targetId === a);
}

function isMemoryRelation(rel: KnowledgeRelation): boolean {
  return Boolean(rel.properties?.memoryEdgeType) && rel.source.method === 'cognitive-memory';
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

export class KnowledgeGraphMemoryGraph implements IMemoryGraph {
  /** In-memory cache of node IDs for hasNode() (sync requirement). */
  private nodeCache = new Set<string>();
  /** In-memory edge cache for sync getEdges(). */
  private edgeCache = new Map<string, MemoryEdge[]>();

  constructor(private readonly kg: IKnowledgeGraph) {}

  async initialize(): Promise<void> {
    await this.kg.initialize();

    // Warm caches from existing memory entities
    const existing = await this.kg.queryEntities({
      entityTypes: ['memory'],
      limit: 10_000,
    });
    for (const entity of existing) {
      this.nodeCache.add(entity.id);
    }

    const seenRelationIds = new Set<string>();
    const hydrateRelations = (relations: readonly KnowledgeRelation[]): void => {
      for (const rel of relations) {
        if (rel.id) {
          if (seenRelationIds.has(rel.id)) continue;
          seenRelationIds.add(rel.id);
        }
        if (
          !isMemoryRelation(rel) ||
          !this.nodeCache.has(rel.sourceId) ||
          !this.nodeCache.has(rel.targetId) ||
          rel.sourceId === rel.targetId
        ) {
          continue;
        }
        const type = labelToEdgeType(rel.label || rel.type, rel.properties);
        const parsedTs = rel.source?.timestamp ? Date.parse(rel.source.timestamp) : NaN;
        const edge = orderedEdge({
          sourceId: rel.sourceId,
          targetId: rel.targetId,
          type,
          weight: rel.weight,
          createdAt: Number.isFinite(parsedTs) ? parsedTs : 0,
        });
        const existingEdges = this.edgeCache.get(edge.sourceId) ?? [];
        const prev = existingEdges.find(
          (e) =>
            e.type === edge.type &&
            e.sourceId === edge.sourceId &&
            e.targetId === edge.targetId,
        );
        if (!prev || edge.weight >= prev.weight) {
          this.cacheEdge(edge);
        }
      }
    };

    let bulkHydrated = false;
    if (existing.length > 0 && typeof this.kg.getRelationsForEntities === 'function') {
      try {
        const bulkRelations = await this.kg.getRelationsForEntities(
          existing.map((e) => e.id),
          { direction: 'both' },
        );
        hydrateRelations(bulkRelations);
        bulkHydrated = true;
      } catch {
        // Fall back to per-entity getRelations below when bulk relation scanning fails
      }
    }
    if (!bulkHydrated && typeof this.kg.getRelations === 'function') {
      for (const entity of existing) {
        try {
          const relations = await this.kg.getRelations(entity.id, { direction: 'both' });
          hydrateRelations(relations);
        } catch {
          // Best-effort edge hydration on backends without relation scanning
        }
      }
    }
  }

  // --- Node operations ---

  async addNode(memoryId: string, metadata: MemoryGraphNodeMeta): Promise<void> {
    await this.kg.upsertEntity({
      id: memoryId,
      type: 'memory',
      label: `memory:${memoryId}`,
      properties: {
        memoryType: metadata.type,
        scope: metadata.scope,
        scopeId: metadata.scopeId,
        strength: metadata.strength,
      },
      confidence: metadata.strength,
      source: {
        type: 'system',
        timestamp: new Date(metadata.createdAt).toISOString(),
        method: 'cognitive-memory',
      },
    });
    this.nodeCache.add(memoryId);
  }

  async removeNode(memoryId: string): Promise<void> {
    await this.kg.deleteEntity(memoryId);
    const incident = this.edgeCache.get(memoryId);
    if (incident) {
      for (const edge of incident) {
        const neighborId = edge.sourceId === memoryId ? edge.targetId : edge.sourceId;
        const neighborEdges = this.edgeCache.get(neighborId);
        if (neighborEdges) {
          this.edgeCache.set(
            neighborId,
            neighborEdges.filter(
              (e) => e.sourceId !== memoryId && e.targetId !== memoryId,
            ),
          );
        }
      }
    }
    this.nodeCache.delete(memoryId);
    this.edgeCache.delete(memoryId);
  }

  hasNode(memoryId: string): boolean {
    return this.nodeCache.has(memoryId);
  }

  // --- Edge operations ---

  async addEdge(edge: MemoryEdge): Promise<void> {
    if (!this.nodeCache.has(edge.sourceId) || !this.nodeCache.has(edge.targetId)) return;
    if (edge.sourceId === edge.targetId) return;

    edge = orderedEdge(edge);
    const id = await relationId(edge);
    const relations = await this.kg.getRelations(edge.sourceId, { direction: 'outgoing' });
    const stored = relations.find(rel => rel.id === id);
    if (stored && stored.weight >= edge.weight) {
      this.cacheEdge({ ...edge, weight: stored.weight, createdAt: Date.parse(stored.source.timestamp) });
      return;
    }
    await this.writeEdge(edge, id);
  }

  private async writeEdge(edge: MemoryEdge, id: string): Promise<void> {
    const relationType = EDGE_TYPE_TO_LABEL[edge.type] as KnowledgeRelation['type'];
    await this.kg.upsertRelation({
      id,
      sourceId: edge.sourceId,
      targetId: edge.targetId,
      type: relationType,
      label: edge.type,
      weight: edge.weight,
      bidirectional: true,
      confidence: edge.weight,
      properties: {
        memoryEdgeType: edge.type,
      },
      source: {
        type: 'system',
        timestamp: new Date(edge.createdAt).toISOString(),
        method: 'cognitive-memory',
      },
    });

    // Update edge cache
    this.cacheEdge(edge);
  }

  getEdges(memoryId: string, type?: MemoryEdgeType): MemoryEdge[] {
    const cached = this.edgeCache.get(memoryId) ?? [];
    if (!type) return cached;
    return cached.filter((e) => e.type === type);
  }

  async removeEdge(sourceId: string, targetId: string): Promise<void> {
    const relations = await this.kg.getRelations(sourceId, { direction: 'both' });
    for (const rel of relations) {
      if (connects(rel, sourceId, targetId) && isMemoryRelation(rel)) {
        await this.kg.deleteRelation(rel.id);
      }
    }

    for (const id of [sourceId, targetId]) {
      const edges = this.edgeCache.get(id);
      if (edges) this.edgeCache.set(id, edges.filter(e => !connects(e, sourceId, targetId)));
    }
  }

  // --- Spreading activation ---

  async spreadingActivation(
    seedIds: string[],
    config?: SpreadingActivationConfig,
  ): Promise<ActivatedNode[]> {
    return spreadActivation({
      seedIds,
      getNeighbors: async (nodeId) => {
        if (!this.nodeCache.has(nodeId)) return [];

        try {
          const relations = await this.kg.getRelations(nodeId, { direction: 'both' });
          const strongest = new Map<string, { id: string; weight: number }>();
          for (const rel of relations) {
            if (rel.sourceId !== nodeId && rel.targetId !== nodeId) continue;
            const type = labelToEdgeType(rel.label || rel.type, rel.properties);
            if (type === 'SUPERSEDES' || type === 'CONTRADICTS' || rel.type === 'opposite_of') continue;
            const id = rel.sourceId === nodeId ? rel.targetId : rel.sourceId;
            if (!this.nodeCache.has(id)) continue;
            // The library's copies of one link count once. A link back is a link of its own unless its type has no direction.
            const direction = isSymmetric(type) ? '' : rel.sourceId === nodeId ? 'out' : 'in';
            const key = isMemoryRelation(rel) ? `memory:${type}:${direction}:${id}` : `host:${rel.id}`;
            const previous = strongest.get(key);
            if (!previous || previous.weight < rel.weight) strongest.set(key, { id, weight: rel.weight });
          }
          return [...strongest.values()];
        } catch {
          return [];
        }
      },
      config,
    });
  }

  // --- Co-activation (Hebbian learning) ---

  async recordCoActivation(memoryIds: string[], learningRate: number = 0.1): Promise<void> {
    const validIds = [...new Set(memoryIds.filter((id) => this.nodeCache.has(id)))];
    const now = Date.now();

    for (let i = 0; i < validIds.length - 1; i++) {
      const idA = validIds[i]!;
      let relations: KnowledgeRelation[];
      try {
        relations = await this.kg.getRelations(idA, { direction: 'both' });
      } catch {
        // A failed read can hide a stronger link or a conflict.
        continue;
      }
      for (let j = i + 1; j < validIds.length; j++) {
        const idB = validIds[j]!;
        const between = relations.filter(rel => connects(rel, idA, idB));
        if (between.some(rel => {
          const type = labelToEdgeType(rel.label || rel.type, rel.properties);
          return type === 'SUPERSEDES' || type === 'CONTRADICTS' || rel.type === 'opposite_of';
        })) continue;

        const strongest = between.length
          ? between.reduce((best, next) => next.weight > best.weight ? next : best)
          : undefined;
        const edge = orderedEdge({
          sourceId: strongest?.sourceId ?? idA,
          targetId: strongest?.targetId ?? idB,
          type: strongest ? labelToEdgeType(strongest.label || strongest.type, strongest.properties) : 'CO_ACTIVATED',
          weight: strongest ? Math.min(1, strongest.weight + learningRate) : learningRate,
          createdAt: now,
        });
        const id = await relationId(edge);
        await this.writeEdge(edge, id);
        for (const rel of between) {
          if (
            rel.id !== id && isMemoryRelation(rel) && rel.properties?.memoryEdgeType === edge.type &&
            (isSymmetric(edge.type) || rel.sourceId === edge.sourceId)
          ) {
            await this.kg.deleteRelation(rel.id);
          }
        }
      }
    }
  }

  // --- Conflict detection ---

  getConflicts(memoryId: string): MemoryEdge[] {
    return this.getEdges(memoryId, 'CONTRADICTS');
  }

  // --- Clustering ---

  async detectClusters(minSize: number = 3): Promise<MemoryCluster[]> {
    // Use KnowledgeGraph traversal to find connected components
    const visited = new Set<string>();
    const clusters: MemoryCluster[] = [];
    let clusterIdx = 0;

    for (const nodeId of this.nodeCache) {
      if (visited.has(nodeId)) continue;

      try {
        const result = await this.kg.traverse(nodeId, {
          maxDepth: 5,
          direction: 'both',
          maxNodes: 100,
        });

        const component: string[] = [];
        component.push(result.root.id);
        visited.add(result.root.id);

        for (const level of result.levels) {
          for (const entity of level.entities) {
            if (!visited.has(entity.id) && this.nodeCache.has(entity.id)) {
              visited.add(entity.id);
              component.push(entity.id);
            }
          }
        }

        if (component.length >= minSize) {
          clusters.push({
            clusterId: `cluster_${clusterIdx++}`,
            memberIds: component,
            density: result.totalRelations / Math.max(1, (component.length * (component.length - 1)) / 2),
          });
        }
      } catch {
        visited.add(nodeId);
      }
    }

    return clusters;
  }

  // --- Lifecycle ---

  nodeCount(): number {
    return this.nodeCache.size;
  }

  edgeCount(): number {
    let count = 0;
    for (const edges of this.edgeCache.values()) {
      count += edges.length;
    }
    return Math.floor(count / 2); // undirected
  }

  clear(): void {
    this.nodeCache.clear();
    this.edgeCache.clear();
  }

  async shutdown(): Promise<void> {
    this.clear();
  }

  // --- Internal ---

  private cacheEdge(edge: MemoryEdge): void {
    // Cache for both endpoints
    for (const id of [edge.sourceId, edge.targetId]) {
      const list = this.edgeCache.get(id) ?? [];
      // Replace only the link written under this type and direction.
      const filtered = list.filter(
        e => e.type !== edge.type || e.sourceId !== edge.sourceId || e.targetId !== edge.targetId,
      );
      filtered.push(edge);
      this.edgeCache.set(id, filtered);
    }
  }
}
