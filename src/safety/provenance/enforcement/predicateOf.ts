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
 * The predicate after a statement's own WHERE, up to a RETURNING, ORDER BY, LIMIT or semicolon, or the end, with the
 * values it uses. A WHERE in brackets (a subquery), in a literal, a quoted name or a comment is not the statement's own.
 * Null when it has none.
 *
 * Numbered parameters (`$2`) are counted anew, since the query the predicate goes into binds no others. Named ones
 * (`@id`) come with the whole record.
 */
export function predicateOf(statement: string, parameters?: unknown): { clause: string; params: StatementParameters } | null {
  // `??`, `?|` and `?&` are operators on JSON in PostgreSQL, not placeholders.
  const mark = /['"`;()]|--|\/\*|\?(?:\?|\|(?!\|)|&(?!&))?|(?<![\w$])\$\d+|\b(?:where|returning|limit|order\s+by)\b/gi;
  const values = Array.isArray(parameters) ? parameters : [];
  const params: unknown[] = [];
  let clause = '';
  /** Where the part of the predicate that is not in `clause` yet starts. Nowhere before the WHERE. */
  let kept = -1;
  let end = statement.length;
  let depth = 0;
  let placeholders = 0;

  for (let found = mark.exec(statement); found; found = mark.exec(statement)) {
    const word = found[0].toLowerCase();
    const closer = CLOSERS.get(word);
    if (closer !== undefined) {
      const at = statement.indexOf(closer, mark.lastIndex);
      if (at < 0) break;
      mark.lastIndex = at + closer.length;
    } else if (word === '?') {
      const value = values[placeholders++];
      if (kept >= 0) params.push(value);
    } else if (word.startsWith('$')) {
      if (kept < 0) continue;
      params.push(values[Number(word.slice(1)) - 1]);
      clause += `${statement.slice(kept, found.index)}$${params.length}`;
      kept = mark.lastIndex;
    } else if (word === '(') {
      depth++;
    } else if (word === ')') {
      depth--;
    } else if (depth > 0 || word.startsWith('?')) {
      continue;
    } else if (word === 'where') {
      if (kept < 0) kept = mark.lastIndex;
    } else if (kept >= 0 || word === ';') {
      end = found.index;
      break;
    }
  }

  if (kept < 0) return null;
  clause = (clause + statement.slice(kept, end)).trim();
  if (!clause) return null;
  const named = typeof parameters === 'object' && parameters !== null && !Array.isArray(parameters);
  return { clause, params: named ? (parameters as Record<string, unknown>) : params };
}
