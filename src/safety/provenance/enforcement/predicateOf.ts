/**
 * @file predicateOf.ts
 * The writes a statement makes and the rows an UPDATE or a DELETE names.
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

/** The operation used by the storage policy and ledger. */
export type SqlOperation = 'INSERT' | 'UPDATE' | 'DELETE';

/** One write of a statement. */
export interface StatementWrite {
  operation: SqlOperation;
  /** The table's own name, without quotes or schema, as a policy lists it. */
  table: string;
  /** The table as the statement writes it, which is how a query of its rows names it. */
  source: string;
  /** Whether an insert changes or replaces rows that exist. */
  overwrites: boolean;
  /** Where the write starts and ends in the statement: a WITH can hold several. */
  from: number;
  to: number;
}

/** Read the writes in statement order, including each part of a leading WITH. */
export function writesOf(statement: string, adapterKind?: string): StatementWrite[] {
  const nested = /postgres|supabase|^pg/i.test(adapterKind ?? '');
  // Keep dots between name parts and commas between WITH clauses.
  const token = new RegExp(`[.,]|${TOKENS.source}`, TOKENS.flags);
  const words: string[] = [];
  const starts: number[] = [];
  for (let found = token.exec(statement); found; found = token.exec(statement)) {
    const word = found[0];
    if (word === ';') break;
    if (found[1] !== undefined) {
      let after = endOfQuoted(statement, word, token.lastIndex, nested);
      // Keep a doubled quote inside the same name.
      while (after >= 0 && word.length === 1 && statement[after] === word) {
        after = endOfQuoted(statement, word, after + 1, nested);
      }
      if (after < 0) break;
      token.lastIndex = after;
      if (word === '--' || word === '/*') continue;
      words.push(statement.slice(found.index, after));
    } else {
      words.push(word);
    }
    starts.push(found.index);
  }

  const writes: StatementWrite[] = [];
  const key = (at: number) => words[at]?.toUpperCase();
  let i = 0;
  function readPart(): void {
    if (key(i) === 'WITH') {
      do {
        // Skip the name, optional column list and materialization choice.
        while (i < words.length && key(i) !== 'AS') i++;
        while (i < words.length && words[i] !== '(') i++;
        if (i === words.length) return;
        i++;
        readPart();
        i++;
      } while (words[i] === ',');
    }

    const verb = key(i);
    const from = starts[i];
    let at = i + 1;
    let overwrites = verb === 'REPLACE';
    // Stop at the end of this part so a conflict clause belongs to its own insert.
    let depth = 0;
    let conflict = false;
    for (; i < words.length; i++) {
      if (words[i] === ')' && depth === 0) break;
      if (words[i] === '(') depth++;
      if (words[i] === ')') depth--;
      if (depth || verb !== 'INSERT') continue;
      if (key(i) === 'ON' && key(i + 1) === 'CONFLICT') conflict = true;
      if (conflict && key(i) === 'DO' && key(i + 1) === 'UPDATE') overwrites = true;
    }

    if ((verb === 'INSERT' || verb === 'UPDATE') && key(at) === 'OR') {
      if (verb === 'INSERT' && key(at + 1) === 'REPLACE') overwrites = true;
      at += 2;
    }
    let operation: SqlOperation;
    if (verb === 'INSERT' || verb === 'REPLACE' || verb === 'MERGE') {
      if (key(at++) !== 'INTO') return;
      operation = verb === 'MERGE' ? 'UPDATE' : 'INSERT';
    } else if (verb === 'UPDATE' || verb === 'DELETE' || verb === 'TRUNCATE') {
      if (verb === 'DELETE' && key(at++) !== 'FROM') return;
      if (verb === 'TRUNCATE' && key(at) === 'TABLE') at++;
      if (key(at) === 'ONLY') at++;
      operation = verb === 'UPDATE' ? 'UPDATE' : 'DELETE';
    } else return;

    const first = at;
    while (words[at + 1] === '.') at += 2;
    if (at >= i) return;
    const name = words[at];
    const quote = name[0];
    let table = name;
    if (quote === '[') table = name.slice(1, -1);
    if (/["'`]/.test(quote)) table = name.slice(1, -1).replaceAll(quote + quote, quote);
    writes.push({ operation, table, source: words.slice(first, at + 1).join(''), overwrites, from, to: starts[i] ?? statement.length });
  }
  readPart();
  return writes;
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
 * @param write The write of the statement to read, one of {@link writesOf}'s; the whole statement when left out.
 */
export function predicateOf(
  statement: string,
  parameters?: unknown,
  adapterKind?: string,
  write: Pick<StatementWrite, 'from' | 'to'> = { from: 0, to: statement.length },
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
    } else if (found.index < write.from || found.index >= write.to) {
      // Only the placeholders of the statement's other parts count: they number this one's.
      continue;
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
  if (end < 0) end = write.to;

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
