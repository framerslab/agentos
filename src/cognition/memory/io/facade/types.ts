/**
 * @fileoverview Public API types for the Memory facade.
 *
 * These types form the stable, public-facing contract for the Memory subsystem.
 * They are intentionally independent of internal cognitive-science machinery so
 * consumers only need to import from this file rather than from deep internals.
 *
 * @module memory/facade/types
 */

import type { MemoryRetrievalPolicy } from '../../../rag/unified/policy.js';
import type { PathNameProblem } from '../../../../core/utils/pathName.js';
import type { ForgottenLedger, ForgottenLedgerOptions } from '../../suppression/ForgottenLedger.js';
import type { MemorySourceType, TrustCapability } from '../../core/types.js';
import type { ExtractionCallOptions, ExtractionSetting } from '../../extraction/policy.js';

// ---------------------------------------------------------------------------
// Embedding configuration
// ---------------------------------------------------------------------------

/**
 * Configuration for the embedding model used to encode memory content and
 * document chunks into dense vectors.
 */
export interface EmbeddingConfig {
  /**
   * Embedding provider identifier.
   * @example 'openai' | 'cohere' | 'local'
   */
  provider: string;

  /**
   * Model name to use for generating embeddings.
   * When omitted the provider's default model is used.
   * @example 'text-embedding-3-small'
   */
  model?: string;

  /**
   * Dimensionality of produced vectors.
   * Must match the dimensionality expected by the configured vector store.
   * @example 1536
   */
  dimensions?: number;
}

// ---------------------------------------------------------------------------
// Consolidation configuration (extended facade version)
// ---------------------------------------------------------------------------

/**
 * Extended consolidation configuration that adds lifecycle-management fields
 * on top of the core `ConsolidationConfig` used internally.
 *
 * The `trigger` + `every` pair replace the internal `intervalMs` at the facade
 * level; adapters translate these to the internal representation.
 */
export interface ExtendedConsolidationConfig {
  /**
   * What event or schedule triggers a consolidation run.
   * - `'turns'`    – run after every N conversation turns (`every` = turn count).
   * - `'interval'` – run on a wall-clock timer (`every` = milliseconds).
   * - `'manual'`   – only run when explicitly called via `consolidate()`.
   * @default 'interval'
   */
  trigger?: 'turns' | 'interval' | 'manual';

  /**
   * Numeric complement to `trigger`.
   * When `trigger='turns'` this is the turn count; when `trigger='interval'`
   * this is the millisecond interval.
   * @default 3_600_000
   */
  every?: number;

  /**
   * Minimum strength below which a memory trace is pruned.
   * Must be between 0 and 1.
   * @default 0.05
   */
  pruneThreshold?: number;

  /**
   * Cosine similarity above which two traces are candidates for merging.
   * Must be between 0 and 1.
   * @default 0.92
   */
  mergeThreshold?: number;

  /**
   * Whether the consolidation engine should derive new insight traces from
   * clusters of related memories.
   * @default true
   */
  deriveInsights?: boolean;

  /**
   * Maximum number of new insight traces derived per consolidation cycle.
   * Guards against unbounded graph growth.
   * @default 10
   */
  maxDerivedPerCycle?: number;

  // ---- Passthrough from the existing internal ConsolidationConfig ----

  /**
   * How often to run consolidation in milliseconds (internal scheduler).
   * Superseded by `trigger`+`every` at the facade level; kept for compatibility.
   * @default 3_600_000
   */
  intervalMs?: number;

  /**
   * Maximum number of traces to process per consolidation cycle.
   * Bounds CPU/memory cost of a single run.
   * @default 500
   */
  maxTracesPerCycle?: number;

  /**
   * Similarity threshold used when merging redundant traces.
   * @default 0.92
   */
  mergeSimilarityThreshold?: number;

  /**
   * Minimum cluster size required before schema integration fires.
   * @default 5
   */
  minClusterSize?: number;
}

// ---------------------------------------------------------------------------
// Document ingestion configuration
// ---------------------------------------------------------------------------

/**
 * Controls how documents are split into chunks before being stored and indexed.
 */
