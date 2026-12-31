/**
 * @file predicateOf.ts
 * The rows an UPDATE or a DELETE names, read from its text, for the snapshots and tombstones of `revisioned` mode.
 *
 * @module AgentOS/Provenance/Enforcement
 */

/** The values a statement is run with: in order, or by name. */
export type StatementParameters = unknown[] | Record<string, unknown>;

/**
 * What the scan reads of a statement, in turn: what opens a comment or quoted text (the one group: PostgreSQL's
 * `E'it\'s'` and `$tag$it's$tag$` beside the usual quotes), a name in SQLite's square brackets (`[limit]`; a list such
 * as `ARRAY [$1, $2]` is read item by item), a placeholder, PostgreSQL's operators on JSON (`??`, `?|`, `?&`), a whole
 * word (`flag$limit` is one), named placeholder (`@returning`) or name after a dot (`notes.returning`), and a bracket
 * or semicolon.
 */
const TOKENS = new RegExp(
  '(--|/\\*|e\'|\\$(?:[a-z_\\u0080-\\uffff][\\w\\u0080-\\uffff]*)?\\$|[\'"`])' +
    '|\\[[^\\][?$,\'"]*\\]' +
    '|[?$]\\d+|\\?(?:\\?|\\|(?!\\|)|&(?!&))?' +
    '|(?:[@:$]|\\.\\s*)?[a-z_\\u0080-\\uffff][\\w$\\u0080-\\uffff]*' +
    '|[();]',
  'gi',
);

/**
 * Where the comment or quoted text ends that opened with `opener` before `from`; -1 when nothing closes it.
 * @param nested Whether a comment inside a comment has to close too, as in PostgreSQL. SQLite's end at the first closer.
 */
function endOfQuoted(statement: string, opener: string, from: number, nested: boolean): number {
  const first = (closer: string): number => {
    const at = statement.indexOf(closer, from);
    return at < 0 ? -1 : at + closer.length;
  };
  if (opener === '--') return first('\n');
  if (opener === '/*' && nested) {
    const mark = /\/\*|\*\//g;
    mark.lastIndex = from;
    let open = 1;
    for (let found = mark.exec(statement); found; found = mark.exec(statement)) {
      open += found[0] === '/*' ? 1 : -1;
      if (open === 0) return mark.lastIndex;
    }
    return -1;
  }
  if (opener === '/*') return first('*/');
  if (opener.length === 2 && opener[1] === "'") {
    // A backslash takes the character after it along, and a doubled quote is one quote.
    const mark = /\\[\s\S]|''|'/g;
    mark.lastIndex = from;
    for (let found = mark.exec(statement); found; found = mark.exec(statement)) {
      if (found[0] === "'") return mark.lastIndex;
    }
    return -1;
  }
  return first(opener);
}

/**
 * The predicate after a statement's own WHERE, up to a RETURNING, a semicolon or the end, with the values it uses. An
 * ORDER BY and a LIMIT belong to it: they choose among the rows. A WHERE in brackets (a subquery), in a literal, a
 * quoted name or a comment is not the statement's own. Null when it has none.
 *
 * Numbered placeholders (`$2`, `?2`) are counted anew, since the query the predicate goes into binds no others. Named
 * ones (`@id`) come with the whole record.
 *
 * @param adapterKind The kind of store the statement runs on, as its write hook names it: a comment inside a comment
 *   is PostgreSQL's alone.
 */
export function predicateOf(
  statement: string,
  parameters?: unknown,
  adapterKind?: string,
): { clause: string; params: StatementParameters } | null {
  const nested = /postgres|supabase|^pg/i.test(adapterKind ?? '');
  const placeholders: { at: number; text: string }[] = [];
  let start = -1;
  let returning = -1;
  // Where an ORDER BY or a LIMIT goes on after a RETURNING, as SQLite writes them.
  let rest = -1;
  let end = -1;
  let depth = 0;
  const token = new RegExp(TOKENS);
  for (let found = token.exec(statement); found; found = token.exec(statement)) {
    const word = found[0].toLowerCase();
    if (found[1] !== undefined) {
      const after = endOfQuoted(statement, found[0], token.lastIndex, nested);
      if (after < 0) break;
      token.lastIndex = after;
    } else if (word === '?' || /^[?$]\d/.test(word)) {
      placeholders.push({ at: found.index, text: word });
    } else if (word === '(') {
      depth++;
    } else if (word === ')') {
      depth--;
    } else if (depth === 0 && end < 0) {
      if (word === ';') {
        if (start < 0) return null;
        end = found.index;
      } else if (start < 0) {
        if (word === 'where') start = token.lastIndex;
      } else if (returning < 0) {
        if (word === 'returning') returning = found.index;
      } else if (rest < 0 && (word === 'order' || word === 'limit')) {
        rest = found.index;
      }
    }
  }
  if (start < 0) return null;
  if (end < 0) end = statement.length;

  const values = Array.isArray(parameters) ? parameters : [];
  const numbered = placeholders.some(({ text }) => text.length > 1);
  // Beside PostgreSQL's `$1` a lone `?` is an operator on JSON.
  const operators = placeholders.some(({ text }) => text[0] === '$');
  // SQLite gives a lone `?` the number after the highest one before it.
  let highest = 0;
  const bound = placeholders
    .filter(({ text }) => values.length > 0 && !(operators && text === '?'))
    .map(({ at, text }) => {
      const number = Number(text.slice(1)) || highest + 1;
      highest = Math.max(highest, number);
      return { at, text, number };
    });

  const params: unknown[] = [];
  let clause = '';
  const kept: [number, number][] = returning < 0 ? [[start, end]] : [[start, returning], [rest < 0 ? end : rest, end]];
  for (const [from, to] of kept) {
    let copied = from;
    for (const { at, text, number } of bound) {
      if (at < from || at >= to) continue;
      params.push(values[number - 1]);
      if (!numbered) continue;
      clause += `${statement.slice(copied, at)}${text[0]}${params.length}`;
      copied = at + text.length;
    }
    clause += `${statement.slice(copied, to)} `;
  }
  clause = clause.trim();
  if (!clause) return null;
  const named = typeof parameters === 'object' && parameters !== null && !Array.isArray(parameters);
  return { clause, params: named ? (parameters as Record<string, unknown>) : params };
}
