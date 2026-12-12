/**
 * @fileoverview Adapter interface for the memory association graph.
 *
 * Abstracts over graphology (dev/testing) and IKnowledgeGraph (production).
 * Supports:
 * - Node/edge CRUD for memory traces
 * - Spreading activation (Anderson's ACT-R)
 * - Co-activation recording (Hebbian learning)
 * - Conflict/contradiction edge detection
 * - Community/cluster detection for consolidation
 *
 * @module agentos/memory/graph/IMemoryGraph
 */

// ---------------------------------------------------------------------------
// Node metadata
// ---------------------------------------------------------------------------

export interface MemoryGraphNodeMeta {
  type: string;
  scope: string;
  scopeId: string;
  /** Current encoding strength (updated periodically). */
  strength: number;
  createdAt: number;
}

// ---------------------------------------------------------------------------
// Edge types
// ---------------------------------------------------------------------------

export type MemoryEdgeType =
  | 'SHARED_ENTITY'
  | 'TEMPORAL_SEQUENCE'
  | 'SAME_TOPIC'
  | 'CONTRADICTS'
  | 'SUPERSEDES'
  | 'CAUSED_BY'
  | 'CO_ACTIVATED'
  | 'SCHEMA_INSTANCE';

export interface MemoryEdge {
  sourceId: string;
  targetId: string;
  type: MemoryEdgeType;
  weight: number;
  createdAt: number;
}

// ---------------------------------------------------------------------------
// Spreading activation types
// ---------------------------------------------------------------------------

export interface SpreadingActivationConfig {
  /** Maximum hops from seed nodes. @default 3 */
  maxDepth?: number;
  /** Activation decay per hop (multiplied each step). @default 0.5 */
  decayPerHop?: number;
  /** Minimum activation to continue spreading. @default 0.1 */
  activationThreshold?: number;
  /** Maximum activated nodes to return. @default 20 */
  maxResults?: number;
  /**
   * Maximum nodes the walk tries to expand (seeds included), counted across all hops. A node counts when the walk
   * reads its neighbours or refuses it as a hub. When a hop holds more nodes than the budget has left, the walk
   * expands the most activated ones first. `Infinity` turns the budget off. @default 64
   */
  maxNodes?: number;
  /**
   * Maximum distinct neighbours one node spreads activation to, ranked by summed edge weight, ties by id.
   * Every edge to a kept neighbour still counts on its own, so a node with fewer neighbours spreads exactly as
   * before. `Infinity` turns the cap off. @default 16
   */
  maxNeighborsPerNode?: number;
  /**
   * A node with more distinct neighbours than this is a hub: it can be activated, but the walk does not spread
   * from it. Common words that the entity extractor keeps (a capitalised word at the start of a sentence) link to
   * nearly every node; without this limit three hops from one of them reach the whole graph. `Infinity` turns the
   * limit off. @default 256
   */
  maxNodeDegree?: number;
}

export interface ActivatedNode {
  memoryId: string;
  activation: number;
  depth: number;
  /** IDs of seed nodes that contributed activation. */
  activatedBy: string[];
}

// ---------------------------------------------------------------------------
// Cluster types (for consolidation)
// ---------------------------------------------------------------------------

export interface MemoryCluster {
  clusterId: string;
  memberIds: string[];
  density: number;
}

// ---------------------------------------------------------------------------
// IMemoryGraph interface
// ---------------------------------------------------------------------------

export interface IMemoryGraph {
  /** Initialize the graph backend. */
  initialize(): Promise<void>;

  // --- Node operations ---
  addNode(memoryId: string, metadata: MemoryGraphNodeMeta): Promise<void>;
  removeNode(memoryId: string): Promise<void>;
  hasNode(memoryId: string): boolean;

  // --- Edge operations ---
  addEdge(edge: MemoryEdge): Promise<void>;
  getEdges(memoryId: string, type?: MemoryEdgeType): MemoryEdge[];
  removeEdge(sourceId: string, targetId: string): Promise<void>;

  // --- Spreading activation ---
  spreadingActivation(
    seedIds: string[],
    config?: SpreadingActivationConfig,
  ): Promise<ActivatedNode[]>;

  // --- Co-activation (Hebbian learning) ---
  recordCoActivation(memoryIds: string[], learningRate?: number): Promise<void>;

  // --- Conflict detection ---
  getConflicts(memoryId: string): MemoryEdge[];

  // --- Clustering ---
  detectClusters(minSize?: number): Promise<MemoryCluster[]>;

  // --- Lifecycle ---
  nodeCount(): number;
  edgeCount(): number;
  clear(): void;
  shutdown(): Promise<void>;
}
