/**
 * @fileoverview Keys said as words: "two", "oh one", "star", "pound". A data table per language, English built in.
 *
 * @module @framers/agentos/io/ivr/numberWords
 */

/** Words for the phone keys in one language, each to the key it names. */
export type KeyWordTable = Readonly<Record<string, string>>;

/** English: digits by name, "oh" for 0, and the two symbol keys by their usual names. */
const ENGLISH: KeyWordTable = {
  zero: '0', oh: '0', o: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  star: '*', asterisk: '*', pound: '#', hash: '#',
};

const TABLES = new Map<string, KeyWordTable>([['en', ENGLISH]]);

/**
 * Registers the key words of a language (its primary subtag: `de`, `es`), replacing any table it had. Each word is
 * stored in NFC and lower case, the form an utterance's words are read in, and is matched as one token.
 */
export function registerKeyWords(language: string, table: KeyWordTable): void {
  const words: Record<string, string> = Object.create(null);
  for (const [word, key] of Object.entries(table)) words[word.normalize('NFC').toLowerCase()] = key;
  TABLES.set(primaryLanguage(language), Object.freeze(words));
}

/** The table for a BCP-47 language, by its primary subtag; English when the language is unset or has none. */
export function keyWordTable(language?: string): KeyWordTable {
  return TABLES.get(primaryLanguage(language ?? 'en')) ?? ENGLISH;
}

/**
 * The keys an utterance names when every one of its words is a key: a key word ("two", "oh", "pound") or a run of
 * digits ("2", "42"). "oh one" gives `01`, "2" gives `2`; "press two please" gives `null`, since not every word is a key.
 *
 * @param tokens - The utterance's words, lower case (`lexicalTokens`).
 * @param language - The utterance's language (BCP-47); English when unset.
 * @returns The keys in order, or `null`.
 */
export function spokenKeys(tokens: readonly string[], language?: string): string | null {
  if (tokens.length === 0) return null;
  const table = keyWordTable(language);
  let keys = '';
  for (const token of tokens) {
    if (/^\d+$/.test(token) || token === '*' || token === '#') keys += token;
    else if (Object.prototype.hasOwnProperty.call(table, token)) keys += table[token];
    else return null;
  }
  return keys;
}

function primaryLanguage(language: string): string {
  return language.toLowerCase().split(/[-_]/)[0] ?? 'en';
}