export interface IngestionConfig {
  /**
   * Strategy for splitting a document into indexable chunks.
   * - `'fixed'`       – split at a fixed token/character count.
   * - `'semantic'`    – split at semantic boundaries (paragraphs, sections).
   * - `'hierarchical'`– build a tree of coarse → fine chunks (good for Q&A).
   * - `'layout'`      – preserve the visual layout of the source (PDF columns etc.).
   * @default 'semantic'
   */
  chunkStrategy?: 'fixed' | 'semantic' | 'hierarchical' | 'layout';

  /**
   * Target token/character count for each chunk.
   * @default 512
   */
  chunkSize?: number;

  /**
   * Reads an `http(s)` address given to `ingest()` and answers the last address after redirects, the media type and
   * the body. By default `guardedFetch` reads it: public addresses on ports 80 and 443, at most 25 MB in 30 seconds. A
   * host that ingests from its own network passes a function here, and checks who chose the address.
   */
  fetchDocument?: (url: string) => Promise<{ url: string; contentType: string; body: Buffer }>;

  /**
   * Overlap between consecutive chunks in tokens/characters.
   * Prevents context loss at chunk boundaries.
   * @default 64
   */
  chunkOverlap?: number;

  /**
   * Whether to extract embedded images from documents (PDF, DOCX, etc.).
   * Extracted images are stored as `ExtractedImage` objects.
   * @default false
   */
  extractImages?: boolean;

  /**
   * Whether to run Optical Character Recognition on extracted images.
   * Requires `extractImages: true`.
   * @default false
   */
  ocrEnabled?: boolean;

  /**
   * Whether to use the Docling library for high-fidelity PDF/DOCX parsing.
   * When `false`, a simpler text-extraction path is used.
   * @default false
   */
  doclingEnabled?: boolean;

  /**
   * Vision-capable LLM model identifier used to caption extracted images.
   * Only consulted when `extractImages: true`.
   * @example 'gpt-6.2-sol'
   */
  visionLlm?: string;
}

// ---------------------------------------------------------------------------
// Top-level memory facade configuration
// ---------------------------------------------------------------------------

/**
 * Top-level configuration object for the Memory facade.
 *
 * All fields are optional; sensible defaults are applied per field.
 * A minimal `{}` config is valid and will use a temporary SQLite brain file
 * with graph + self-improvement enabled.
 */
export interface MemoryConfig {
  /** Prefix for the physical Brain tables in a shared SQLite or PostgreSQL database. */
  tablePrefix?: string;
  /**
   * Reserved for the conversational extraction pipeline. It has no effect in
   * this release: `remember()` stores the text it is given, literally,
   * whatever value this holds.
   *
   * @internal
   */
  extraction?: ExtractionSetting;

  /**
   * Persistence backend for memory traces.
   *
   * The Phase 1 facade currently implements the SQLite path at runtime.
   * Other values are reserved for future backends and will throw if selected.
   *
   * - `'sqlite'`  – file-based SQLite (implemented; recommended).
   * - `'memory'`  – reserved for a future in-process backend.
   * - `'qdrant'`  – reserved for a future vector-database backend.
   * - `'neo4j'`   – reserved for a future graph-database backend.
   * - `'hnsw'`    – reserved for a future ANN-only backend.
   * @default 'sqlite'
   */
  store?: 'sqlite' | 'memory' | 'qdrant' | 'neo4j' | 'hnsw' | 'postgres';

  /**
   * File-system path for stores that require one (e.g. SQLite db file).
   * Ignored by in-memory and remote stores.
   * @example './data/agent-memory.sqlite'
   */
  path?: string;

  /**
   * Postgres connection string. Required when store='postgres'.
   * @example 'postgresql://postgres:wunderland@localhost:5432/agent_memory'
   */
  connectionString?: string;

  /**
   * Qdrant base URL. Required when store='qdrant'.
   * @example 'http://localhost:6333'
   */
  qdrantUrl?: string;

  /** Qdrant API key for cloud instances. Optional. */
  qdrantApiKey?: string;

  /** Embedding model configuration (provider name + optional model). */
  embeddings?: EmbeddingConfig;

  /** Persist the derived HNSW index in the Brain's adapter. */
  persistHnswInAdapter?: boolean;

