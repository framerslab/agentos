/**
 * @fileoverview The library's browser entry: what a page may import. Nothing here reaches a Node module, and the one
 * package it reaches is the library's key-value module, `@framers/sql-storage-adapter/kv`, from the storage entry
 * alone; a test walks its import graph. Nothing here reaches the DOM either, but for IndexedDB, which the key-value
 * store reaches only when it is opened; `readHtml` reads the parsed document a page hands it.
 * @module agentos/cognition/library/browser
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
export { refusalOf, type TagRefusal } from './tagRefusal.js';
// The shapes of a grouped search and its answer, for a page that shows one: types alone, so the index stays out of the page.
export type {
  LibraryGroup,
  LibraryGroupAnswer,
  LibraryGroupHit,
  LibraryGroupItem,
  LibraryGroupResult,
  LibraryGroupSearch,
  LibraryPartKind,
  LibraryPassage,
  LibraryRankProfile,
  LibraryScope,
} from './LibraryIndex.js';
export {
  LexicalIndex,
  type BM25Result,
  type BM25Stats,
  type LexicalIndexConfig,
  type LexicalIndexJSON,
  type LexicalSearchOptions,
} from '../rag/search/LexicalIndex.js';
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
// A page's storage: the key-value store, the outbox and the comparison of a server's list with the device's cache.
export * from '../../core/storage/browser/index.js';
// Transcript files from other notetakers read into turns with the speakers apart, and the plan of an archive's entries.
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
// A saved web page and a sheet read into a note's Markdown: its title and blocks, and one table.
export { readHtml, type HtmlRead, type ReadHtmlOptions } from './readers/html.js';
export type { HtmlDocumentLike, HtmlNodeLike } from './readers/dom.js';
export { readCsv, type CsvRead, type CsvSeparator, type ReadCsvOptions } from './readers/csv.js';
