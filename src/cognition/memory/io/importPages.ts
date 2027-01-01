/**
 * @fileoverview The registry of conversation scopes, the wiki pages and the owners of older memory, as an import
 * brings them in: the rules the SQLite and the JSON importer share.
 *
 * - A scope the brain already registers keeps its own row and compile watermark; any other comes in with the
 *   source's.
 * - A page the brain already holds, by scope and page id, is kept: the source's page is skipped, and so are its
 *   chunks, which no row here would list. Any other page comes in with its chunks, which are written as traces of
 *   their own, never merged into a trace the brain holds, and the row lists the ids they were written under.
 * - A message the import stores under a scope the brain had compiled past its time moves that scope's watermark back
 *   to just before it.
 * - The owner of an agent's older memory comes in where the brain records no owner for that agent; an owner the
 *   brain records is never moved.
 *
 * @module memory/io/importPages
 */
import { readFrontMatter, writeFrontMatter } from '../../../core/utils/frontMatter.js';
import type { Brain } from '../retrieval/store/Brain.js';
import { brainTableNames, type BrainTableNames } from '../retrieval/store/brain-tables.js';
import { CONVERSATION_SCOPE, parseConversationScopeKey } from '../retrieval/store/conversationScopeKey.js';
import { reopenCompiledScopes } from '../retrieval/store/conversationScopes.js';

/** One row of a source's registry of conversation scopes. */
export interface ImportedScopeRow {
  scope: string;
  scope_id: string;
  created_at?: number | string | null;
  compiled_at?: number | string | null;
  /** The ids of the traces the scope's next compile reads whatever their time: a JSON array of strings, or NULL. */
  rebuild_sources?: string | null;
}

/**
 * The ids an imported scope row lists in `rebuild_sources`, each as the brain holds its trace after the import
 * (`resolved`: written by the import, or found already held as a duplicate), as a JSON array: null when it lists none,
 * or none the brain holds.
 */
function rebuildSourcesOf(row: ImportedScopeRow, resolved: ReadonlyMap<string, string>): string | null {
  if (typeof row.rebuild_sources !== 'string') return null;
  let listed: unknown;
  try {
    listed = JSON.parse(row.rebuild_sources);
  } catch {
    return null;
  }
  if (!Array.isArray(listed)) return null;
  const ids = [
    ...new Set(listed.filter((id): id is string => typeof id === 'string').flatMap((id) => resolved.get(id) ?? [])),
  ];
  return ids.length > 0 ? JSON.stringify(ids) : null;
}

/** One wiki page row of a source. */
export interface ImportedPageRow {
  scope: string;
  scope_id: string;
  page_id: string;
  content: string;
  content_hash: string;
  chunk_ids: string;
  updated_at?: number | string | null;
}

/**
 * A page's text with the traces it lists named as this brain holds them. An import files a trace under a new id when
 * its own is taken here, and a page that went on naming the old one would count as built from somebody else's trace.
 * The text stays as it is when no id changed, or when its front matter does not parse.
 */
function withResolvedSources(text: string, resolved: ReadonlyMap<string, string>): string {
  try {
    const { data, content } = readFrontMatter(text);
    const listed: unknown = data.sources;
    if (!Array.isArray(listed)) return text;
    const sources = listed.map((id) => resolved.get(String(id)) ?? String(id));
    return sources.every((id, index) => id === String(listed[index])) ? text : writeFrontMatter(content, { ...data, sources });
  } catch {
    return text;
  }
}

