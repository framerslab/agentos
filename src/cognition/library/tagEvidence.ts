import { countWords, foldText, isUnspacedScript, stemWord, WORD_PATTERN } from './tokens.js';

/** A verified quote as written in the source, with its half-open UTF-16 range. */
export interface TagQuote {
  /** The source text within the range. */
  text: string;
  /** The first UTF-16 offset of the quote. */
  start: number;
  /** The UTF-16 offset immediately after the quote. */
  end: number;
}

const WORD_CHAR = /[\p{L}\p{N}]/u;
const DIGIT = /\p{Nd}/u;
const WORD = new RegExp(WORD_PATTERN, 'u');
// These separators bind digits inside decimals, fractions, times and ranges.
const NUMBER_JOIN = '[.,/:−-]';
const BEFORE_SIGN = '(?<![\\p{L}\\p{N}\\p{M}])';
// A leading minus can precede a decimal point. A word-number hyphen, as in phase-3, is a separator.
const NUMBER_SIGN = `${BEFORE_SIGN}[−-]`;
const LABEL_WORD = new RegExp(
  `(?:(?:[.,]|${NUMBER_SIGN}[.,]?)(?=\\p{Nd}))?${WORD_PATTERN}`
  + `(?:(?:['’‘ʼ\`]|(?<=\\p{Nd})${NUMBER_JOIN}(?=\\p{Nd}))${WORD_PATTERN})*`,
  'gu',
);

function needsWordBoundary(edge: string): boolean {
  return WORD_CHAR.test(edge) && !isUnspacedScript(edge);
}

function quotePattern(folded: string): RegExp {
  const escaped = folded.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const first = folded.match(/^./su)?.[0] ?? '';
  const last = folded.match(/.$/su)?.[0] ?? '';
  const startsWord = needsWordBoundary(first);
  const endsWord = needsWordBoundary(last);
  const beforeWord = startsWord || /^'[\p{L}\p{N}]/u.test(folded) ? '(?<![\\p{L}\\p{N}])' : '';
  const afterWord = endsWord || /[\p{L}\p{N}]'$/u.test(folded) ? '(?![\\p{L}\\p{N}])' : '';
  const beforeApostrophe = startsWord ? "(?<![\\p{L}\\p{N}]')" : '';
  const afterApostrophe = endsWord ? "(?!'[\\p{L}\\p{N}])" : '';
  // A quote must neither drop a decimal point or sign nor turn a word-number hyphen into a sign.
  let beforeNumber = '';
  if (DIGIT.test(first)) {
    beforeNumber = `(?<![.,])(?<!\\p{Nd}${NUMBER_JOIN})(?<!${NUMBER_SIGN})`;
  } else if (/^[−-][.,]?\p{Nd}/u.test(folded)) {
    beforeNumber = BEFORE_SIGN;
  } else if (/^[.,]\p{Nd}/u.test(folded)) {
    beforeNumber = `(?<!\\p{Nd})(?<!${NUMBER_SIGN})`;
  } else if (/^[/:]\p{Nd}/u.test(folded)) {
    beforeNumber = '(?<!\\p{Nd})';
  }
  const afterNumber = DIGIT.test(last)
    ? `(?!${NUMBER_JOIN}\\p{Nd})`
    : /\p{Nd}[.,/:−-]$/u.test(folded) ? '(?!\\p{Nd})' : '';
  // A rejected hit can overlap the next hit, which may begin at a valid source boundary.
  return new RegExp('(?=' + beforeWord + beforeApostrophe + beforeNumber + escaped
    + afterNumber + afterApostrophe + afterWord + ')', 'gu');
}

/**
 * Finds one or two quotes of at most 25 words each after applying the library's text fold.
 * Returns the earliest whole match of each quote in request order, or null if any quote fails.
 */
