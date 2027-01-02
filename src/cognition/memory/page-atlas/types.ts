/**
 * @fileoverview Type definitions for the Page Atlas memory module.
 *
 * Provides interfaces for accessibility tree normalization, cross-session page
 * merging, packed hybrid lexical/dense search, deterministic control-premise
 * verification, grounded support analysis, and token-budgeted memory packing.
 *
 * @module agentos/memory/page-atlas/types
 */

import type { BM25Config } from '../../rag/search/BM25Index.js';

/** Scalar attribute value attached to a parsed accessibility node. */
export type OutlineAttributeValue = string | boolean;

/** Parsed node in a recorded accessibility tree. */
export interface OutlineNode {
  /** Optional element reference identifier (e.g. `72`, `b78`). */
  id?: string;
  /** Accessibility role (e.g. `combobox`, `button`, `row`, `RootWebArea`). */
  role: string;
  /** Cleaned accessible label with spoken state boilerplate stripped. */
  name: string;
  /** True when the raw label began with a private-use icon glyph. */
  icon: boolean;
  /** Parsed element attributes and promoted state flags. */
  has: Record<string, OutlineAttributeValue>;
  /** Child nodes in page order. */
  children: OutlineNode[];
  /** Indentation depth in the source tree. */
  depth: number;
}

/**
 * Rule stripping a spoken screen-reader annotation from an element's label and
 * optionally promoting it to a normalized field state attribute.
 */
export interface SpokenStatePattern {
  /** Pattern matching a spoken state prefix or suffix inside an element name. */
  pattern: RegExp;
  /** Optional field state flag to mark on form fields (e.g. `'required'`, `'readonly'`, `'changed'`). */
  stateFlag?: string;
  /** Replacement string when stripping the matched phrase. Defaults to `''`. */
  replacement?: string;
}

/** Object or tuple representation accepted for spoken screen-reader state normalization. */
export type SpokenStatePatternInput =
  | SpokenStatePattern
  | readonly [pattern: RegExp, stateFlag?: string];

/** Configuration options for {@link outlineAccessibilityTree}. */
export interface OutlineOptions {
  /**
   * Spoken screen-reader state phrases stripped from element names.
   * Defaults to `DEFAULT_SPOKEN_STATE_PATTERNS`.
   */
  spokenStatePatterns?: ReadonlyArray<SpokenStatePatternInput>;
  /**
   * Maximum chooser options rendered inline before summarizing unselected overflow.
   * Defaults to `80`.
   */
  maxInlineOptions?: number;
}

/** Normalized page representation produced from an accessibility tree. */
export interface PageOutlineResult {
  /** Document title extracted from `RootWebArea`, or `''` if absent. */
  title: string;
  /** Deduplicated top-to-bottom outline lines. */
  lines: string[];
  /** Interactive controls held inside data table rows. */
  held: string[];
  /** Distinct accessible names (`<= 160` chars) observed on the page. */
  names: Set<string>;
  /** Map from element ID to parsed {@link OutlineNode} for action resolution. */
  elements: Map<string, OutlineNode>;
}

/** One indexed slice document from a recorded session trajectory. */
export interface AtlasSliceDoc {
  /** Slice kind (`'layout'`, `'page'`, `'change'`, `'steps'`, etc.). */
  kind: string;
  /** Trajectory step number associated with this slice. */
  step: number;
  /** Normalized page kind/address when associated with a specific page. */
  page?: string;
  /** Full slice text. */
  text: string;
  /** Optional embedding as base64 Float32 bytes, `Float32Array`, or number array. */
  vector?: string | Float32Array | readonly number[];
}

/** Recorded control line tuple `[line, afterAction]` or pre-keyed `[line, afterAction, identityKey]`. */
export type RecordedPageLineInput =
  | readonly [line: string, after: string | null]
  | readonly [line: string, after: string | null, key: string];