  /**
   * Optional embedding function for generating vectors at remember/recall time.
   * When provided, enables HNSW vector search in recall() and stores embeddings
   * alongside text in remember(). Without this, recall() falls back to FTS5-only.
   *
   * @example
   * ```typescript
   * const mem = await Memory.createSqlite({
   *   embed: async (text) => {
   *     const res = await openai.embeddings.create({ model: 'text-embedding-3-small', input: text });
   *     return res.data[0].embedding;
   *   },
   * });
   * ```
   */
  embed?: (text: string) => Promise<number[]>;

  /**
   * Whether to build and maintain a knowledge graph alongside the vector store.
   * When enabled, entity co-occurrence and semantic edges are tracked.
   * @default false
   */
  graph?: boolean;

  /**
   * Whether the agent may autonomously refine and restructure its own memories
   * (write new insight traces, prune contradictions, merge redundancies).
   * @default false
   */
  selfImprove?: boolean;

  /**
   * Whether memory traces lose strength over time following an Ebbinghaus
   * forgetting-curve model.
   * @default true
   */
  decay?: boolean;

  /** Consolidation schedule and thresholds. */
  consolidation?: ExtendedConsolidationConfig;

  /** Document ingestion settings applied to all `ingest()` calls by default. */
  ingestion?: IngestionConfig;

  /**
   * The forgotten-user ledger this store's deletions and guards use: one already open, or the options to open one
   * over this store's own adapter. `Memory.markForgotten` and `Memory.isForgotten` write and read it. A store opened
   * without one has neither call.
   *
   * With options, the ledger's table lives in the store's own database, and `copy` names the adapter of the second
   * copy kept outside it (`openForgottenCopy` opens one). The open is refused, and the store closed again, when the
   * ledger does not open: its copy is missing, or its tombstones are keyed and the key is not given. The open also
   * compares the ledger identity the store holds with its copy's, and refuses a copy that belongs to another store.
   *
   * Tombstones are database-wide, including historical learner rows: brain ids do not isolate them. Give each
   * agent its own database or PostgreSQL schema and a separate copy outside restores.
   *
   * @example
   * ```typescript
   * const { adapter: copy } = await openForgottenCopy('./data/forgotten.sqlite');
   * const mem = await Memory.createSqlite('./data/agent-memory.sqlite', { forgotten: { copy } });
   * await mem.markForgotten({ kind: 'user', id: userId });
   * ```
   */
  forgotten?: ForgottenLedger | Omit<ForgottenLedgerOptions, 'primary'>;
}

// ---------------------------------------------------------------------------
// remember() options
// ---------------------------------------------------------------------------

/**
 * Options for storing a new memory trace via `Memory.remember()`.
 *
 * The inherited `ExtractionCallOptions` fields (`inputKind`, `turnId`, `role`,
 * `subjectId`, `extraction`) are reserved for the conversational extraction
 * pipeline and have no effect in this release: `remember()` does not read them.
 */
export interface RememberOptions extends ExtractionCallOptions {
  /**
   * `remember()` records this source and its trust policy on a new trace.
   * A trace with no recorded source reads as a user statement.
   */
  sourceType?: MemorySourceType;

  /**
   * Tulving memory type.
   * @example 'episodic' | 'semantic' | 'procedural' | 'prospective'
   */
  type?: string;

  /**
   * Visibility scope of the trace.
   * @example 'thread' | 'user' | 'persona' | 'organization' | 'conversation'
   */
  scope?: string;

  /**
   * Identifier for the scope (e.g. thread ID, user ID). The trace is filed
   * under it, in the `scope_id` column and in its metadata, and a trace of the
   * same text, type and scope counts as its duplicate only under the same
   * scope id. A call that names none files the trace under `''`, whatever its
   * `scope`. Under the `'conversation'` scope it must be a key
   * `conversationScopeKey` built: any other id is refused and nothing is
   * stored.
   */
  scopeId?: string;

  /**
   * Free-form tags for filtering and retrieval.
   * @example ['project:alpha', 'decision']
   */
  tags?: string[];

  /**
   * Named entities extracted from or associated with this trace.
   * @example ['Alice', 'GPT-4o', 'Q3 roadmap']
   */
  entities?: string[];

  /**
   * Manually supplied importance score (0–1).
   * When omitted the encoding engine derives one automatically.
   */
  importance?: number;

