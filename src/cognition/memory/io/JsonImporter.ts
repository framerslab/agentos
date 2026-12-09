/**
 * @fileoverview JSON importer for AgentOS memory brain.
 *
 * Reads a JSON file produced by `JsonExporter` (or a compatible schema) and
 * merges traces, graph rows, documents, document chunks/images, conversations,
 * messages, the registry of conversation scopes and each subject's wiki pages
 * into a target `Brain`.
 *
 * Trace deduplication is performed inside the trace's scope and scope id by
 * default: a trace there whose text is the record's, or whose metadata names
 * the SHA-256 of that text as `import_hash` or `content_hash`, is the record's
 * duplicate, whichever writer stored it. It can be disabled via
 * `{ dedup: false }` on the importer or `Memory.importFrom`. A trace a release
 * older than `memory_traces.scope_id` wrote holds `''` in that column whatever
 * scope id its metadata names; the import files such traces under that scope
 * id before its first duplicate check (`fillScopeIds`). The import reads the
 * file's live trace records before its forgotten ones (`liveRecordsFirst`), so
 * a text the file holds both forgotten and live arrives live. A trace's
 * memory-graph node comes in with its trace alone, under its trace's id
 * (`memoryGraphNodeImport`): the node of a record merged into another trace is
 * skipped, with the edges that name it.
 *
 * A trace's episodic copy written under another node id than its trace's key
 * (an export from a release older than keyed copies, or a copy whose key the
 * brain's own copy of the trace holds, written under a new id) is filed under
 * the key once the edges are in, with the relations that name it, so a delete
 * by its trace id finds it (`keyTraceCopies`); a copy whose key the brain's own
 * copy holds is deleted. A trace's copy comes in with its trace alone: the copy
 * of a trace the import merges into a trace the brain holds, writes under
 * another id because its id names another trace, or does not write, is
 * skipped, with the edges that name it.
 *
 * The registry of conversation scopes (`scopes`), the wiki pages (`pages`) and
 * the owners of older memory (`legacyOwners`) come in by the rules the SQLite
 * import uses (`importPages.ts`): an owner comes in for an agent the brain
 * records no owner of, and an owner it records is never moved; a scope the
 * brain already registers keeps its own row and compile watermark; a page the
 * brain already holds, by scope and page id, is kept, and the file's chunks of
 * it stay out; any other page comes in with its chunks, written as traces of
 * their own, and its row lists the ids they were written under. A message is
 * never matched as a duplicate of a page chunk of the same text, and one stored
 * under a scope the brain had compiled past its time moves the scope's
 * watermark back to just before it.
 *
 * A Brain a learning layer serves holds its plain `user` and `persona` scope
 * ids in the encoded form (`scopeIdForm.ts`), and its export's `meta` names
 * the record (`scope_id_form`). An export without it is in the plain form, and
 * so is one with it whose `user` and `persona` scope ids, in its traces and
 * its knowledge-graph copies, hold none of `/`, `%` and `:`, since they read
 * the same in both forms: a Brain without the record then stays without it.
 * Into a Brain that holds the record, a plain export's ids are encoded as they
 * are written, each trace's knowledge-graph copy with it. An export with the
 * record goes into a Brain without it, which then gets the record, unless that
 * Brain holds a plain id the record would read as another, in a trace or a
 * copy: then nothing is imported and `errors` names the record. The Brain's
 * form is read in the transaction the import writes in.
 *
 * @module memory/io/JsonImporter
 */

import { sha256 } from '../core/util/crossPlatformCrypto.js';
import { v4 as uuidv4 } from 'uuid';
import type { ImportOptions, ImportResult } from './facade/types.js';
import type { Brain } from '../retrieval/store/Brain.js';
import { base64ToBytes } from './base64.js';
import {
  duplicateTraceCondition,
  duplicateTraceParams,
  importedScopeId,
  importedTurnUserId,
  isForgottenRecord,
  liveRecordsFirst,
  MEMORY_GRAPH_NODE_TYPE,
  memoryGraphNodeImport,
} from './importScope.js';
import { fillScopeIds } from '../retrieval/store/migrations/v2-to-v3.js';
import { keyTraceCopies, storedCopyTraceId } from '../retrieval/store/SqlKnowledgeGraph.js';
import { parseTraceMetadata } from '../retrieval/store/tracePersistence.js';
import {
  conversationPagesOf,
  type ImportedScopeRow,
  mergeImportedLegacyOwners,
  mergeImportedScopesAndPages,
  registeredConversationScopes,
  splitImportedPages,
} from './importPages.js';
import {
  ENCODED_SCOPE_ID_FORM,
  encodedCopyProperties,
  encodePlainScopeId,
  holdsScopeIdsTheFormChanges,
  importScopeIdFormDecision,
  inScopeIdFormTurn,
  SCOPE_ID_FORM_KEY,
  writeScopeIdFormRecord,
} from '../retrieval/store/scopeIdForm.js';

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

/**
 * Expected shape of the JSON file produced by `JsonExporter`.
 * All fields except `traces` are optional so the importer is forgiving of
 * partial exports.
 */