/** Recorded control line tuple with its precomputed identity key. */
export type KeyedRecordedPageLine = readonly [line: string, after: string | null, key: string];

/** Per-page control inventory recorded during a single session. */
export interface RecordedPageEntry {
  /** Normalized page kind/address. */
  kind: string;
  /** Recorded page title. */
  title: string;
  /** Representative URL of the page. */
  url: string;
  /** Distinct accessible names seen on the page (used by premise checks). */
  names?: Iterable<string>;
  /** Controls seen on arrival (`after === null`) or after an action (`after !== null`). */
  lines: ReadonlyArray<RecordedPageLineInput>;
  /** Count of additional controls dropped past the per-page cap, when non-zero. */
  beyond?: number;
}

/** Pre-measured line inside a stored layout outline. */
export interface OutlineLineEntry {
  /** Rendered outline line. */
  line: string;
  /** Normalized control identity key. */
  key: string;
  /** Estimated token count of the line including newline separator. */
  size: number;
}

/** Minimal session identity reference stored on merged outlines. */
export interface AtlasSessionRef {
  /** Unique session identifier. */
  id: string;
  /** 1-based monotonic session insertion ordinal (`1..N`). */
  insertOrdinal?: number;
}

/** Reassembled layout outline from one step of a session. */
export interface SessionOutline {
  /** Normalized page address/kind. */
  kind: string;
  /** Extracted page title. */
  title: string;
  /** Step index at which the layout was captured. */
  step: number;
  /** Slice positions in the session that contributed to this outline. */
  positions: number[];
  /** Ordered outline lines with precomputed keys and token sizes. */
  lines: OutlineLineEntry[];
  /** Set of normalized identity keys in this outline. */
  keys: Set<string>;
}

/** A {@link SessionOutline} bound to the session that recorded it. */
export interface AttachedSessionOutline extends SessionOutline {
  /** Session reference. */
  session: AtlasSessionRef;
  /** Arrival coverage score when selected as a page's typical outline. */
  score?: number;
}

/** Session input accepted by `PageAtlas.insert()`. */
export interface AtlasSessionInput extends AtlasSessionRef {
  /** Per-page control inventories recorded in the session. */
  recorded: ReadonlyArray<RecordedPageEntry>;
  /** Layout outlines extracted from the session's slices. */
  outlines: ReadonlyArray<SessionOutline>;
}

/** Alias for {@link AtlasSessionInput}. */
export type PageAtlasSessionInput = AtlasSessionInput;

/** Merged control entry across all recordings of a page. */
export interface MergedPageLine {
  /** Canonical rendered control line. */
  line: string;
  /** Action that revealed the control, or `null` when present on arrival. */
  after: string | null;
  /** Last session ID that contributed to this control's count. */
  last: string;
  /** Number of distinct sessions in which this control appeared. */
  sessions: number;
  /** Distinct field availability states (`required`, `read only`, `disabled`, etc.) observed. */
  states: Set<string>;
}

/** Word-set and title-frequency statistics for a title or path segment. */
export interface TitlePartStats {
  /** Normalized singular words in the segment. */
  words: Set<string>;
  /** Number of distinct titles on this page containing the segment. */
  titles: number;
}

/** Shared site-wide chrome (header, navigation, footer) factored out of individual page records. */
export interface SiteChromeFrame {
  /** Assigned site record identifier (`S1`, `S2`, ...) when a frame has common chrome. */
  id?: string;
  /** Host/site prefix derived from the page kind. */
  name: string;
  /** Settled pages belonging to this site. */
  pages: SettledPage[];
  /** Count of pages on which each arrival control key appears. */
  times: Map<string, number>;
  /** Control identity keys present on `> 85%` of the site's pages (when `>= 12` pages exist). */
  frame: Set<string>;
}