  /**
   * The new trace's id, when the caller names it before the write: a write the learning ledger records names its new
   * traces in its `pending` row first. By default, a text the scope already holds returns the trace under its own id.
   */
  id?: string;

  /**
   * The trace's time, in Unix ms: when it was first stored, or when its words were said. Restored corrections and moved
   * legacy traces keep their time, and a souled agent's soul provider files a turn that named its time (`at`) at it. A
   * named time moves no stamp the facade gives a later trace, and a compile whose read began before it leaves the trace
   * for a compile that begins after it. A compile does not wait for a trace of a named time while it is being stored,
   * so its writer names it for the key's next compile (`addRebuildSources`) when the key's watermark is at or past its
   * time. Unset uses the time of the call.
   *
   * @internal
   */
  createdAt?: number;

  /**
   * File a separate trace for an existing text. Legacy moves use this to retain each source id and date.
   *
   * @internal
   */
  keepDuplicates?: boolean;

  /**
   * Extra keys for the trace's stored metadata, merged under the keys the facade sets itself (`scopeId`,
   * `content_hash`, `entities`, `decay`), which win. The rolling-summary sink records `contributorIds` here, and a
   * memory write on a turn with no learner records `turnUserId` (`MemoryTrace.turnUserId`).
   */
  metadata?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Wiki page rows
// ---------------------------------------------------------------------------

/**
 * One wiki page of one conversation scope, as a row of `memory_pages`: what `Memory.readPageRow()` and
 * `Memory.listPageRows()` return.
 */
export interface MemoryPageRow {
  /** The page's id within its scope, e.g. `'concepts/notes'`. */
  pageId: string;
  /** The page as a page file holds it: front matter (`summary`, `updated`, `sources`), then the body. */
  content: string;
  /** The SHA-256 of the page's body, in hex. */
  contentHash: string;
  /** The ids of the page's chunks in `memory_traces`. */
  chunkIds: string[];
  /** When the row was last written, in Unix milliseconds. */
  updatedAt: number;
}

/** One chunk of a wiki page's body, as `Memory.writePageRow()` files it. */
export interface MemoryPageChunk {
  /** The chunk's text. */
  text: string;
  /** The trace type the chunk is stored as. */
  type: 'episodic' | 'semantic';
  /** The entities the chunk's trace names. */
  entities?: readonly string[];
}

// ---------------------------------------------------------------------------
// recall() options
// ---------------------------------------------------------------------------

/**
 * Options for querying memory traces via `Memory.recall()`.
 */
export interface RecallOptions {
  /**
   * Maximum number of traces to return.
   * @default 10
   */
  limit?: number;

  /**
   * Filter by Tulving memory type.
   */
  type?: string;

  /**
   * Filter by visibility scope.
   */
  scope?: string;

  /**
   * Filter by scope ID: equality on the trace's `scope_id` column, never a
   * prefix or a pattern.
   */
  scopeId?: string;

  /**
   * The side of a souled agent's memory to read. `'soul'` leaves out every trace the agent's mind filed, whose stored
   * metadata names the mind as its filer (`filedBy: 'mind'`), and reads every other trace: the ones the soul's own calls
   * filed, and every trace of a store no mind files to. It binds the full-text half and the vector half of the recall
   * alike. Unset: every trace is read, whichever side filed it; a trace the mind filed is found by its words alone, since
   * the facade's vector index holds the facade's own vectors.
   *
   * @throws TypeError from `recall` for any other value.
   */
  filedBy?: 'soul';

  /**
   * Minimum retrieval strength (Ebbinghaus current strength) to include.
   * Traces below this value are considered too weak/forgotten.
   * @default 0
   */
  minStrength?: number;

  /**
   * Only return traces created after this Unix-ms timestamp.
   * Part of the three-date temporal model for time-ranged recall.
   */
  after?: number;

  /**
   * Only return traces created before this Unix-ms timestamp.
   * Part of the three-date temporal model for time-ranged recall.
   */
  before?: number;

  /**
   * Optional shared retrieval policy override.
   * When omitted, recall preserves the current standalone behavior.
   */
  policy?: MemoryRetrievalPolicy;

  /**
   * Only traces that permit every one of these uses (`canUseFor`). The others are left out before the limit counts and
   * record no access.
   * @internal
   */
  usableFor?: readonly TrustCapability[];

