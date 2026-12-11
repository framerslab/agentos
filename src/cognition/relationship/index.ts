/**
 * @fileoverview Public barrel for the opt-in RelationshipEngine module.
 *
 * @module agentos/cognition/relationship
 */

export * from './types.js';
export { RELATIONSHIP_PRESETS, resolveRelationshipConfig } from './profiles.js';
export { scoreTurn, TECHNICAL_NEUTRAL_TERMS } from './scoring.js';
export {
  safeClamp,
  resolveHexacoMap,
  computeHexacoSensitivity,
  deriveWarmth,
  deriveHysteresisBand,
  deriveBands,
  deriveStage,
  createBaselineSnapshot,
  applyDecay,
  applyDelta,
  derivePadOffset,
  deriveMemorySalience,
  renderPromptPosture,
  clampDriftInput,
  filterLearnableDriftProposals,
} from './transitions.js';
export {
  RelationshipConcurrencyError,
  relationshipSchemaSql,
  ensureRelationshipSchema,
  BrainRelationshipStore,
  SqlRelationshipStore,
  InMemoryRelationshipStore,
  formatRelationshipExport,
  readBrainRelationshipExport,
  type RelationshipTableNames,
  type SqlRelationshipStoreOptions,
} from './RelationshipStore.js';
export {
  RelationshipEngine,
  type RelationshipEngineOptions,
  type RelationshipLedgerLike,
} from './RelationshipEngine.js';