/** Sibling pages under one folder/address that share structural controls (`K1`, `K2`, ...). */
export interface PageKindGroup {
  /** Assigned kind group identifier (`K1`, `K2`, ...). */
  id: string;
  /** Shared normalized folder or split address. */
  folder: string;
  /** Member pages ordered by session frequency. */
  pages: SettledPage[];
  /** Arrival non-frame controls shared with at least one sibling per page. */
  controls: Map<SettledPage, Set<string>>;
}

/** Merged cross-session representation of a distinct application page (`P1`, `P2`, ...). */
export interface SettledPage {
  /** Assigned page identifier (`P1`, `P2`, ...). */
  id: string;
  /** Normalized page kind/address. */
  kind: string;
  /** Representative URL. */
  url: string;
  /** Maximum unrecorded overflow controls observed on any single recording (`0` when complete). */
  beyond: number;
  /** Observed raw page titles mapped to recording counts. */
  titles: Map<string, number>;
  /** Title and path segments mapped to word sets and frequencies. */
  parts: Map<string, TitlePartStats>;
  /** Set of session IDs that visited this page. */
  sessions: Set<string>;
  /** Total page recordings merged into this page. */
  records: number;
  /** Merged control inventory keyed by normalized control identity. */
  lines: Map<string, MergedPageLine>;
  /** Layout outlines attached from sessions. */
  outlines: AttachedSessionOutline[];
  /** Site frame container to which this page belongs. */
  site: SiteChromeFrame;
  /** True when `> 60%` of the site's shared chrome appears on arrival and is omitted from the page record. */
  framed: boolean;
  /** Sibling kind group (`K1`, ...) when this page belongs to a structural family. */
  sibling?: PageKindGroup;
}

/** Formatting and token-budget options when rendering a merged page record. */
export interface PageRecordOptions {
  /** Token budget for the primary arrival outline. Defaults to `3400`. */
  limit?: number;
  /** Base token budget for post-action and secondary state sections. Defaults to `1300`. */
  room?: number;
  /** Tokenized query words used to expand named menus or dialogs. */
  said?: ReadonlySet<string>;
}

/** Merged page record text paired with factual completeness metadata. */
export interface PageRecordResult {
  /** Rendered merged page record body. */
  text: string;
  /**
   * True iff `!page.beyond`, the primary outline omitted zero lines or repeats,
   * and every supplemental action group fit completely with zero omitted controls.
   */
  complete: boolean;
  /**
   * True when zero interactive controls were omitted or truncated, allowing callers
   * to distinguish pure table-row excerpting (`complete: false, controlsComplete: true`)
   * from omitted controls (`controlsComplete: false`).
   */
  controlsComplete?: boolean;
}

/** Input page entry for deterministic control-premise indexing. */
export interface PremisePageInput {
  /** Page title. */
  title: string;
  /** Page URL. */
  url: string;
  /** Accessible names observed on the page. */
  names: Iterable<string>;
  /** Count of additional controls dropped past the per-page cap, when non-zero. */
  beyond?: number;
}

/** Character-bigram indexed control label entry for fuzzy premise alternatives. */
export interface PremiseLabelEntry {
  /** Normalized label key. */
  key: string;
  /** Original surface label. */
  name: string;
  /** Page title where first indexed. */
  title: string;
  /** Page URL where first indexed. */
  url: string;
  /** Number of distinct character bigrams in `key`. */
  size: number;
  /** Insertion order for deterministic tie-breaking. */
  order: number;
}

/** Normalized per-page label set for premise checking. */
export interface PreparedPremisePage {
  /** Original page title. */
  title: string;
  /** Original page URL. */
  url: string;
  /** Normalized primary heading before `|`. */
  heading: string;
  /** Normalized full title. */
  fullTitle: string;
  /** Set of normalized accessible control/element names on the page. */
  labels: Set<string>;
  /** True when zero controls were dropped past the per-page cap (`!beyond`). */
  complete?: boolean;
}