interface BrainExportPayload {
  meta?: Record<string, string>;
  traces: TraceRecord[];
  nodes?: NodeRecord[];
  edges?: EdgeRecord[];
  documents?: DocumentRecord[];
  chunks?: DocumentChunkRecord[];
  images?: DocumentImageRecord[];
  conversations?: ConversationRecord[];
  messages?: MessageRecord[];
  /** The registry of conversation scopes (`memory_scopes` rows). */
  scopes?: unknown[];
  /** Each subject's wiki pages (`memory_pages` rows). */
  pages?: unknown[];
  /** The owner of each agent's older memory (`memory_legacy_owner` rows). */
  legacyOwners?: unknown[];
}

/** Serialised memory trace from the export file. */
interface TraceRecord {
  id?: string;
  type?: string;
  scope?: string;
  content: string;
  embedding?: string | null;   // base64 when present
  strength?: number;
  created_at?: number;
  last_accessed?: number | null;
  retrieval_count?: number;
  tags?: string;
  emotions?: string;
  metadata?: string;
  deleted?: number;
  /** The trace's scope id, in an export of a schema-3 Brain; `metadata.scopeId` holds it too. */
  scope_id?: string;
}

/** Serialised knowledge node. */
interface NodeRecord {
  id?: string;
  type?: string;
  label?: string;
  properties?: string;
  embedding?: string | null;
  confidence?: number;
  source?: string;
  created_at?: number;
}

/** Serialised knowledge edge. */
interface EdgeRecord {
  id?: string;
  source_id?: string;
  target_id?: string;
  type?: string;
  weight?: number;
  bidirectional?: number;
  metadata?: string;
  created_at?: number;
}

/** Serialised document record. */
interface DocumentRecord {
  id?: string;
  path?: string;
  format?: string;
  title?: string | null;
  content_hash?: string;
  chunk_count?: number;
  metadata?: string;
  ingested_at?: number;
}

/** Serialised document chunk record. */
interface DocumentChunkRecord {
  id?: string;
  document_id?: string;
  trace_id?: string | null;
  content?: string;
  chunk_index?: number;
  page_number?: number | null;
  embedding?: string | null;
}

/** Serialised document image record. */
interface DocumentImageRecord {
  id?: string;
  document_id?: string;
  chunk_id?: string | null;
  data?: string;
  mime_type?: string;
  caption?: string | null;
  page_number?: number | null;
  embedding?: string | null;
}

/** Serialised conversation record. */
interface ConversationRecord {
  id?: string;
  title?: string | null;
  created_at?: number;
  updated_at?: number;
  metadata?: string;
}

/** Serialised conversation message record. */
interface MessageRecord {
  id?: string;
  conversation_id?: string;
  role?: string;
  content?: string;
  created_at?: number;
  metadata?: string;
}

interface ImportContext {
  dedup: boolean;
  /**
   * Encode the source's plain user and persona ids as they are written, in each trace and in each trace's
   * knowledge-graph copy (an import into a Brain that holds the encoded form).
   */
  encodePlainIds: boolean;
  traceIds: Map<string, string>;
  /** For each payload trace the import wrote: the id it was written under. */
  writtenTraceIds: Map<string, string>;
  /** The rows the import wrote to `memory_traces`: their scope, scope id, time and tags. */
  storedTraces: Array<{ scope: string; scope_id: string; created_at: number; tags: string }>;
  /** The payload ids of the chunks of the pages that come in: each is written as a trace of its own. */
  pageChunks: ReadonlySet<string>;
  /** The payload's trace ids. */
  sourceTraceIds: Set<string>;
  /** The payload's trace ids the import wrote, or matched as a duplicate, under that same id. */
  filedTraceIds: Set<string>;
  /**
   * The payload ids of the nodes left out, whose edges stay out with them: a trace's copy and a memory-graph node
   * whose trace was not filed under its own id.
   */
  skippedNodeIds: Set<string>;
  nodeIds: Map<string, string>;
  documentIds: Map<string, string>;
  chunkIds: Map<string, string>;
  conversationIds: Map<string, string>;
}

// ---------------------------------------------------------------------------
// JsonImporter
// ---------------------------------------------------------------------------

/**
 * Imports a `JsonExporter`-compatible JSON file into a `Brain`.
 *
 * **Usage:**
 * ```ts
 * const importer = new JsonImporter(brain);
 * const result = await importer.import('/path/to/export.json');
 * console.log(result.imported, result.skipped, result.errors);
 * ```
 */
