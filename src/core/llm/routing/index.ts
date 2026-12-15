/**
 * LLM routing barrel — model routers and policy-aware routing.
 *
 * @module core/llm/routing
 */

export type { IModelRouter, ModelRouteParams, ModelRouteResult } from './IModelRouter.js';
export { ModelRouter } from './ModelRouter.js';
export {
  PolicyAwareRouter,
  type PolicyOverrides,
  type EscalationMode,
  type PolicyAwareRouterOptions,
} from './PolicyAwareRouter.js';
export {
  createUncensoredModelCatalog,
  MATURE_TEXT_RANKING,
  PRIVATE_ADULT_TEXT_RANKING,
  canonicalCapability,
  catalogEntryHasCapability,
  findCatalogTextModel,
  type UncensoredModelCatalog,
  type CatalogEntry,
  type PolicyTier,
  type ContentIntent,
} from './UncensoredModelCatalog.js';