/** Premise-check index structures prepared for a session. */
export interface PreparedPremiseSession {
  /** Prepared pages in session order. */
  pages: PreparedPremisePage[];
  /** Character-bigram inverted index mapping 2-grams to distinct label entries. */
  byPair: Map<string, PremiseLabelEntry[]>;
  /** First two distinct labels as deterministic fallback candidates when zero bigrams match. */
  fallback: PremiseLabelEntry[];
}

/** Raw session artifact passed to {@link preparePackedSession}. */
export interface PackedSessionArtifact {
  /** Content-addressed or unique version key for the session artifact. */
  key: string;
  /** Logical session identifier. */
  id: string;
  /** Optional 1-based monotonic session insertion ordinal (`1..N`). */
  insertOrdinal?: number;
  /** Optional user/session goal summary. */
  goal?: string;
  /** Indexed slice documents (`layout`, `page`, `change`, `steps`, ...). */
  docs: ReadonlyArray<AtlasSliceDoc>;
  /** Recorded page inventories with accessible names. */
  pages: ReadonlyArray<RecordedPageEntry & { names: Iterable<string> }>;
}

/** Word-numbering table contract shared across packed sessions and views. */
export interface WordNumberTable {
  /** Assigns or retrieves a stable integer ID for `word`. */
  numberOf(word: string): number;
  /** Looks up the integer ID for `word`, or `undefined` if never indexed. */
  get(word: string): number | undefined;
}

/** Options for {@link preparePackedSession}. */
export interface PreparePackedSessionOptions {
  /** Expected embedding vector dimensionality. Inferred from the first vector when omitted. */
  dimensions?: number;
  /** Word-numbering table shared with {@link PackedHybridView}. Defaults to the process-wide table. */
  wordTable?: WordNumberTable;
  /** Token counter for measuring layout outline lines. Defaults to `estimateBpeTokens`. */
  countTokens?: (text: string) => number;
  /** Optional BM25 configuration (must match the view's `bm25Config` for exact score parity). */
  bm25Config?: BM25Config;
}

/** Single slice decoded from a {@link PreparedPackedSession}. */
export interface PackedSliceRecord {
  /** Composite record identifier `<sessionId>/<position>`. */
  id: string;
  /** Slice kind. */
  kind: string;
  /** Step number. */
  step: number;
  /** Decoded UTF-8 slice text. */
  text: string;
}

/** Compact typed-array representation of an indexed session ready for {@link PackedHybridView}. */
export interface PreparedPackedSession extends PreparedPremiseSession, AtlasSessionRef {
  /** Unique artifact version key. */
  key: string;
  /** Logical session ID. */
  id: string;
  /** Session goal string (`''` when absent). */
  goal: string;
  /** Number of slice documents in the session. */
  count: number;
  /** Embedding vector dimensionality (`0` when prepared without dense vectors). */
  dimensions: number;
  /** Slice kind per position. */
  kinds: string[];
  /** Trajectory step per position. */
  steps: number[];
  /** Normalized `[pageKind, title]` reference per slice position when bound to a page. */
  pageOf: Array<[kind: string, title: string] | undefined>;
  /** Reassembled layout outlines in this session. */
  outlines: SessionOutline[];
  /** Normalized recorded pages with precomputed control identity keys. */
  recorded: Array<{
    kind: string;
    title: string;
    url: string;
    names: string[];
    lines: KeyedRecordedPageLine[];
    beyond?: number;
  }>;
  /** Flat row-major `Float32Array` of length `count * dimensions`. */
  vectors: Float32Array;
  /** Concatenated UTF-8 slice bytes. */
  text: Uint8Array;
  /** Cumulative byte end offset for each slice in `text`. */
  ends: Uint32Array;
  /** Tokenized BM25 document length per slice. */
  lengths: Uint32Array;
  /** Sorted word IDs present in this session. */
  words: Uint32Array;
  /** Posting-list start offsets (length `words.length + 1`). */
  starts: Uint32Array;
  /** Interleaved `[docPosition, termFrequency]` pairs. */
  postings: Uint32Array;
  /** Reads and decodes slice `position` from the packed UTF-8 buffer. */
  read(position: number): PackedSliceRecord;
}