export class JsonImporter {
  /**
   * @param brain - The target `Brain` to import into.
   */
  constructor(private readonly brain: Brain) {}

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Read and merge a JSON export file into the target brain.
   *
   * Validation:
   * - The file must be valid JSON.
   * - The top-level object must contain a `traces` array.
   *
   * Deduplication:
   * - For `memory_traces`: inside the trace's scope and scope id, a row whose
   *   `content` is the record's, or whose metadata names the SHA-256 of that
   *   text as `import_hash` or `content_hash`, makes the record a duplicate,
   *   and it is skipped; a row of another scope id is not a duplicate.
   * - For `knowledge_nodes`: SHA-256 of `label` + `type`. A memory-graph node
   *   (`type` `memory_graph`) is its trace's node instead: it is written
   *   under its trace's id for a trace the import wrote or matched under that
   *   id, is the duplicate of the node the brain holds under that id, or is
   *   skipped (see `memoryGraphNodeImport`).
   * - For `knowledge_edges`: SHA-256 of `source_id` + `target_id` + `type`. An
   *   edge that names a memory-graph node the import skipped is skipped.
   *
   * @param sourcePath - Absolute path to the JSON file to import.
   * @returns `ImportResult` with counts of imported, skipped, and errored items.
   */
  async import(sourcePath: string, options?: Pick<ImportOptions, 'dedup'>): Promise<ImportResult> {
    const result: ImportResult = { imported: 0, skipped: 0, errors: [] };

    // ---- Load + parse ----
    let raw: string;
    try {
      const fs = await import('node:fs/promises');
      raw = await fs.readFile(sourcePath, 'utf8');
    } catch (err) {
      result.errors.push(`Failed to read file: ${String(err)}`);
      return result;
    }

    return this._importParsed(raw, result, options);
  }

  /**
   * Import a JSON string directly into the target brain without filesystem access.
   *
   * @param jsonContent - The JSON string to parse and import.
   * @returns `ImportResult` with counts of imported, skipped, and errored items.
   */
  async importFromString(
    jsonContent: string,
    options?: Pick<ImportOptions, 'dedup'>,
  ): Promise<ImportResult> {
    const result: ImportResult = { imported: 0, skipped: 0, errors: [] };
    return this._importParsed(jsonContent, result, options);
  }

