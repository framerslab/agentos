/**
 * @file index.ts
 * @description Barrel exports for hybrid BM25 + dense retrieval.
 *
 * @module agentos/memory/retrieval/hybrid
 */

export {
  HybridRetriever,
  DEFAULT_LOCAL_RERANK_SETTING,
  computeTop5RrfMargin,
  isHistoricalPriorQuery,
  defaultKeywordFactGraphClassifier,
} from './HybridRetriever.js';
export type {
  HybridRetrieverOptions,
  HybridRetrieveOptions,
  HybridCreateTieredOptions,
  HybridEscalationConfig,
  HybridLocalRerankStatus,
  HybridSparseHydrationDiagnostics,
  HybridEscalationDiagnostics,
  BaseCognitiveRetrievalDiagnostics,
  HybridRetrievalDiagnostics,
  HybridRetrievalResult,
  FactGraphClassification,
  FactGraphQueryClassifier,
} from './HybridRetriever.js';

export { reciprocalRankFusion, fuseRankedLists } from './reciprocalRankFusion.js';
export type {
  FusedDoc,
  RankedDoc,
  RRFOptions,
  RRFResult,
} from './reciprocalRankFusion.js';