/** Ranked slice hit returned by `PackedHybridView.lexical()` or `PackedHybridView.dense()`. */
export interface ScoredSliceHit {
  /** Global slice index inside the view. */
  n: number;
  /** Raw BM25 or dot-product score. */
  score: number;
  /** 1-based rank (ties share the same rank). */
  rank: number;
}

/** Search hit recorded against a settled page for cross-recording value extraction (`beside`). */
export interface PageSearchHit {
  /** Session holding the matching layout slice. */
  session: PreparedPackedSession;
  /** Slice position inside `session`. */
  position: number;
  /** 0-based or 1-based rank position in the fused ranking. */
  rank: number;
}

/** Hydrated record document returned by {@link PackedHybridView} lookups. */
export interface AtlasRecordDocument {
  /** Record identifier (`P1`, `K1`, `S1`, or `sessionId/position`). */
  id: string;
  /** Record kind (`'page record'`, `'kind of page'`, `'site record'`, `'page'`, `'change'`, `'steps'`, ...). */
  kind: string;
  /** Rendered record text body. */
  text: string;
  /** Step index for session slice records. */
  step?: number;
  /** Owning session ID for session slice records. */
  session?: string;
  /** Associated settled page ID (`P1`, ...) for session slice records. */
  of?: string;
  /** Session goal string for session slice records. */
  goal?: string;
  /** Associated {@link SettledPage} for `'page record'` documents. */
  page?: SettledPage;
  /**
   * For `'page record'` documents: `true` when the record contains the complete
   * outline with zero omitted lines/controls, `false` when truncated/excerpted.
   */
  complete?: boolean;
  /**
   * For `'page record'` documents: `true` when zero controls were omitted
   * (distinguishing table-row excerpting from omitted controls).
   */
  controlsComplete?: boolean;
  /** 1-based session insertion ordinal (`1..N`) for session trajectory slices. */
  insertOrdinal?: number;
  /** Total sessions inserted in the owning view/atlas when hydrated. */
  totalSessions?: number;
}

/** Per-query cache and expansion context passed to {@link PackedHybridView} hydration methods. */
export interface LoadedQueryState extends PageRecordOptions {
  /** Checks whether record `id` has already been hydrated in this query. */
  has(id: string): boolean;
  /** Retrieves a previously hydrated record by `id`. */
  get(id: string): AtlasRecordDocument | undefined;
  /** Stores a hydrated record under `id`. */
  set(id: string, doc: AtlasRecordDocument): unknown;
  /** Layout search hits grouped by settled page, used by `beside()`. */
  found?: Map<SettledPage, PageSearchHit[]>;
  /** Rare query words used to select relevant lines from secondary recordings. */
  words?: Set<string>;
}

/** Options for {@link PackedHybridView}. */
export interface PackedHybridViewOptions {
  /** Word-numbering table shared with `preparePackedSession`. Defaults to the process-wide table. */
  wordTable?: WordNumberTable;
  /** Optional BM25 configuration (defaults to standard `BM25Index` settings `k1=1.2, b=0.75`). */
  bm25Config?: BM25Config;
  /** Token counter passed to `PageAtlas` and `beside()`. Defaults to `estimateBpeTokens`. */
  countTokens?: (text: string) => number;
}

/** Options for {@link buildSupportAnalysisInstructions}. */
export interface SupportAnalysisOptions {
  /** True when multi-round lookup tools (`open_pages`, `search`, `open_session`) are active. Defaults to `false`. */
  rounds?: boolean;
  /** Maximum target word budget for the support analysis. Defaults to `220`. */
  maxWords?: number;
  /** Domain description of the recorded sessions. Defaults to `'recorded web application sessions'`. */
  domainLabel?: string;
}

