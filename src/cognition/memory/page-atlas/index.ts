/**
 * @fileoverview Barrel exports for the Page Atlas memory module (`@framers/agentos/memory/page-atlas`).
 *
 * @module agentos/memory/page-atlas
 */

export type {
  OutlineAttributeValue,
  OutlineNode,
  SpokenStatePattern,
  SpokenStatePatternInput,
  OutlineOptions,
  PageOutlineResult,
  AtlasSliceDoc,
  RecordedPageLineInput,
  KeyedRecordedPageLine,
  RecordedPageEntry,
  OutlineLineEntry,
  AtlasSessionRef,
  SessionOutline,
  AttachedSessionOutline,
  AtlasSessionInput,
  PageAtlasSessionInput,
  MergedPageLine,
  TitlePartStats,
  SiteChromeFrame,
  PageKindGroup,
  SettledPage,
  PageRecordOptions,
  PageRecordResult,
  PremisePageInput,
  PremiseLabelEntry,
  PreparedPremisePage,
  PreparedPremiseSession,
  PackedSessionArtifact,
  WordNumberTable,
  PreparePackedSessionOptions,
  PackedSliceRecord,
  PreparedPackedSession,
  ScoredSliceHit,
  PageSearchHit,
  AtlasRecordDocument,
  LoadedQueryState,
  PackedHybridViewOptions,
  SupportAnalysisOptions,
  QuoteVerificationOptions,
  QuoteCheckEntry,
  QuoteVerificationResult,
  PackableAtlasDocument,
  PackMemoryOptions,
  PackedMemoryTextItem,
} from './types.js';

export {
  DEFAULT_SPOKEN_STATE_PATTERNS,
  outline,
  outlineAccessibilityTree,
  readable,
  readableAction,
  withoutValue,
  controlOf,
  unnumbered,
  identity,
  stateIn,
  stateOf,
} from './outline.js';

export {
  estimateBpeTokens,
  clipByTokens,
  shorterByTokens,
  place,
  titleOf,
  outlinesOf,
  PageAtlas,
  Atlas,
} from './atlas.js';

export {
  WordTable,
  DEFAULT_WORD_TABLE,
  LoadedAtlasQueryState,
  preparePackedSession,
  prepareSession,
  PackedHybridView,
  View,
  fuseSliceRankings,
  takeTurns,
} from './packedSearch.js';

export {
  preparePremisePages,
  preparePages,
  checkControlPremise,
  checkPremise,
} from './premise.js';

export {
  buildSupportAnalysisInstructions,
  isUnresolvedAnalysis,
  extractSupportedAnswer,
  extractCitedRecords,
  verifyCitedQuotes,
} from './supportAnalysis.js';

export {
  formatAtlasRecordHeader,
  formatAtlasRecord,
  packMemoryItemsByTokens,
} from './packer.js';
