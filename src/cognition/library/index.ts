/**
 * @fileoverview The library module: an index of sources over any vector store, a transcript's chunker, the word
 * rule of the lexical legs with a search hit's snippet, the tag grammar with its vocabulary, a lexical index and a
 * fuzzy index a device can hold, readers of transcript files from other notetakers, the plan of an archive's entries,
 * readers of an HTML page and a CSV file into Markdown, the delivery policy of results derived from private sources,
 * and their durable store with deletion fences on PostgreSQL.
 * @module agentos/cognition/library
 */

export { countWords, foldText, lexicalTokens, snippetAround, type FoldedText, type Snippet } from './tokens.js';
export { chunkTurns, type ChunkTurnsOptions, type LibraryTurn, type TurnChunk } from './chunkTurns.js';
// The tag grammar: one spelling for each key, a label stored before it read without loss, the vocabulary with each
// key's own spelling, a candidate resolved against it, and rename and merge by key. Pure, and reaches the word rule
// and the fuzzy index alone.
export {
  TAG_MAX_CHARS,
  TAGS_MAX,
  TAG_SUGGESTIONS_MAX,
  isTag,
  normalizeTag,
  tagKey,
  canonicalTag,
  classifyLegacyTag,
  compareCodePoints,
  tagKeysOf,
  tagVocabulary,
  preferredTagOrder,
  resolveTag,
  renameTag,
  mergeTags,
  type LegacyTagClass,
  type TagDocument,
  type TagUse,
  type TagResolution,
} from './tags.js';
export { findTagQuotes, tagLabelHeld, type TagQuote } from './tagEvidence.js';
export { tagLanguageOf } from './tagLanguage.js';
export {
  extractTagCandidates,
  type TagCandidate,
  type TagCandidateInput,
  type TagCandidateOptions,
  type TagCandidateSpan,
} from './tagCandidates.js';
export { extractTagKeywords } from './tagKeywords.js';
export { extractTagPhrases, TAG_ENGINE_REVISION } from './tagPhrases.js';
export { suggestTags, type TagProposal, type TagSuggestion, type TagSuggestionOptions } from './tagSuggestions.js';
export { modelTagProposer, tagModelInput, type TagModelCall, type TagModelProposer } from './tagModel.js';
export { refusalOf, type TagRefusal } from './tagRefusal.js';
export {
  LibraryCursorError,
  LibraryIndex,
  LibraryPlanStale,
  type LibraryEmbedding,
  type LibraryGroup,
  type LibraryGroupAnswer,
  type LibraryGroupHit,
  type LibraryGroupItem,
  type LibraryGroupResult,
  type LibraryGroupSearch,
  type LibraryIndexOptions,
  type LibraryPartKind,
  type LibraryPassage,
  type LibraryPlanCounts,
  type LibraryPlanOptions,
  type LibraryRankProfile,
  type LibraryScope,
  type LibrarySearch,
  type LibrarySource,
  type LibrarySourcePlan,
} from './LibraryIndex.js';
export { LexicalIndex, type LexicalIndexConfig, type LexicalIndexJSON, type LexicalSearchOptions } from '../rag/search/LexicalIndex.js';
export {
  FuzzyIndex,
  withinOneEdit,
  type FuzzyDocument,
  type FuzzyHit,
  type FuzzyIndexConfig,
  type FuzzyIndexJSON,
  type FuzzySearchOptions,
  type FuzzyToken,
  type FuzzyTokenizer,
  type Marked,
} from '../rag/search/FuzzyIndex.js';
export {
  createSourceDerivation,
  canDeliverSourceDerivation,
  type SourceDependency,
  type SourceDependencyState,
  type SourceDerivation,
  type SourceDeliverySurface,
  type SourceDeliveryContext,
} from './SourceDerivations.js';
export { sourceDerivationSchema } from './sourceDerivationSchema.js';
export {
  readTranscript,
  readWordTranscript,
  transcriptFormatOf,
  TranscriptReadError,
  type ExtractRawText,
  type ReadTranscript,
  type ReadWordTranscriptOptions,
  type TranscriptFileLabel,
  type TranscriptFileTurn,
  type TranscriptFormat,
} from './transcripts/index.js';
export {
  planEntries,
  sha256Hex,
  type PlanEntryInput,
  type PlannedEntry,
  type PlannedKind,
  type PlanRules,
  type PlanSkipReason,
} from './planEntries.js';
export { readHtml, type HtmlRead, type ReadHtmlOptions } from './readers/html.js';
export type { HtmlDocumentLike, HtmlNodeLike } from './readers/dom.js';
export { readCsv, type CsvRead, type CsvSeparator, type ReadCsvOptions } from './readers/csv.js';
export {
  SqlSourceDerivationStore,
  type SourceOwnerScope,
  type SourceFenceTicket,
  type SourceInvalidation,
  type SourceDeletionTombstone,
  type SourceDerivationBindings,
  type SourceDerivationStoreOptions,
  type SourceFencedResult,
} from './SqlSourceDerivationStore.js';