/** Options for {@link verifyCitedQuotes}. */
export interface QuoteVerificationOptions {
  /** Minimum non-whitespace quoted character length checked mechanically against records. Defaults to `3`. */
  minLength?: number;
  /**
   * When `true`, strips surrounding double quotes from unverified quoted spans on cited lines
   * (and appends `unverifiedAnnotation` if provided) while preserving verified quotes and paraphrases.
   * Defaults to `false`.
   */
  stripUnverified?: boolean;
  /** Optional annotation appended to stripped unverified quotes when `stripUnverified` is `true`. */
  unverifiedAnnotation?: string;
}

/** Diagnostic entry for a single verified or unverified double-quoted span on a cited line. */
export interface QuoteCheckEntry {
  /** Quoted text inside double quotes. */
  quote: string;
  /** Record IDs cited in square brackets on the line containing the quote. */
  citedIds: string[];
  /** Record ID whose normalized text matched `quote`, when verified. */
  matchedRecordId?: string;
  /** Original line on which the quote appeared. */
  line: string;
}

/** Result of {@link verifyCitedQuotes}. */
export interface QuoteVerificationResult {
  /** Input text (with unverified cited quotes stripped/annotated when `stripUnverified` is enabled). */
  verifiedText: string;
  /** Quoted spans on cited lines that matched a specifically cited candidate record. */
  verifiedQuotes: QuoteCheckEntry[];
  /** Quoted spans on cited lines that did not match the line's cited candidate record(s) or cited unknown IDs. */
  unverifiedQuotes: QuoteCheckEntry[];
  /** Distinct bracket-cited record IDs that were absent from the candidate `records` set. */
  unknownCitedIds?: string[];
}

/** Minimal record shape accepted by {@link formatAtlasRecordHeader} and {@link packMemoryItemsByTokens}. */
export interface PackableAtlasDocument {
  /** Record identifier (`P1`, `K1`, `S1`, or `sessionId/position`). */
  id: string;
  /** Record kind (`'page record'`, `'kind of page'`, `'site record'`, `'page'`, `'change'`, `'steps'`, ...). */
  kind: string;
  /** Record body text. */
  text: string;
  /** Optional page ID on which a session slice occurred. */
  of?: string;
  /** Optional session goal string. */
  goal?: string;
  /** Factual completeness flag for `'page record'` documents. */
  complete?: boolean;
  /** Control-only completeness flag for `'page record'` documents. */
  controlsComplete?: boolean;
  /** 1-based session insertion ordinal (`1..N`) for session trajectory slices. */
  insertOrdinal?: number;
  /** Total sessions inserted in the owning view/atlas (`N`). */
  totalSessions?: number;
}

/** Options for {@link packMemoryItemsByTokens}. */
export interface PackMemoryOptions {
  /** Token counter used for strict budget enforcement. Defaults to `estimateBpeTokens`. */
  countTokens?: (text: string) => number;
  /** Multiplicative safety factor applied to `maxTokens` (`(0, 1]`). Defaults to `0.90`. */
  safetyFactor?: number;
  /** Fixed wrapper/prompt token reserve subtracted before packing items. Defaults to `24`. */
  templateOverheadTokens?: number;
  /** Per-item token overhead subtracted for each emitted chunk. Defaults to `4`. */
  perItemOverheadTokens?: number;
  /** Maximum characters per emitted text chunk. Defaults to `1200`. */
  maxItemChars?: number;
  /** Suffix appended when the final fitting chunk truncates a record. Defaults to `'\n…\n\n'`. */
  cutMarker?: string;
}

/** One packed memory text item guaranteed to fit within the caller's token budget. */
export interface PackedMemoryTextItem {
  /** Item discriminator. */
  type: 'text';
  /** Formatted record or note chunk. */
  value: string;
}
