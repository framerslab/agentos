/**
 * Memory graph — spreading activation, knowledge graph, and GraphRAG.
 *
 * Consolidates the former top-level knowledge/ module into the memory
 * subsystem where it belongs (knowledge graph is a memory backend).
 *
 * @module agentos/memory/graph
 */

// Memory graph interfaces and implementations
export * from './IMemoryGraph.js';
export { GraphologyMemoryGraph } from './GraphologyMemoryGraph.js';
export { KnowledgeGraphMemoryGraph } from './KnowledgeGraphMemoryGraph.js';
export { spreadActivation } from './SpreadingActivation.js';
export type { SpreadingActivationInput } from './SpreadingActivation.js';

// Knowledge graph (absorbed from knowledge/)
export * from './knowledge/IKnowledgeGraph.js';
export {
  EntityGraphBatchInTransactionError,
  type EntityGraphBatchInTransactionErrorOptions,
} from './knowledge/EntityGraphBatchInTransactionError.js';
export { EntityGraphBatchPartialWriteError } from './knowledge/EntityGraphBatchPartialWriteError.js';
export { KnowledgeGraph } from './knowledge/KnowledgeGraph.js';
export { Neo4jKnowledgeGraph } from './knowledge/Neo4jKnowledgeGraph.js';
// SqlKnowledgeGraph is exported from memory/retrieval/store/SqlKnowledgeGraph
// via the memory subbarrel; the formerly-shimmed compat re-export at
// `knowledge/SqlKnowledgeGraph` was removed in 0.3.0. Import from
// `@framers/agentos/memory` (or directly from the store path) instead.

// GraphRAG
export * from './graphrag/index.js';

// Neo4j utilities
export * from './neo4j/index.js';
