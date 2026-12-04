/**
 * @fileoverview MemorySearchTool — lets an agent search its own memory traces
 * using FTS5 full-text search.
 *
 * The tool queries the `memory_traces_fts` FTS5 virtual table (backed by the
 * `memory_traces` content table) and joins back to `memory_traces` for
 * metadata fields (type, scope, strength, tags). Optional `type` and `scope`
 * filters narrow the result set via SQL WHERE clauses applied to the join.
 *
 * FTS5 matching uses the Porter-stemmed tokenizer configured at DDL time, so
 * queries like `"retrieve"` will also match `"retrieval"`, `"retrieved"`, etc.
 *
 * @module memory/tools/MemorySearchTool
 */

import type {
  ITool,
  ToolExecutionResult,
  ToolExecutionContext,
  JSONSchemaObject,
} from '../../../../core/tools/ITool.js';
import type { Brain } from '../../retrieval/store/Brain.js';
import { bindingsFor, buildNaturalLanguageFtsQuery } from '../../retrieval/store/tracePersistence.js';
import { namesScopeId } from '../../retrieval/store/migrations/v2-to-v3.js';
import { memoryToolTurnOf, resolveMemoryToolScopeId } from './scopeContext.js';
import { CONVERSATION_SCOPE } from '../../retrieval/store/conversationScopeKey.js';

/**
 * Whether a full-text query failed as SQLite rejected it: better-sqlite3 marks the error with the
 * `SQLITE_ERROR` code, while sql.js throws an Error that carries only the message, FTS4's
 * "malformed MATCH expression" or FTS5's "fts5: syntax error".
 */
function isFtsQueryError(error: unknown): boolean {
  if ((error as { code?: unknown } | null)?.code === 'SQLITE_ERROR') return true;
  const message = error instanceof Error ? error.message : String(error);
  return /malformed MATCH expression|fts5: syntax error/i.test(message);
}

// ---------------------------------------------------------------------------
// Internal row types
// ---------------------------------------------------------------------------

/** Raw row shape returned by the FTS5 + memory_traces JOIN query. */
interface SearchRow {
  id: string;
  content: string;
  type: string;
  scope: string;
  strength: number;
  tags: string;
}

// ---------------------------------------------------------------------------
// Input / Output types
// ---------------------------------------------------------------------------

/**
 * Input arguments for {@link MemorySearchTool}.
 *
 * @property query - The full-text search query string. Supports FTS5 syntax
 *                   (phrase queries in quotes, boolean operators, prefix matching).
 * @property type  - Optional filter: only return traces of this Tulving memory type.
 * @property scope - Optional filter: only return traces with this visibility scope.
 * @property limit - Maximum number of results to return. Defaults to 10.
 */
export interface MemorySearchInput extends Record<string, any> {
  query: string;
  type?: string;
  scope?: string;
  limit?: number;
}

/**
 * A single result item in the {@link MemorySearchOutput} results array.
 *
 * @property id       - Trace ID.
 * @property content  - Full text content of the trace.
 * @property type     - Tulving memory type.
 * @property scope    - Visibility scope.
 * @property strength - Current Ebbinghaus encoding strength (0–1).
 * @property tags     - Array of tag strings.
 */
export interface MemorySearchResult {
  id: string;
  content: string;
  type: string;
  scope: string;
  strength: number;
  tags: string[];
}

/**
 * Output returned by {@link MemorySearchTool} on success.
 *
 * @property results - Array of matching memory traces ordered by FTS5 relevance (BM25).
 */
export interface MemorySearchOutput {
  results: MemorySearchResult[];
}

// ---------------------------------------------------------------------------
// MemorySearchTool
// ---------------------------------------------------------------------------

/**
 * ITool implementation that searches the agent's memory traces using FTS5.
 *
 * **Usage:**
 * ```ts
 * const tool = new MemorySearchTool(brain);
 * const result = await tool.execute(
 *   { query: 'dark mode preference', scope: 'user', limit: 5 },
 *   context,
 * );
 * // result.output.results → [{ id, content, type, scope, strength, tags }, ...]
 * ```
 */
export class MemorySearchTool implements ITool<MemorySearchInput, MemorySearchOutput> {
  /** Globally unique tool identifier. */
  readonly id = 'memory-search-v1';