  /**
   * The time the recall is made at, in Unix ms: the access it records on each trace it returns (`last_accessed` and
   * the spaced-repetition state) is dated then. A souled agent's soul provider passes the time its turn named. An
   * access before a trace's last access leaves that later time in place, and so does one made at once with a recall at
   * a later time; two recalls of one trace made at once each count. Unset uses the time of the call.
   *
   * @throws TypeError or RangeError from `recall` for a value `CognitiveRetrievalOptions.at` refuses.
   * @internal
   */
  at?: number;
}

// ---------------------------------------------------------------------------
// ingest() options
// ---------------------------------------------------------------------------

/**
 * Options controlling a document-ingestion job launched via `Memory.ingest()`.
 */
export interface IngestOptions {
  /**
   * Whether to recursively scan sub-directories when `source` is a directory.
   * @default false
   */
  recursive?: boolean;

  /**
   * Glob patterns for file types to include.
   * @example ['**\/*.md', '**\/*.pdf']
   */
  include?: string[];

  /**
   * Glob patterns for paths to exclude.
   * @example ['node_modules/**', '**\/*.test.*']
   */
  exclude?: string[];

  /**
   * Format hint for the ingested content.
   * - `'auto'`      – detect from file extension / mime type.
   * - `'obsidian'`  – parse Obsidian wiki-links and front-matter.
   * - `'markdown'`  – treat as plain CommonMark.
   * @default 'auto'
   */
  format?: 'auto' | 'obsidian' | 'markdown';

  /**
   * Callback invoked as each file is processed.
   * Useful for building progress UI.
   * @param processed - number of files completed so far
   * @param total     - total number of files discovered
   * @param current   - path of the file currently being processed
   */
  onProgress?: (processed: number, total: number, current: string) => void;
}

// ---------------------------------------------------------------------------
// ingest() result
// ---------------------------------------------------------------------------

/**
 * Summary of a completed ingestion run returned by `Memory.ingest()`.
 */
export interface IngestResult {
  /**
   * Absolute paths of all files that were successfully ingested.
   */
  succeeded: string[];

  /**
   * Files that could not be ingested, with per-file error messages.
   */
  failed: Array<{ path: string; error: string }>;

  /**
   * Total number of document chunks created and stored.
   */
  chunksCreated: number;

  /**
   * Total number of new memory traces created from the ingested content.
   */
  tracesCreated: number;
}

// ---------------------------------------------------------------------------
// export() options
// ---------------------------------------------------------------------------

/**
 * Options for exporting the memory store via `Memory.export()`.
 */
export interface ExportOptions {
  /**
   * Serialisation format for the export artifact.
   * - `'sqlite'`   – a new SQLite file holding this brain's rows of every portable table.
   * - `'json'`     – one JSON document: the brain's metadata, its traces (forgotten ones included), graph rows,
   *   documents with their chunks and images, and conversations with their messages.
   * - `'markdown'` – a folder of Markdown files, one per active trace, each with YAML front matter.
   * - `'obsidian'` – the Markdown folder, each note's body followed by the trace's tags as `#tags` and a **Related:**
   *   list of `[[wikilinks]]` to the labels its knowledge-graph node links to, each when there are any.
   *
   * When omitted, the output path names the format: a `.json` path is JSON, a `.sqlite` or `.db` path SQLite, and any
   * other path a Markdown folder.
   */
  format?: 'sqlite' | 'json' | 'markdown' | 'obsidian';

  /**
   * Whether a JSON export holds the raw embedding vectors of its traces, knowledge nodes, chunks and images, as
   * base64. They make the file much larger; an import of a file without them stores those rows with no vector. A
   * SQLite export always holds them, and a Markdown or Obsidian export never does.
   * @default false
   */
  includeEmbeddings?: boolean;

  /**
   * Whether a JSON export holds the brain's `conversations` and `messages` rows. The other formats ignore it: a
   * SQLite export holds every portable table, and a Markdown or Obsidian export holds traces alone.
   * @default true
   */
  includeConversations?: boolean;
}

// ---------------------------------------------------------------------------
// export() result
// ---------------------------------------------------------------------------

/**
 * A trace an export left out. Nothing was written for it.
 */
export interface RefusedExportTrace {
  /** The trace's id, as stored. */
  id: string;

