/**
 * @file predicateOf.ts
 * The rows an UPDATE or a DELETE names, read from its text, for the snapshots and tombstones of `revisioned` mode.
 *
 * @module AgentOS/Provenance/Enforcement
 */

/** The values a statement is run with: in order, or by name. */
export type StatementParameters = unknown[] | Record<string, unknown>;

/** How each kind of text that holds none of a statement's own words ends, by how it starts. */
const CLOSERS = new Map([["'", "'"], ['"', '"'], ['`', '`'], ['--', '\n'], ['/*', '*/']]);

/**
 * What the scan stops at: quoted text and comments, a name in SQLite's square brackets (`[limit]`, where `tags[1]` and
 * `ARRAY[1]` are none), a bracket, a placeholder, PostgreSQL's operators on JSON (`??`, `?|`, `?&`), and the words around
 * a predicate.
 */
const MARKS = new RegExp(
  '[\'"`;()]|--|/\\*|(?<![\\w\\])"])\\[[^\\][]*\\]|\\?\\d+|\\?(?:\\?|\\|(?!\\|)|&(?!&))?|(?<![\\w$])\\$\\d+' +
    '|\\b(?:where|returning|limit|order\\s+by)\\b',
  'gi',
);

/**
 * The predicate after a statement's own WHERE, up to a RETURNING, ORDER BY, LIMIT or semicolon, or the end, with the
 * values it uses. A WHERE in brackets (a subquery), in a literal, a quoted name or a comment is not the statement's own.
 * Null when it has none.
 *
 * Numbered placeholders (`$2`, `?2`) are counted anew, since the query the predicate goes into binds no others. Named
 * ones (`@id`) come with the whole record.
 */
export function predicateOf(statement: string, parameters?: unknown): { clause: string; params: StatementParameters } | null {
  const placeholders: { at: number; text: string }[] = [];
  let start = -1;
  let end = -1;
  let depth = 0;
  const mark = new RegExp(MARKS);
  for (let found = mark.exec(statement); found; found = mark.exec(statement)) {
    const word = found[0].toLowerCase();
    const closer = CLOSERS.get(word);
    if (closer !== undefined) {
      const at = statement.indexOf(closer, mark.lastIndex);
      if (at < 0) break;
      mark.lastIndex = at + closer.length;
    } else if (word === '?' || /^[?$]\d/.test(word)) {
      placeholders.push({ at: found.index, text: word });
    } else if (word === '(') {
      depth++;
    } else if (word === ')') {
      depth--;
    } else if (depth === 0 && end < 0 && /^[\w;]/.test(word)) {
      if (word === 'where') start = start < 0 ? mark.lastIndex : start;
      else if (start >= 0) end = found.index;
      else if (word === ';') return null;
    }
  }
  if (start < 0) return null;
  if (end < 0) end = statement.length;

  const values = Array.isArray(parameters) ? parameters : [];
  // Beside numbered placeholders, and in a statement run without values, a lone `?` is an operator on JSON as well.
  const numbered = placeholders.some(({ text }) => text.length > 1);
  const params: unknown[] = [];
  let clause = '';
  let copied = start;
  placeholders.forEach(({ at, text }, position) => {
    if (at < start || at >= end || values.length === 0 || (numbered && text === '?')) return;
    params.push(values[numbered ? Number(text.slice(1)) - 1 : position]);
    if (!numbered) return;
    clause += `${statement.slice(copied, at)}${text[0]}${params.length}`;
    copied = at + text.length;
  });
  clause = (clause + statement.slice(copied, end)).trim();
  if (!clause) return null;
  const named = typeof parameters === 'object' && parameters !== null && !Array.isArray(parameters);
  return { clause, params: named ? (parameters as Record<string, unknown>) : params };
}