  /** LLM-facing tool name. */
  readonly name = 'memory_search';

  /** Human-readable display name. */
  readonly displayName = 'Search Memory';

  /** LLM-facing description. */
  readonly description =
    'Search memory traces using full-text search (FTS5 with Porter stemming). ' +
    'Supports FTS5 query syntax: phrase queries in quotes, AND/OR operators, prefix matching (e.g. "retriev*"). ' +
    'Filter by type (episodic/semantic/procedural/prospective) or scope (thread/user/persona/organization).';

  /** Logical category for discovery and grouping. */
  readonly category = 'memory';

  /** This tool only reads from the database — no side effects. */
  readonly hasSideEffects = false;

  /** JSON schema for input validation and LLM tool-call construction. */
  readonly inputSchema: JSONSchemaObject = {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description:
          'Full-text search query string. Supports FTS5 syntax: phrases in quotes, boolean operators, prefix matching.',
      },
      type: {
        type: 'string',
        enum: ['episodic', 'semantic', 'procedural', 'prospective', 'relational'],
        description: 'Optional filter: only return traces of this memory type.',
      },
      scope: {
        type: 'string',
        enum: ['thread', 'user', 'persona', 'organization'],
        description: 'Optional filter: only return traces with this scope.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 100,
        description: 'Maximum number of results to return. Defaults to 10.',
      },
    },
    required: ['query'],
  };

  /**
   * @param brain - The agent's shared SQLite brain database connection.
   */
  constructor(private readonly brain: Brain) {}

  // ---------------------------------------------------------------------------
  // execute
  // ---------------------------------------------------------------------------

  /**
   * Run a full-text search against `memory_traces_fts` and join back to
   * `memory_traces` for metadata.
   *
   * The SQL pattern:
   * ```sql
   * SELECT mt.id, mt.content, mt.type, mt.scope, mt.strength, mt.tags
   * FROM memory_traces_fts memory_traces_fts
   * JOIN memory_traces mt ON mt.rowid = memory_traces_fts.rowid
   * WHERE memory_traces_fts MATCH ?
   *   AND mt.deleted = 0
   *   AND mt.scope <> 'conversation'  -- always: a subject's conversation memory is never searched here
   *   [AND mt.type = ?]    -- when type filter provided
   *   [AND mt.scope = ?]   -- when scope filter provided
   *   [AND ((mt.scope = ? AND mt.scope_id = ?) OR ... OR (mt.scope_id = '' AND NOT (<metadata names a scope id>)))]
   *                        -- with the turn's scope ids
   * ORDER BY memory_traces_fts.rank  -- FTS5 BM25 relevance (lower = more relevant);
   *                                  -- FTS4 orders by length(offsets(memory_traces_fts)) DESC
   * LIMIT ?
   * ```
   *
   * Tags are stored as JSON arrays; they are parsed and returned as string[].
   * Malformed tag JSON returns an empty array rather than throwing.
   *
   * Where a learning layer put the turn's scope ids on the call, the search reads the indexed `scope_id` column: the
   * turn's own `user`, `persona` and `thread` scope ids, its organization's id, and the traces filed under no scope
   * id (an ingested document's); a `scope` filter narrows that list to the scope's own ids and its unscoped traces. A
   * row that holds `''` while its metadata names a scope id (`namesScopeId`) is some scope's, not unscoped: a release
   * older than the column writes such rows to a Brain this process holds open, and no turn reads one until the Brain's
   * next open files it under that id.
   *
   * @param args    - Search input (query, optional type/scope/limit).
   * @param context - Tool execution context used to resolve scoped searches.
   * @returns `{ results }` array on success, or an error result.
   */
  async execute(
    args: MemorySearchInput,
    context: ToolExecutionContext
  ): Promise<ToolExecutionResult<MemorySearchOutput>> {
    try {
      // The conversation scope holds each subject's own memory under a key the runtime builds, and this tool knows
      // no subject: a search that names the scope is refused, and no search reads a trace of it.
      if ((args.scope as string | undefined) === CONVERSATION_SCOPE) {
        return {
          success: false,
          error:
            'memory_search does not read the conversation scope: conversation memory is recalled for the person a turn serves, and read page by page with read_memory_page.',
        };
      }

      const rawQuery = args.query.trim();
      if (!rawQuery) {
        return { success: true, output: { results: [] } };
      }

      const limit = args.limit ?? 10;

      // Build WHERE clause additions for optional filters. A database can
      // hold several brains and the full-text index spans all of them, so a
      // search always reads only this brain's traces, and never one of the
      // conversation scope.
      const extraClauses: string[] = ['mt.brain_id = ?', 'mt.scope <> ?'];
      const extraParams: unknown[] = [this.brain.brainId, CONVERSATION_SCOPE];

      if (args.type !== undefined) {
        extraClauses.push('mt.type = ?');
        extraParams.push(args.type);
      }

      // With the turn's scope ids on the call the search reads the turn's own scopes, its organization's id and the
      // traces filed under no scope id (an ingested document's), by the indexed column; a `scope` narrows that list
      // to the scope's own ids and its unscoped traces. A row that holds '' while its metadata names a scope id is an
      // older release's write of some scope's trace, which the Brain's next open files: it is not read as unscoped.
      // Without them, as before.
      const turn = memoryToolTurnOf(context);
      if (turn) {
        const pairs = turn.readable.filter((pair) => args.scope === undefined || pair.scope === args.scope);
        const anyOf = pairs.map(() => '(mt.scope = ? AND mt.scope_id = ?)');
        const anyParams: unknown[] = pairs.flatMap((pair) => [pair.scope, pair.scopeId]);
        const unscoped = `mt.scope_id = '' AND NOT (${namesScopeId('mt.metadata')})`;
        if (args.scope === undefined) {
          anyOf.push(`(${unscoped})`);
        } else {
          anyOf.push(`(mt.scope = ? AND ${unscoped})`);
          anyParams.push(args.scope);
        }
        extraClauses.push(`(${anyOf.join(' OR ')})`);
        extraParams.push(...anyParams);
      } else if (args.scope !== undefined) {
        extraClauses.push('mt.scope = ?');
        extraParams.push(args.scope);

        const scopeId = resolveMemoryToolScopeId(args.scope, context);
        if (scopeId) {
          const { dialect } = this.brain.features;
          extraClauses.push(`${dialect.jsonExtract('mt.metadata', '$.scopeId')} = ?`);
          extraParams.push(scopeId);
        }
      }

      const extraWhere = extraClauses.length > 0 ? `AND ${extraClauses.join(' AND ')}` : '';

      const { fts } = this.brain.features;
      // The best match first on every engine: FTS5's rank is lower for a
      // better match, FTS4's length of offsets() and Postgres's ts_rank
      // higher. On Postgres the order reads the query text through its own
      // `?`, bound after the filters. The index keeps its own name in the
      // join: FTS4's offsets(memory_traces_fts) takes the table's hidden
      // column, which carries the table's name and no alias.
      const order = fts.relevanceOrder(this.brain.tables.memory_traces_fts, '?');
      const sql = `
        SELECT mt.id, mt.content, mt.type, mt.scope, mt.strength, mt.tags
        FROM ${fts.joinClause(this.brain.tables.memory_traces, 'mt', this.brain.tables.memory_traces_fts, this.brain.tables.memory_traces_fts)}
        WHERE ${fts.matchClause(this.brain.tables.memory_traces_fts, '?')}
          AND mt.deleted = 0
          ${extraWhere}
        ORDER BY ${order}
        LIMIT ?
      `;

      const runSearch = async (query: string): Promise<SearchRow[]> => {
        const params: unknown[] = [query, ...extraParams, ...bindingsFor(order, query), limit];
        return await this.brain.all<SearchRow>(sql, params);
      };

      let rows: SearchRow[];
      try {
        rows = await runSearch(rawQuery);
      } catch (error: any) {
        const fallbackQuery = buildNaturalLanguageFtsQuery(rawQuery);
        if (!isFtsQueryError(error) || !fallbackQuery || fallbackQuery === rawQuery) {
          throw error;
        }
        rows = await runSearch(fallbackQuery);
      }

      const results: MemorySearchResult[] = rows.map((row) => {
        let tags: string[] = [];
        try {
          tags = JSON.parse(row.tags) as string[];
        } catch {
          // Malformed JSON tags — return empty array.
        }

        return {
          id: row.id,
          content: row.content,
          type: row.type,
          scope: row.scope,
          strength: row.strength,
          tags,
        };
      });

      return { success: true, output: { results } };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