  /**
   * The value that was refused: the trace's `scope`, `type` or `id`, which name its folders and its file in a
   * Markdown or Obsidian export; or `path`, the trace's place in the export folder as a whole.
   */
  field: 'scope' | 'type' | 'id' | 'path';

  /**
   * Why: for a scope, type or id, the part of the name rule the value breaks (`PathNameProblem` in
   * `core/utils/pathName`); for a path, `outside` when the path an exporter subclass builds lies outside the export
   * folder, `link` when a folder or file in the trace's place under the export folder is a symbolic link or the
   * file has a second name (a hard link), since the export never writes through a link, `special` when something
   * other than a regular file holds the file's place (a folder, a named pipe, a socket, a device), which the export
   * never writes to or waits on, and `collision` when an older trace's file is the same file: where names differ
   * only in case or Unicode form, which macOS and Windows treat as one name, or where the file system makes two
   * names one file in another way, such as a Windows short name.
   */
  problem: PathNameProblem | 'outside' | 'link' | 'special' | 'collision';
}

/**
 * What `Memory.export()` reports.
 */
export interface ExportResult {
  /**
   * The traces the export left out, each with its id and the reason; its length is how many. A Markdown or
   * Obsidian export names a trace's folders after its scope and type and its file after its id, so it leaves out
   * a trace whose scope, type or id is not a safe file or folder name: an empty one, one that holds a slash, a
   * backslash, a colon, one of `"`, `*`, `<`, `>`, `?` and `|`, or a control character, one that starts with a
   * dot, starts or ends with a space or ends with a dot, or one longer than 200 bytes in UTF-8. It also leaves out
   * a trace whose place under the export folder holds a link, symbolic or hard, or anything but a regular file,
   * and the newer of two traces whose files would be one, where names ignore case or by the file system's own
   * reckoning. Every other trace is written. A JSON or SQLite export writes every trace into its one file and leaves
   * none out.
   */
  refused: RefusedExportTrace[];
}

// ---------------------------------------------------------------------------
// import() options
// ---------------------------------------------------------------------------

/**
 * Options for importing memory data via `Memory.importFrom()`. `Memory.importFromString()` takes `dedup` alone, with
 * the format as its own argument.
 */
export interface ImportOptions {
  /**
   * Source format of the import file.
   * - `'auto'`     – read from the source: a `.json` file is a ChatGPT export when its text holds `"mapping"` and
   *   `"conversation_id"`, and JSON otherwise; a `.sqlite` or `.db` file is SQLite, a `.csv` file CSV, a folder
   *   Markdown (name `'obsidian'` for an Obsidian vault), and any other path JSON.
   * - `'sqlite'`   – one brain's SQLite file, as a `'sqlite'` export writes it.
   * - `'json'`     – one JSON document, as a `'json'` export writes it.
   * - `'markdown'` – a folder of Markdown files: each file whose body is not blank is one trace, its front matter
   *   read into the trace's fields.
   * - `'obsidian'` – an Obsidian vault: the Markdown import, with each note's `#tags` and `[[wikilinks]]` read as the
   *   trace's tags and knowledge-graph edges.
   * - `'chatgpt'`  – ChatGPT's `conversations.json` export: each user message, with the assistant reply that follows
   *   it, is one trace.
   * - `'csv'`      – a CSV file with a header row and a `content` column.
   * @default 'auto'
   */
  format?: 'auto' | 'sqlite' | 'json' | 'markdown' | 'obsidian' | 'chatgpt' | 'csv';