export function findTagQuotes(text: string, quotes: readonly string[]): TagQuote[] | null {
  if (quotes.length < 1 || quotes.length > 2) return null;
  const source = foldText(text);
  const found: TagQuote[] = [];
  for (const quote of quotes) {
    const words = countWords(quote);
    if (words < 1 || words > 25 || !WORD.test(quote)) return null;
    const folded = foldText(quote).text;
    let match: TagQuote | undefined;
    for (const hit of source.text.matchAll(quotePattern(folded))) {
      const at = hit.index ?? 0;
      const limit = at + folded.length;
      const [start] = source.map[at];
      const [, end] = source.map[limit - 1];
      // A decomposed source character can yield several units. Never return part of it.
      if (source.map[at - 1]?.[0] === start || source.map[limit]?.[1] === end) continue;
      match = { text: text.slice(start, end), start, end };
      break;
    }
    if (match === undefined) return null;
    found.push(match);
  }
  return found;
}

const NEGATION = new Set([
  'no', 'not', 'never', 'none', 'neither', 'nor', 'nothing', 'nobody', 'nowhere', 'without', 'cannot',
  'aint', 'arent', 'cant', 'couldnt', 'didnt', 'doesnt', 'dont', 'hadnt', 'hasnt', 'havent', 'isnt',
  'mightnt', 'mustnt', 'neednt', 'oughtnt', 'shant', 'shouldnt', 'wasnt', 'werent', 'wont', 'wouldnt',
]);

// These words have their own meanings. They can still match inflections such as evening/evenings.
const UNSUFFIXED_LABEL_WORDS = new Set(['news', 'evening']);

interface LabelWord {
  key: string;
  stem: string;
  start: number;
  end: number;
}

function isNegation(word: LabelWord, index: number, words: readonly LabelWord[]): boolean {
  if (word.key === 'cant' || word.key === 'wont') {
    // A noun use can follow an article or possessive, as in "the cant" or "his wont".
    const before = words[index - 1]?.key ?? '';
    if (/^(?:a|an|the|my|your|his|her|its|our|their)$/u.test(before) || before.endsWith("'s")) return false;
  }
  return NEGATION.has(word.key) || word.key.endsWith("n't");
}

function labelWords(text: string): LabelWord[] {
  return Array.from(text.matchAll(LABEL_WORD), (match) => {
    const word = match[0];
    const key = word.normalize('NFC').toLowerCase().replace(/[’‘ʼ`]/gu, "'");
    // Match inflections for ordinary English words only. Capitalized words and identifiers require exact keys.
    const stem = /^[a-z]+$/u.test(word) ? (UNSUFFIXED_LABEL_WORDS.has(key) ? key : stemWord(key)) : '';
    const start = match.index ?? 0;
    return { key, stem, start, end: start + word.length };
  });
}

function holdsNegatedLabel(label: readonly LabelWord[], words: readonly LabelWord[], quote: string): boolean {
  return words.some((_, offset) => label.every(({ key }, index) => {
    const word = words[offset + index];
    if (word?.key !== key) return false;
    if (index === 0) return true;
    return /^[\s-]+$/u.test(quote.slice(words[offset + index - 1].end, word.start));
  }));
}

/**
 * Checks whether a new label is supported by one of its verified quotes. Words may use the library's English
 * inflection rule. For affirmative labels, a comma or semicolon followed by "but" limits the scope of any negation
 * in the quote. A negated label must match consecutive words of the quote, separated only by whitespace or hyphens.
 */
export function tagLabelHeld(label: string, quotes: readonly string[]): boolean {
  const wanted = labelWords(label);
  if (wanted.length === 0) return false;
  const negated = wanted.some(isNegation);
  return quotes.some((quote) => {
    const words = labelWords(quote);
    if (negated) return holdsNegatedLabel(wanted, words, quote);
    const clauses = words.some(isNegation) ? quote.split(/[,;]\s+but\s+/iu).map(labelWords) : [words];
    return clauses.some((clause) => !clause.some(isNegation) && wanted.every(({ key, stem }) =>
      clause.some((word) => word.key === key || (stem !== '' && word.stem === stem)),
    ));
  });
}