/** The ids of the chunk traces a page row lists; none when its list cannot be read. */
export function chunkIdsOfPage(row: Pick<ImportedPageRow, 'chunk_ids'>): string[] {
  try {
    const ids: unknown = JSON.parse(row.chunk_ids);
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/** The rows of a source that are pages of a conversation scope under a key the key builder wrote. */
export function conversationPagesOf(rows: readonly unknown[]): ImportedPageRow[] {
  return rows.filter((row): row is ImportedPageRow => {
    if (row === null || typeof row !== 'object') return false;
    const page = row as Partial<ImportedPageRow>;
    return (
      page.scope === CONVERSATION_SCOPE &&
      typeof page.scope_id === 'string' &&
      parseConversationScopeKey(page.scope_id) !== undefined &&
      typeof page.page_id === 'string' &&
      typeof page.content === 'string' &&
      typeof page.content_hash === 'string' &&
      typeof page.chunk_ids === 'string'
    );
  });
}

/** A time column of a source row as a number, or `fallback` when it holds none. */
function timeOf(value: unknown, fallback: number): number {
  const at = typeof value === 'string' && value !== '' ? Number(value) : value;
  return typeof at === 'number' && Number.isFinite(at) ? at : fallback;
}

/**
 * Sorts the source's pages by whether the brain already holds a page of their scope and id.
 *
 * @returns The pages that come in; the ids of their chunks, which are written as traces of their own; and the ids of
 *   the chunks of the pages the brain keeps, which stay out with their page.
 */
export async function splitImportedPages(
  trx: { get: Brain['get'] },
  brainId: string,
  pages: readonly ImportedPageRow[],
  tables: BrainTableNames = brainTableNames(),
): Promise<{ pagesIn: ImportedPageRow[]; chunksIn: Set<string>; chunksLeftOut: Set<string>; kept: number }> {
  const pagesIn: ImportedPageRow[] = [];
  const chunksIn = new Set<string>();
  const chunksLeftOut = new Set<string>();
  let kept = 0;
  for (const page of pages) {
    const held = await trx.get<{ page_id: string }>(
      `SELECT page_id FROM ${tables.memory_pages} WHERE brain_id = ? AND scope = ? AND scope_id = ? AND page_id = ?`,
      [brainId, page.scope, page.scope_id, page.page_id],
    );
    for (const id of chunkIdsOfPage(page)) (held ? chunksLeftOut : chunksIn).add(id);
    if (held) kept += 1;
    else pagesIn.push(page);
  }
  return { pagesIn, chunksIn, chunksLeftOut, kept };
}

/**
 * The scopes this brain registers before an import writes: a message the import stores under one of them older than
 * its compile is read by its next compile. Read before the import's traces are written.
 */
export async function registeredConversationScopes(
  trx: { all: Brain['all'] },
  brainId: string,
  tables: BrainTableNames = brainTableNames(),
): Promise<Set<string>> {
  return new Set(
    (
      await trx.all<{ scope_id: string }>(`SELECT scope_id FROM ${tables.memory_scopes} WHERE brain_id = ? AND scope = ?`, [
        brainId,
        CONVERSATION_SCOPE,
      ])
    ).map((row) => String(row.scope_id)),
  );
}

/**
 * Writes the source's registry rows and the pages that come in. A scope this brain already registers keeps its row; a
 * page row lists its chunks under the ids this import wrote them under.
 *
 * @param held - The conversation scopes the brain registered before the import wrote anything.
 * @param scopes - The source's registry rows.
 * @param pages - The source's pages this brain does not hold.
 * @param written - For each source trace this import wrote, the id it was written under.
 * @param resolved - For each source trace, the id the brain holds it under after the import, written or found as a
 *   duplicate: a scope's `rebuild_sources` and the traces a page lists are mapped through it.
 * @param stored - The source's traces this import wrote; they move back the watermark of a scope in `held` this brain
 *   had compiled past their time.
 * @param errors - Where a row that cannot be written is reported.
 * @returns How many pages it wrote.
 */
export async function mergeImportedScopesAndPages(
  trx: { run: Brain['run'] },
  brainId: string,
  input: {
    held: ReadonlySet<string>;
    scopes: readonly ImportedScopeRow[];
    pages: readonly ImportedPageRow[];
    written: ReadonlyMap<string, string>;
    /**
     * For each source trace: the id the brain holds it under after the import, whether the import wrote it or found it
     * already held as a duplicate. A scope's rebuild sources are mapped through it. Unset: `written`.
     */
    resolved?: ReadonlyMap<string, string>;
    stored: Iterable<{ scope?: unknown; scope_id?: unknown; created_at?: unknown; tags?: unknown }>;
  },
  errors: string[],
  tables: BrainTableNames = brainTableNames(),
): Promise<number> {
  await reopenCompiledScopes(trx, brainId, input.held, input.stored, tables);
  for (const row of input.scopes) {
    // Only a key the key builder wrote names a scope; any other row is left out.
    const parsed =
      row !== null && typeof row === 'object' && row.scope === CONVERSATION_SCOPE && typeof row.scope_id === 'string'
        ? parseConversationScopeKey(row.scope_id)
        : undefined;
    if (!parsed) continue;
    const compiledAt = row.compiled_at === null || row.compiled_at === undefined ? null : timeOf(row.compiled_at, 0);
    // The traces the scope's next compile reads whatever their time, as after a page was deleted: with the source's
    // watermark, one older than it would otherwise never be read again, and the page never built again.
    const rebuildSources = rebuildSourcesOf(row, input.resolved ?? input.written);
    try {
      await trx.run(
        `INSERT INTO ${tables.memory_scopes} (brain_id, scope, scope_id, kind, agent_id, created_at, compiled_at, rebuild_sources)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (brain_id, scope, scope_id) DO NOTHING`,
        [
          brainId,
          CONVERSATION_SCOPE,
          row.scope_id,
          parsed.subject.kind,
          parsed.agentId,
          timeOf(row.created_at, Date.now()),
          compiledAt,
          rebuildSources,
        ],
      );
    } catch (err) {
      errors.push(`Scope merge error: ${String(err)}`);
    }
  }
  let imported = 0;
  for (const page of input.pages) {
    const parsed = parseConversationScopeKey(page.scope_id);
    if (!parsed) continue;
    const updatedAt = timeOf(page.updated_at, Date.now());
    try {
      // The page's scope is registered even when the source's registry does not name it.
      await trx.run(
        `INSERT INTO ${tables.memory_scopes} (brain_id, scope, scope_id, kind, agent_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (brain_id, scope, scope_id) DO NOTHING`,
        [brainId, CONVERSATION_SCOPE, page.scope_id, parsed.subject.kind, parsed.agentId, updatedAt],
      );
      const chunkIds = chunkIdsOfPage(page)
        .map((id) => input.written.get(id))
        .filter((id): id is string => id !== undefined);
      await trx.run(
        `INSERT INTO ${tables.memory_pages} (brain_id, scope, scope_id, page_id, content, content_hash, chunk_ids, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          brainId,
          CONVERSATION_SCOPE,
          page.scope_id,
          page.page_id,
          withResolvedSources(page.content, input.resolved ?? input.written),
          page.content_hash,
          JSON.stringify(chunkIds),
          updatedAt,
        ],
      );
      imported += 1;
    } catch (err) {
      errors.push(`Page merge error: ${String(err)}`);
    }
  }
  return imported;
}

/**
 * Brings in the owners of older memory a source names (`memory_legacy_owner`), a row an agent: the user that agent's
 * memory from before per-user scope is attributed to. The brain takes a row for an agent it records no owner of; an
 * owner it records is never moved. A row whose owner key the key builder did not write, or that names the operator,
 * is left out.
 *
 * @param errors - Where a row that cannot be written is reported.
 * @returns How many owners it wrote.
 */
export async function mergeImportedLegacyOwners(
  trx: { run: Brain['run'] },
  brainId: string,
  rows: readonly unknown[],
  errors: string[],
  tables: BrainTableNames = brainTableNames(),
): Promise<number> {
  let imported = 0;
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue;
    const owner = row as { agent_id?: unknown; owner_key?: unknown; attributed_at?: unknown };
    if (typeof owner.agent_id !== 'string' || owner.agent_id === '' || typeof owner.owner_key !== 'string') continue;
    const subject = parseConversationScopeKey(owner.owner_key)?.subject;
    if (!subject || subject.kind === 'operator') continue;
    try {
      const written = await trx.run(
        `INSERT INTO ${tables.memory_legacy_owner} (brain_id, agent_id, owner_key, attributed_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (brain_id, agent_id) DO NOTHING`,
        [brainId, owner.agent_id, owner.owner_key, timeOf(owner.attributed_at, Date.now())],
      );
      if (written.changes > 0) imported += 1;
    } catch (err) {
      errors.push(`Owner merge error: ${String(err)}`);
    }
  }
  return imported;
}