  /**
   * Whether a record is skipped as a duplicate when a trace of the same scope, scope id and user holds its text, or
   * names that text's SHA-256 as `import_hash` or `content_hash`; a Markdown or Obsidian note is also skipped when it
   * is the own note of the trace its front-matter `id` names. A trace of another scope id is not a duplicate, nor is
   * one another user filed: a record's user is its metadata's `turnUserId` (a note's front-matter `turnUserId`), or
   * the session owner's when it names none. A trace the brain forgot counts as any other. A JSON, SQLite or CSV import
   * reads a file's live records before its forgotten ones, so a text the file holds both forgotten and live arrives
   * live. A SQLite import merges a skipped record's tags, and the later creation time, into the trace it matches, and
   * an Obsidian note adds the tags and links that trace lacks. With `false`, no trace record is skipped as a duplicate
   * and nothing is merged into a trace the brain holds.
   * @default true
   */
  dedup?: boolean;
}

// ---------------------------------------------------------------------------
// import() result
// ---------------------------------------------------------------------------

/**
 * Summary of a completed import, as `Memory.importFrom()` and `Memory.importFromString()` return it.
 */
export interface ImportResult {
  /**
   * How many traces the import wrote, and, from a JSON file, its knowledge nodes and edges, documents, chunks,
   * images, conversations and messages too; from a SQLite file, its knowledge nodes and edges too. A JSON file's brain
   * metadata, the knowledge nodes and edge an Obsidian note's wikilink adds, and the `conversations` row of each
   * conversation in a ChatGPT export are written and not counted.
   */
  imported: number;

  /**
   * How many records the import did not write: a duplicate trace (see `ImportOptions.dedup`), a graph, document,
   * chunk, image, conversation or message row the brain holds already, a Markdown or Obsidian note whose body is
   * blank, a CSV row whose `content` is blank, a memory-graph node whose trace the import did not write under its id
   * and an edge that names one, and a row that lacks a field it needs, such as an edge with no source or target.
   */
  skipped: number;

  /**
   * Human-readable messages for the records that failed to import, for an Obsidian note's link or tag the import
   * could not write, for a source that could not be read or parsed, and for a source, or a Markdown or Obsidian note,
   * that the brain's scope-id form refuses (the message names `scope_id_form`).
   */
  errors: string[];
}

// ---------------------------------------------------------------------------
// consolidate() result
// ---------------------------------------------------------------------------

/**
 * Statistics returned after a consolidation cycle completes.
 */
export interface ConsolidationResult {
  /**
   * Number of traces pruned (below strength threshold).
   */
  pruned: number;

  /**
   * Number of trace pairs merged into single traces.
   */
  merged: number;

  /**
   * Number of new insight traces derived from clusters.
   */
  derived: number;

  /**
   * Number of traces compacted (archived to long-term store).
   */
  compacted: number;

  /**
   * Wall-clock time the consolidation cycle took in milliseconds.
   */
  durationMs: number;

  /**
   * Number of personality mutations affected by decay during this cycle.
   *
   * Only populated when a {@link PersonalityMutationStore} is configured
   * on the ConsolidationLoop. This includes both weakened mutations and
   * mutations pruned after falling below the strength threshold.
   * Zero when the store is absent or no mutations were touched.
   * @default 0
   */
  personalityDecayed?: number;
}

// ---------------------------------------------------------------------------
// Memory health report
// ---------------------------------------------------------------------------

/**
 * Snapshot of the memory store's health and usage statistics.
 * Returned by `Memory.health()`.
 */
export interface MemoryHealth {
  /**
   * Total number of traces in the store (active + inactive).
   */
  totalTraces: number;

  /**
   * Number of traces that are currently active (strength > pruneThreshold).
   */
  activeTraces: number;

  /**
   * Mean Ebbinghaus strength across all active traces (0–1).
   */
  avgStrength: number;

  /**
   * Strength of the weakest active trace.
   */
  weakestTraceStrength: number;

  /**
   * Number of nodes in the knowledge graph (0 when `graph` is disabled).
   */
  graphNodes: number;

  /**
   * Number of edges in the knowledge graph (0 when `graph` is disabled).
   */
  graphEdges: number;

  /**
   * ISO 8601 timestamp of the last successful consolidation run.
   * `null` if consolidation has never been run.
   */
  lastConsolidation: string | null;

  /**
   * Trace count broken down by Tulving memory type.
   */
  tracesPerType: Record<string, number>;

  /**
   * Trace count broken down by visibility scope.
   */
  tracesPerScope: Record<string, number>;

  /**
   * Total number of document chunks ingested via `Memory.ingest()`.
   */
  documentsIngested: number;
}

// ---------------------------------------------------------------------------
// Document loading types
// ---------------------------------------------------------------------------

/**
 * Options for the lower-level `Memory.load()` document-parsing primitive.
 */
export interface LoadOptions {
  /**
   * Format hint passed directly to the document parser.
   * @example 'pdf' | 'docx' | 'md' | 'txt'
   */
  format?: string;
}

/**
 * Arbitrary key-value metadata attached to a loaded document.
 * Well-known fields are typed explicitly; any additional fields are allowed.
 */
export interface DocumentMetadata {
  /** Document title extracted from front-matter or PDF info dict. */
  title?: string;

