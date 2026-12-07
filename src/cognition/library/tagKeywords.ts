import { ENGLISH_STOP_WORDS } from '../nlp/filters/stopWordLists.js';
import { scanTagSource, type TagCandidateInput, type TagCandidateOptions } from './tagCandidates.js';
import { tagLanguageOf } from './tagLanguage.js';
import type { TagProposal } from './tagSuggestions.js';
import { compareCodePoints, tagKey } from './tags.js';
import type { TagSegment } from './tokens.js';

interface Neighbors {
  distinct: Set<string>;
  occurrences: number;
}

interface Term {
  first: TagSegment;
  positions: number[];
  sentences: Set<number>;
  allCaps: number;
  titleCase: number;
  left: Neighbors;
  right: Neighbors;
}

const KEYWORD_LIMIT = 40;
const SENTENCE_GAP = /[.!?]\s|[。！？\r\n\u2028\u2029]/u;

/** Groups bounded source words by sentence and line boundaries for keyword and phrase ranking. */
export function tagWordSentences(text: string, segments: readonly TagSegment[]): TagSegment[][] {
  const sentences: TagSegment[][] = [];
  let sentence: TagSegment[] = [];
  let end = 0;
  for (const word of segments) {
    if (sentence.length > 0 && SENTENCE_GAP.test(text.slice(end, word.start))) {
      sentences.push(sentence);
      sentence = [];
    }
    sentence.push(word);
    end = word.end;
  }
  if (sentence.length > 0) sentences.push(sentence);
  return sentences;
}

/** Normalized content word shared by the local rankings, or null for an ineligible term. */
export function tagKeywordLabel(word: TagSegment): string | null {
  const key = tagKey(word.text);
  if (word.unspaced || key === null || Array.from(key).length < 3 || !/^\p{L}/u.test(key)
    || ENGLISH_STOP_WORDS.has(key)) return null;
  return key;
}

function noteNeighbor(neighbors: Neighbors, word: TagSegment | undefined): void {
  if (!word) return;
  neighbors.distinct.add(word.text.toLowerCase());
  neighbors.occurrences += 1;
}

function collectTerms(sentences: readonly TagSegment[][]): Map<string, Term> {
  const terms = new Map<string, Term>();
  for (const [position, sentence] of sentences.entries()) {
    for (const [index, word] of sentence.entries()) {
      const key = tagKeywordLabel(word);
      if (key === null) continue;
      let term = terms.get(key);
      if (term === undefined) {
        term = {
          first: word, positions: [], sentences: new Set(), allCaps: 0, titleCase: 0,
          left: { distinct: new Set(), occurrences: 0 }, right: { distinct: new Set(), occurrences: 0 },
        };
        terms.set(key, term);
      }
      term.positions.push(position);
      term.sentences.add(position);
      if (index > 0 && /^\p{Lu}/u.test(word.text)) {
        if (word.text === word.text.toUpperCase()) term.allCaps += 1;
        else term.titleCase += 1;
      }
      noteNeighbor(term.left, sentence[index - 1]);
      noteNeighbor(term.right, sentence[index + 1]);
    }
  }
  return terms;
}

function diversity(neighbors: Neighbors): number {
  return neighbors.distinct.size / Math.max(1, neighbors.occurrences);
}

/**
 * Ranks single-word candidates from the bounded English body using local casing, position, frequency, context
 * and sentence spread. Returns up to 40 normalized labels with their first source occurrence as a quote.
 */
export function extractTagKeywords(item: TagCandidateInput, options: TagCandidateOptions = {}): TagProposal[] {
  if (tagLanguageOf(item.text) !== 'en') return [];
  const { text, segments } = scanTagSource(item.text, options.maxChars);
  const sentences = tagWordSentences(text, segments);
  const terms = collectTerms(sentences);
  if (terms.size === 0) return [];

  const counts = [...terms.values()].map(({ positions }) => positions.length);
  const mean = counts.reduce((total, count) => total + count, 0) / counts.length;
  const deviation = Math.sqrt(counts.reduce((total, count) => total + (count - mean) ** 2, 0) / counts.length);
  const greatest = counts.reduce((max, count) => Math.max(max, count), 1);
  const ranked = [...terms].map(([label, term]) => {
    const frequency = term.positions.length;
    const casing = Math.max(term.allCaps, term.titleCase) / (1 + Math.log(frequency));
    const position = Math.log(Math.log(3 + term.positions[Math.floor(frequency / 2)]));
    const normalizedFrequency = frequency / (mean + deviation);
    const spread = term.sentences.size / sentences.length;
    const context = 1 + (diversity(term.left) + diversity(term.right)) * frequency / greatest;
    const score = context * position / (casing + (normalizedFrequency + spread) / context);
    return { label, first: term.first, score };
  });
  ranked.sort((left, right) => left.score - right.score || left.first.start - right.first.start
    || compareCodePoints(left.label, right.label));
  return ranked.slice(0, KEYWORD_LIMIT).map(({ label, first }) => ({ label, quotes: [first.text] }));
}