  /**
   * Parse a raw JSON string and import its contents into the brain.
   *
   * @param raw    - The raw JSON string to parse.
   * @param result - Mutable `ImportResult` to accumulate counts.
   * @returns The populated `ImportResult`.
   */
  private async _importParsed(
    raw: string,
    result: ImportResult,
    options?: Pick<ImportOptions, 'dedup'>,
  ): Promise<ImportResult> {
    let payload: BrainExportPayload;
    try {
      payload = JSON.parse(raw) as BrainExportPayload;
    } catch (err) {
      result.errors.push(`Invalid JSON: ${String(err)}`);
      return result;
    }

    if (!Array.isArray(payload.traces)) {
      result.errors.push('Invalid export format: missing top-level "traces" array.');
      return result;
    }

    // The source's form comes from its own record. A source whose user and persona scope ids read the same in both forms
    // is taken as a plain one, so a Brain without the record keeps its plain form.
    const sourceEncoded =
      payload.meta?.[SCOPE_ID_FORM_KEY] === ENCODED_SCOPE_ID_FORM &&
      holdsScopeIdsTheFormChanges(payload.traces, Array.isArray(payload.nodes) ? payload.nodes : []);

    // ---- Import in a single transaction for atomicity ----
    const context: ImportContext = {
      dedup: options?.dedup ?? true,
      encodePlainIds: false,
      traceIds: new Map<string, string>(),
      writtenTraceIds: new Map<string, string>(),
      storedTraces: [],
      pageChunks: new Set<string>(),
      sourceTraceIds: new Set<string>(),
      filedTraceIds: new Set<string>(),
      skippedNodeIds: new Set<string>(),
      nodeIds: new Map<string, string>(),
      documentIds: new Map<string, string>(),
      chunkIds: new Map<string, string>(),
      conversationIds: new Map<string, string>(),
    };

    // In the turn a deletion reads and deletes scope ids in, on SQLite: the import may write the form record.
    await inScopeIdFormTurn(this.brain.adapter, () => this.brain.transaction(async (trx) => {
      // The target's form is read in the transaction the import writes in, so a re-file or another import that commits
      // first is followed (on Postgres the import waits for the brain's form lock).
      const decision = await importScopeIdFormDecision(trx, this.brain, { encoded: sourceEncoded });
      if (decision.action === 'refuse') {
        result.errors.push(`${SCOPE_ID_FORM_KEY}: ${decision.reason}`);
        return;
      }
      context.encodePlainIds = decision.action === 'encode';
      await this._importMeta(trx, payload.meta);
      if (decision.action === 'record') await writeScopeIdFormRecord(trx, this.brain);
      // A trace an older release wrote holds scope_id '': filed under its scope id first, it is found there.
      if (context.dedup) await fillScopeIds(trx, this.brain.brainId, this.brain.tables);
      // A page this brain already holds is kept: the file's page of that scope and id is left out, its chunks with it.
      // The chunks of a page that comes in are written as traces of their own.
      const brainId = this.brain.brainId;
      const split = await splitImportedPages(trx, brainId, conversationPagesOf(Array.isArray(payload.pages) ? payload.pages : []), this.brain.tables);
      result.skipped += split.kept;
      context.pageChunks = split.chunksIn;
      // The scopes this brain registered before the import: a message stored under one of them older than its compile
      // is read by its next compile.
      const held = await registeredConversationScopes(trx, brainId, this.brain.tables);
      const traces =
        split.chunksLeftOut.size > 0
          ? payload.traces.filter((t) => !(t !== null && typeof t === 'object' && typeof t.id === 'string' && split.chunksLeftOut.has(t.id)))
          : payload.traces;
      await this._importTraces(trx, traces, result, context);
      result.imported += await mergeImportedScopesAndPages(
        trx,
        brainId,
        {
          held,
          scopes: (Array.isArray(payload.scopes) ? payload.scopes : []) as ImportedScopeRow[],
          pages: split.pagesIn,
          written: context.writtenTraceIds,
          resolved: context.traceIds,
          stored: context.storedTraces,
        },
        result.errors,
        this.brain.tables,
      );
      // The owner of each agent's older memory, where this brain records none: an owner it records is never moved.
      await mergeImportedLegacyOwners(
        trx,
        brainId,
        Array.isArray(payload.legacyOwners) ? payload.legacyOwners : [],
        result.errors,
        this.brain.tables,
      );
      const memoryNodes = await this._importNodes(trx, payload.nodes ?? [], result, context);
      await this._importEdges(trx, payload.edges ?? [], result, context);
      // A trace's copy is found by its trace's key: one written under another node id gets the key here.
      if (memoryNodes > 0) await keyTraceCopies(trx, this.brain.brainId, undefined, this.brain.tables);
      await this._importDocuments(trx, payload.documents ?? [], result, context);
      await this._importChunks(trx, payload.chunks ?? [], result, context);
      await this._importImages(trx, payload.images ?? [], result, context);
      await this._importConversations(trx, payload.conversations ?? [], result, context);
      await this._importMessages(trx, payload.messages ?? [], result, context);
    }));

    return result;
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Compute a SHA-256 hex digest of arbitrary string content.
   * Used as a stable dedup key across import operations.
   *
   * @param content - The string to hash.
   * @returns 64-character lowercase hex string.
   */
  private async _sha256(content: string): Promise<string> {
    return sha256(content);
  }

  /**
   * Restore brain metadata keys from the export payload.
   *
   * `exported_at` is export-specific and intentionally ignored on import. The
   * scope-id form record (`scope_id_form`) is the handshake's to write: it is
   * written only where the target can take the source's form.
   */
  private async _importMeta(
    trx: { run: Brain['run'] },
    meta?: Record<string, string>,
  ): Promise<void> {
    if (!meta) return;
    const { dialect } = this.brain.features;
    const upsertSql = dialect.insertOrReplace(
      this.brain.tables.brain_meta,
      ['brain_id', 'key', 'value'],
      ['?', '?', '?'],
      'brain_id, key',
    );

    for (const [key, value] of Object.entries(meta)) {
      if (key === 'exported_at' || key === SCOPE_ID_FORM_KEY) continue;
      await trx.run(upsertSql, [this.brain.brainId, key, value]);
    }
  }

  /**
   * Import memory trace records into `memory_traces`.
   *
   * Each trace is filed under its scope and scope id (see `importedScopeId`)
   * and deduplicated inside them and its user (see `duplicateTraceCondition`):
   * if a trace of the same scope, scope id and user holds the record's text, or
   * names its hash, the record is skipped and its id maps to that trace's. The
   * live records are read before the forgotten ones (see `liveRecordsFirst`),
   * so of two records of one text, the forgotten one is the duplicate of the
   * live one, never the reverse.
   *
   * @param trx    - Transactional storage adapter.
   * @param traces - Array of serialised trace objects from the export.
   * @param result - Mutable `ImportResult` to accumulate counts.
   */
  private async _importTraces(
    trx: { run: Brain['run']; get: Brain['get']; all: Brain['all'] },
    traces: TraceRecord[],
    result: ImportResult,
    context: ImportContext,
  ): Promise<void> {
    const brainId = this.brain.brainId;
    // A chunk of a wiki page is its page's: a message of the same text is not one with it, or the page's next rewrite,
    // which deletes its chunks, would take what a person said. The tags are a JSON array in text, tested below.
    const checkSql = `SELECT id, tags FROM ${this.brain.tables.memory_traces}
       WHERE brain_id = ? AND scope = ? AND scope_id = ?
         AND ${duplicateTraceCondition(this.brain)}
       LIMIT 50 OFFSET ?`;
    const isPageChunk = (tags: string): boolean => {
      try {
        const parsed: unknown = JSON.parse(tags);
        return Array.isArray(parsed) && parsed.includes('wiki');
      } catch {
        return false;
      }
    };

    const insertSql = `INSERT INTO ${this.brain.tables.memory_traces}
         (brain_id, id, type, scope, content, embedding, strength, created_at, last_accessed,
          retrieval_count, tags, emotions, metadata, deleted, scope_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

    for (const t of liveRecordsFirst(traces, isForgottenRecord)) {
      try {
        // A record that is not an object fails here, as an error of its own.
        if (t.id) context.sourceTraceIds.add(t.id);
        const hash = await this._sha256(t.content);
        const sourceId = t.id;
        const scope = t.scope ?? 'user';

        // The metadata names the scope id, so it is read before the dedup check. Metadata that is not a JSON object
        // (malformed text, an array, null) starts fresh: the object stored names the scope id and the import hash.
        const meta = parseTraceMetadata(t.metadata);
        let scopeId = importedScopeId(meta, t.scope_id);
        if (context.encodePlainIds) {
          scopeId = encodePlainScopeId(scope, scopeId);
          if (scopeId !== '') meta.scopeId = scopeId;
        }

        // A chunk of a page that comes in is a row of its own: merged into a trace the brain holds, the page would list
        // a trace that is not its chunk, and its next rewrite would delete it.
        if (context.dedup && !(sourceId && context.pageChunks.has(sourceId))) {
          // Read 50 candidates at a time until one that is not a page chunk is found: any number of chunks of the same
          // text can come first.
          let existing: { id: string; tags: string } | undefined;
          for (let offset = 0; ; offset += 50) {
            const candidates = await trx.all<{ id: string; tags: string }>(checkSql, [
              brainId,
              scope,
              scopeId,
              ...duplicateTraceParams(hash, t.content, importedTurnUserId(meta)),
              offset,
            ]);
            existing = candidates.find((candidate) => !isPageChunk(candidate.tags));
            if (existing || candidates.length < 50) break;
          }
          if (existing) {
            if (sourceId) context.traceIds.set(sourceId, existing.id);
            if (sourceId && existing.id === sourceId) context.filedTraceIds.add(sourceId);
            result.skipped++;
            continue;
          }
        }

        // Merge import_hash into the metadata JSON so future imports can dedup.
        meta['import_hash'] = hash;

        // Decode embedding if present.
        let embeddingBuf: Uint8Array | null = null;
        if (typeof t.embedding === 'string') {
          embeddingBuf = base64ToBytes(t.embedding);
        }

        const id = await this._resolveUniqueId(
          trx,
          this.brain.tables.memory_traces,
          sourceId ?? `mt_${uuidv4()}`,
          'mt_',
        );
        const createdAt = t.created_at ?? Date.now();
        const tags = t.tags ?? '[]';

        await trx.run(insertSql, [
          brainId,
          id,
          t.type ?? 'episodic',
          scope,
          t.content,
          embeddingBuf,
          t.strength ?? 1.0,
          createdAt,
          t.last_accessed ?? null,
          t.retrieval_count ?? 0,
          tags,
          t.emotions ?? '{}',
          JSON.stringify(meta),
          t.deleted ?? 0,
          scopeId,
        ]);

        if (sourceId) context.traceIds.set(sourceId, id);
        if (sourceId) context.writtenTraceIds.set(sourceId, id);
        if (sourceId && id === sourceId) context.filedTraceIds.add(sourceId);
        context.storedTraces.push({ scope, scope_id: scopeId, created_at: createdAt, tags });
        result.imported++;
      } catch (err) {
        result.errors.push(`Trace import error: ${String(err)}`);
      }
    }
  }

  /**
   * Import knowledge node records into `knowledge_nodes`.
   *
   * Dedup key: SHA-256 of `label` concatenated with `type`. The copy of a
   * payload trace the import did not file under its own id is skipped: it
   * would name a trace the brain does not hold under that id. A memory-graph
   * node comes in with its trace alone, under its trace's id (see
   * `_importMemoryGraphNode`).
   *
   * @param trx    - Transactional storage adapter.
   * @param nodes  - Array of serialised node objects.
   * @param result - Mutable `ImportResult` to accumulate counts.
   * @returns How many of the nodes it wrote are of type `memory`.
   */
  private async _importNodes(
    trx: { run: Brain['run']; get: Brain['get'] },
    nodes: NodeRecord[],
    result: ImportResult,
    context: ImportContext,
  ): Promise<number> {
    let memoryNodes = 0;
    const { dialect } = this.brain.features;
    const brainId = this.brain.brainId;
    const checkSql = `SELECT id FROM ${this.brain.tables.knowledge_nodes} WHERE brain_id = ? AND ${dialect.jsonExtract('properties', '$.import_hash')} = ? LIMIT 1`;

    const insertSql = dialect.insertOrIgnore(
      this.brain.tables.knowledge_nodes,
      ['brain_id', 'id', 'type', 'label', 'properties', 'embedding', 'confidence', 'source', 'created_at'],
      ['?', '?', '?', '?', '?', '?', '?', '?', '?'],
    );

    for (const n of nodes) {
      try {
        if (n.type === MEMORY_GRAPH_NODE_TYPE) {
          await this._importMemoryGraphNode(trx, n, result, context, insertSql);
          continue;
        }

        // A trace's copy comes in with its trace alone.
        const copied = n.type === 'memory' ? storedCopyTraceId(n.properties) : undefined;
        if (copied !== undefined && context.sourceTraceIds.has(copied) && !context.filedTraceIds.has(copied)) {
          if (n.id) context.skippedNodeIds.add(n.id);
          result.skipped++;
          continue;
        }

        const hash = await this._sha256(`${n.label ?? ''}::${n.type ?? ''}`);
        const sourceId = n.id;
        const existing = await trx.get<{ id: string }>(checkSql, [brainId, hash]);
        if (existing) {
          if (sourceId) context.nodeIds.set(sourceId, existing.id);
          result.skipped++;
          continue;
        }

        // Properties that are not a JSON object (malformed text, an array, null) start fresh and keep the import hash.
        // A trace's copy is filed under its trace's scope id, encoded with it.
        const props = parseTraceMetadata(
          context.encodePlainIds && n.type === 'memory' && typeof n.properties === 'string'
            ? encodedCopyProperties(n.properties)
            : n.properties,
        );
        props['import_hash'] = hash;

        let embeddingBuf: Uint8Array | null = null;
        if (typeof n.embedding === 'string') {
          embeddingBuf = base64ToBytes(n.embedding);
        }

        const id = await this._resolveUniqueId(
          trx,
          this.brain.tables.knowledge_nodes,
          sourceId ?? `kn_${uuidv4()}`,
          'kn_',
        );

        await trx.run(insertSql, [
          brainId,
          id,
          n.type ?? 'concept',
          n.label ?? '',
          JSON.stringify(props),
          embeddingBuf,
          n.confidence ?? 1.0,
          n.source ?? '{}',
          n.created_at ?? Date.now(),
        ]);

        if (sourceId) context.nodeIds.set(sourceId, id);
        if (n.type === 'memory') memoryNodes++;
        result.imported++;
      } catch (err) {
        result.errors.push(`Node import error: ${String(err)}`);
      }
    }
    return memoryNodes;
  }

  /**
   * Import a memory-graph node record (`type` `memory_graph`), the node of the
   * trace whose id it carries. It comes in with its trace alone and under that
   * id (see `memoryGraphNodeImport`): written under that id, the duplicate of
   * the node the brain holds under it, whose id the record's edges then name,
   * or skipped, and then the edges that name it are skipped too.
   *
   * @param trx       - Transactional storage adapter.
   * @param n         - The node record.
   * @param result    - Mutable `ImportResult` to accumulate counts.
   * @param context   - The import's id maps and the payload's trace ids.
   * @param insertSql - The statement that inserts a knowledge node.
   */
  private async _importMemoryGraphNode(
    trx: { run: Brain['run']; get: Brain['get'] },
    n: NodeRecord,
    result: ImportResult,
    context: ImportContext,
    insertSql: string,
  ): Promise<void> {
    const take = await memoryGraphNodeImport(
      trx,
      this.brain.brainId,
      n.id,
      (traceId) => context.sourceTraceIds.has(traceId) && !context.filedTraceIds.has(traceId),
      this.brain.tables,
    );
    if (take.action === 'skip') {
      if (n.id !== undefined) context.skippedNodeIds.add(n.id);
      result.skipped++;
      return;
    }
    if (take.action === 'duplicate') {
      context.nodeIds.set(take.id, take.id);
      result.skipped++;
      return;
    }

    // Properties that are not a JSON object (malformed text, an array, null) start fresh and keep the import hash.
    const props = parseTraceMetadata(n.properties);
    props['import_hash'] = await this._sha256(`${n.label ?? ''}::${MEMORY_GRAPH_NODE_TYPE}`);
    const embeddingBuf = typeof n.embedding === 'string' ? base64ToBytes(n.embedding) : null;

    await trx.run(insertSql, [
      this.brain.brainId,
      take.id,
      MEMORY_GRAPH_NODE_TYPE,
      n.label ?? take.id,
      JSON.stringify(props),
      embeddingBuf,
      n.confidence ?? 1.0,
      n.source ?? '{}',
      n.created_at ?? Date.now(),
    ]);

    context.nodeIds.set(take.id, take.id);
    result.imported++;
  }

  /**
   * Import knowledge edge records into `knowledge_edges`.
   *
   * Dedup key: SHA-256 of `source_id + target_id + type`.
   * Edges referencing non-existent nodes are silently skipped (FK constraint),
   * and an edge that names a copy or a memory-graph node the node import
   * skipped is skipped.
   *
   * @param trx    - Transactional storage adapter.
   * @param edges  - Array of serialised edge objects.
   * @param result - Mutable `ImportResult` to accumulate counts.
   */
  private async _importEdges(
    trx: { run: Brain['run']; get: Brain['get'] },
    edges: EdgeRecord[],
    result: ImportResult,
    context: ImportContext,
  ): Promise<void> {
    const { dialect } = this.brain.features;
    const brainId = this.brain.brainId;
    const checkSql = `SELECT id FROM ${this.brain.tables.knowledge_edges} WHERE brain_id = ? AND ${dialect.jsonExtract('metadata', '$.import_hash')} = ? LIMIT 1`;

    const insertSql = dialect.insertOrIgnore(
      this.brain.tables.knowledge_edges,
      ['brain_id', 'id', 'source_id', 'target_id', 'type', 'weight', 'bidirectional', 'metadata', 'created_at'],
      ['?', '?', '?', '?', '?', '?', '?', '?', '?'],
    );

    for (const e of edges) {
      try {
        if (
          (e.source_id !== undefined && context.skippedNodeIds.has(e.source_id)) ||
          (e.target_id !== undefined && context.skippedNodeIds.has(e.target_id))
        ) {
          result.skipped++;
          continue;
        }

        const sourceId = e.source_id ? (context.nodeIds.get(e.source_id) ?? e.source_id) : null;
        const targetId = e.target_id ? (context.nodeIds.get(e.target_id) ?? e.target_id) : null;
        if (!sourceId || !targetId) {
          result.skipped++;
          continue;
        }

        const hash = await this._sha256(`${sourceId}::${targetId}::${e.type ?? ''}`);
        const existing = await trx.get<{ id: string }>(checkSql, [brainId, hash]);
        if (existing) {
          result.skipped++;
          continue;
        }

        // Metadata that is not a JSON object (malformed text, an array, null) starts fresh, so the import hash is kept.
        const meta = parseTraceMetadata(e.metadata);
        meta['import_hash'] = hash;

        await trx.run(insertSql, [
          brainId,
          await this._resolveUniqueId(
            trx,
            this.brain.tables.knowledge_edges,
            e.id ?? `ke_${uuidv4()}`,
            'ke_',
          ),
          sourceId,
          targetId,
          e.type ?? 'related_to',
          e.weight ?? 1.0,
          e.bidirectional ?? 0,
          JSON.stringify(meta),
          e.created_at ?? Date.now(),
        ]);

        result.imported++;
      } catch (err) {
        // FK constraint violation (referenced node doesn't exist) is common
        // when importing partial exports — log but don't fail.
        result.errors.push(`Edge import error: ${String(err)}`);
      }
    }
  }

  /**
   * Import document registry rows.
   *
   * Documents are deduplicated by their exported `id`.
   */
  private async _importDocuments(
    trx: { run: Brain['run']; get: Brain['get'] },
    documents: DocumentRecord[],
    result: ImportResult,
    context: ImportContext,
  ): Promise<void> {
    const { dialect } = this.brain.features;
    const brainId = this.brain.brainId;
    const checkSql = `SELECT id FROM ${this.brain.tables.documents} WHERE brain_id = ? AND id = ? LIMIT 1`;
    const upsertSql = dialect.insertOrReplace(
      this.brain.tables.documents,
      ['brain_id', 'id', 'path', 'format', 'title', 'content_hash', 'chunk_count', 'metadata', 'ingested_at'],
      ['?', '?', '?', '?', '?', '?', '?', '?', '?'],
      'brain_id, id',
    );

    for (const doc of documents) {
      try {
        const sourceId = doc.id;
        const id = sourceId ?? `doc_${uuidv4()}`;
        const existing = await trx.get<{ id: string }>(checkSql, [brainId, id]);
        if (existing) {
          if (sourceId) context.documentIds.set(sourceId, existing.id);
          result.skipped++;
          continue;
        }

        await trx.run(upsertSql, [
          brainId,
          id,
          doc.path ?? '',
          doc.format ?? 'unknown',
          doc.title ?? null,
          doc.content_hash ?? '',
          doc.chunk_count ?? 0,
          doc.metadata ?? '{}',
          doc.ingested_at ?? Date.now(),
        ]);
        if (sourceId) context.documentIds.set(sourceId, id);
        result.imported++;
      } catch (err) {
        result.errors.push(`Document import error: ${String(err)}`);
      }
    }
  }

  /**
   * Import document chunk rows.
   */
  private async _importChunks(
    trx: { run: Brain['run']; get: Brain['get'] },
    chunks: DocumentChunkRecord[],
    result: ImportResult,
    context: ImportContext,
  ): Promise<void> {
    const brainId = this.brain.brainId;
    const checkSql = `SELECT id FROM ${this.brain.tables.document_chunks} WHERE brain_id = ? AND id = ? LIMIT 1`;
    const insertSql = `INSERT INTO ${this.brain.tables.document_chunks}
         (brain_id, id, document_id, trace_id, content, chunk_index, page_number, embedding)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

    for (const chunk of chunks) {
      try {
        const sourceId = chunk.id;
        const id = sourceId ?? `chunk_${uuidv4()}`;
        const existing = await trx.get<{ id: string }>(checkSql, [brainId, id]);
        if (existing) {
          if (sourceId) context.chunkIds.set(sourceId, existing.id);
          result.skipped++;
          continue;
        }

        const documentId = chunk.document_id
          ? (context.documentIds.get(chunk.document_id) ?? chunk.document_id)
          : null;
        if (!documentId || !chunk.content) {
          result.skipped++;
          continue;
        }

        const traceId = chunk.trace_id
          ? (context.traceIds.get(chunk.trace_id) ?? chunk.trace_id)
          : null;

        const embedding = typeof chunk.embedding === 'string'
          ? base64ToBytes(chunk.embedding)
          : null;

        await trx.run(insertSql, [
          brainId,
          id,
          documentId,
          traceId,
          chunk.content,
          chunk.chunk_index ?? 0,
          chunk.page_number ?? null,
          embedding,
        ]);

        if (sourceId) context.chunkIds.set(sourceId, id);
        result.imported++;
      } catch (err) {
        result.errors.push(`Chunk import error: ${String(err)}`);
      }
    }
  }

  /**
   * Import document image rows.
   */
  private async _importImages(
    trx: { run: Brain['run']; get: Brain['get'] },
    images: DocumentImageRecord[],
    result: ImportResult,
    context: ImportContext,
  ): Promise<void> {
    const brainId = this.brain.brainId;
    const checkSql = `SELECT id FROM ${this.brain.tables.document_images} WHERE brain_id = ? AND id = ? LIMIT 1`;
    const insertSql = `INSERT INTO ${this.brain.tables.document_images}
         (brain_id, id, document_id, chunk_id, data, mime_type, caption, page_number, embedding)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;

    for (const image of images) {
      try {
        const id = image.id ?? `img_${uuidv4()}`;
        const existing = await trx.get<{ id: string }>(checkSql, [brainId, id]);
        if (existing) {
          result.skipped++;
          continue;
        }

        const documentId = image.document_id
          ? (context.documentIds.get(image.document_id) ?? image.document_id)
          : null;
        if (!documentId || !image.data || !image.mime_type) {
          result.skipped++;
          continue;
        }

        const chunkId = image.chunk_id
          ? (context.chunkIds.get(image.chunk_id) ?? image.chunk_id)
          : null;
        const data = base64ToBytes(image.data);
        const embedding = typeof image.embedding === 'string'
          ? base64ToBytes(image.embedding)
          : null;

        await trx.run(insertSql, [
          brainId,
          id,
          documentId,
          chunkId,
          data,
          image.mime_type,
          image.caption ?? null,
          image.page_number ?? null,
          embedding,
        ]);

        result.imported++;
      } catch (err) {
        result.errors.push(`Image import error: ${String(err)}`);
      }
    }
  }

  /**
   * Import conversation session rows.
   *
   * Conversation session rows are imported before messages so message foreign
   * keys can be remapped safely when IDs collide or sessions already exist.
   */
  private async _importConversations(
    trx: { run: Brain['run']; get: Brain['get'] },
    conversations: ConversationRecord[],
    result: ImportResult,
    context: ImportContext,
  ): Promise<void> {
    const { dialect } = this.brain.features;
    const brainId = this.brain.brainId;
    const checkSql = `SELECT id FROM ${this.brain.tables.conversations} WHERE brain_id = ? AND id = ? LIMIT 1`;
    const upsertSql = dialect.insertOrReplace(
      this.brain.tables.conversations,
      ['brain_id', 'id', 'title', 'created_at', 'updated_at', 'metadata'],
      ['?', '?', '?', '?', '?', '?'],
      'brain_id, id',
    );

    for (const convo of conversations) {
      try {
        const sourceId = convo.id;
        const id = sourceId ?? `conv_${uuidv4()}`;
        const existing = await trx.get<{ id: string }>(checkSql, [brainId, id]);
        if (existing) {
          if (sourceId) context.conversationIds.set(sourceId, existing.id);
          result.skipped++;
          continue;
        }

        const createdAt = convo.created_at ?? Date.now();
        await trx.run(upsertSql, [
          brainId,
          id,
          convo.title ?? null,
          createdAt,
          convo.updated_at ?? createdAt,
          convo.metadata ?? '{}',
        ]);
        if (sourceId) context.conversationIds.set(sourceId, id);
        result.imported++;
      } catch (err) {
        result.errors.push(`Conversation import error: ${String(err)}`);
      }
    }
  }

  /**
   * Import conversation message rows.
   */
  private async _importMessages(
    trx: { run: Brain['run']; get: Brain['get'] },
    messages: MessageRecord[],
    result: ImportResult,
    context: ImportContext,
  ): Promise<void> {
    const brainId = this.brain.brainId;
    const checkSql = `SELECT id FROM ${this.brain.tables.messages} WHERE brain_id = ? AND id = ? LIMIT 1`;
    const insertSql = `INSERT INTO ${this.brain.tables.messages}
         (brain_id, id, conversation_id, role, content, created_at, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?)`;

    for (const message of messages) {
      try {
        const id = message.id ?? `msg_${uuidv4()}`;
        const existing = await trx.get<{ id: string }>(checkSql, [brainId, id]);
        if (existing) {
          result.skipped++;
          continue;
        }

        const conversationId = message.conversation_id
          ? (context.conversationIds.get(message.conversation_id) ?? message.conversation_id)
          : null;
        if (!conversationId || !message.role || !message.content) {
          result.skipped++;
          continue;
        }

        await trx.run(insertSql, [
          brainId,
          id,
          conversationId,
          message.role,
          message.content,
          message.created_at ?? Date.now(),
          message.metadata ?? '{}',
        ]);

        result.imported++;
      } catch (err) {
        result.errors.push(`Message import error: ${String(err)}`);
      }
    }
  }

  private async _resolveUniqueId(
    trx: { get: Brain['get'] },
    table: string,
    preferredId: string,
    prefix: string,
  ): Promise<string> {
    const existing = await trx.get<{ id: string }>(
      `SELECT id FROM ${table} WHERE brain_id = ? AND id = ? LIMIT 1`,
      [this.brain.brainId, preferredId],
    );
    return existing ? `${prefix}${uuidv4()}` : preferredId;
  }
}