  /** Primary author of the document. */
  author?: string;

  /** Number of pages (PDF/DOCX). */
  pageCount?: number;

  /** Approximate word count of the full document text. */
  wordCount?: number;

  /**
   * ISO 639-1 language code detected in the document.
   * @example 'en' | 'de' | 'fr'
   */
  language?: string;

  /** ISO 8601 creation timestamp. */
  createdAt?: string;

  /** ISO 8601 last-modified timestamp. */
  modifiedAt?: string;

  /** Original file path or URL the document was loaded from. */
  source?: string;

  /** Any additional metadata fields from the source document. */
  [key: string]: unknown;
}

/**
 * A single chunk produced by splitting a document.
 * Used internally and returned in `LoadedDocument.chunks`.
 */
export interface DocumentChunk {
  /**
   * Text content of this chunk after extraction and cleaning.
   */
  content: string;

  /**
   * Zero-based chunk index within the parent document.
   */
  index: number;

  /**
   * Page number this chunk originates from (1-based, PDF/DOCX).
   */
  pageNumber?: number;

  /**
   * Heading or section title that precedes this chunk, if detected.
   */
  heading?: string;

  /**
   * Chunk-level metadata (e.g. bounding box, column number for layout mode).
   */
  metadata?: Record<string, unknown>;

  /**
   * Offset of the chunk's first UTF-16 code unit in the text that was chunked. Set by the `'anchored'` strategy,
   * with `text.slice(start, end) === content`.
   */
  start?: number;

  /**
   * Offset just past the chunk's last UTF-16 code unit in the text that was chunked. Set by the `'anchored'` strategy.
   */
  end?: number;

  /**
   * Whether the chunk begins (`first`) and ends (`last`) where a sentence or a block begins and ends. False on a
   * side where a sentence or a word longer than the chunk size was cut. Set by the `'anchored'` strategy.
   */
  edges?: { first: boolean; last: boolean };
}

/**
 * An image extracted from a document during ingestion.
 */
export interface ExtractedImage {
  /**
   * Raw image bytes (PNG, JPEG, WebP, etc.).
   */
  data: Buffer;

  /**
   * MIME type of `data`.
   * @example 'image/png' | 'image/jpeg'
   */
  mimeType: string;

  /**
   * Auto-generated or OCR-derived caption.
   * Present when a vision LLM is configured and `extractImages: true`.
   */
  caption?: string;

  /**
   * Page number the image appears on (1-based, PDF/DOCX).
   */
  pageNumber?: number;

  /**
   * Dense embedding of the image caption or visual content.
   * Only present when embeddings were computed during extraction.
   */
  embedding?: number[];
}

/**
 * A structured table extracted from a document.
 */
export interface ExtractedTable {
  /**
   * Column header labels, in order.
   */
  headers: string[];

  /**
   * Data rows; each row is an array of cell strings aligned to `headers`.
   */
  rows: string[][];

  /**
   * Optional caption or title for the table.
   */
  caption?: string;

  /**
   * Page number the table appears on (1-based, PDF/DOCX).
   */
  pageNumber?: number;
}

/**
 * The parsed representation of a document returned by `Memory.load()`.
 * Contains full text, optional chunks, and any extracted images/tables.
 */
export interface LoadedDocument {
  /**
   * Full extracted text content of the document.
   */
  content: string;

  /**
   * Document-level metadata (title, author, page count, etc.).
   */
  metadata: DocumentMetadata;

  /**
   * Pre-chunked segments, present when chunking was requested during load.
   */
  chunks?: DocumentChunk[];

  /**
   * Images extracted from the document.
   * Populated only when `IngestionConfig.extractImages` is `true`.
   */
  images?: ExtractedImage[];

  /**
   * Structured tables extracted from the document.
   */
  tables?: ExtractedTable[];

  /**
   * The format that was detected or used to parse the document.
   * @example 'pdf' | 'md' | 'docx' | 'txt'
   */
  format: string;
}
