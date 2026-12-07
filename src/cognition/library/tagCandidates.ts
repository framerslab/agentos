import { resolveTag, tagKey, TAG_MAX_CHARS, type TagResolution, type TagUse } from './tags.js';
import { isUnspacedScript, stemWord, tagSegments, type TagSegment } from './tokens.js';

/** The text and optional metadata fields read for vocabulary candidates. */
export interface TagCandidateInput {
  /** The item's body text. */
  text: string;
  /** The item's title, if supplied. */
  title?: string;
  /** The item's headings, in source order. */
  headings?: readonly string[];
  /** The item's filename or path, if supplied. */
  path?: string | null;
}

/** A bound on the fields read for candidates. */
export interface TagCandidateOptions {
  /** The combined UTF-16 units read from the body, title, headings and path. Defaults to 100,000. */
  maxChars?: number;
}

type TagCandidateField =
  | { field: 'text' | 'title' | 'path' }
  | { field: 'heading'; headingIndex: number };

/** The exact match text and its half-open UTF-16 offsets in the indicated field's NFC form. */
export type TagCandidateSpan = TagCandidateField & { text: string; start: number; end: number };

type CandidateResolution = Extract<TagResolution, { kind: 'existing' }>;

/** An existing vocabulary tag, the resolution that found it and the field span that supports it. */
export type TagCandidate = CandidateResolution & { span: TagCandidateSpan };

type Source = TagCandidateField & { value: string };

const DEFAULT_MAX_CHARS = 100_000;
const CACHE_LIMIT = 8192;
const JOINABLE_GAP = /^[\t\p{Zs}_\p{Pd}]*$/u;
const MATCH_ORDER = { key: 0, stem: 1, edit: 2 } as const;

/** Scans a bounded NFC prefix and leaves out a trailing segment that may be cut. */
export function scanTagSource(
  value: string,
  maxChars = DEFAULT_MAX_CHARS,
): { text: string; segments: TagSegment[]; consumed: number } {
  const prefix = value.slice(0, Math.max(0, maxChars));
  const text = prefix.replace(/[\uD800-\uDBFF]$/u, '').normalize('NFC');
  const segments = tagSegments(text, { wordSegmenter: null });
  if (prefix.length < value.length && segments.at(-1)?.end === text.length) segments.pop();
  return { text, segments, consumed: prefix.length };
}

function* sources(item: TagCandidateInput): Iterable<Source> {
  yield { field: 'text', value: item.text };
  if (item.title !== undefined) yield { field: 'title', value: item.title };
  for (const [headingIndex, value] of (item.headings ?? []).entries()) {
    yield { field: 'heading', headingIndex, value };
  }
  if (item.path != null) yield { field: 'path', value: item.path };
}

function lookupKeys(key: string): string[] {
  const keys = [`key:${key}`];
  if (isUnspacedScript(key)) return keys;
  keys.push(`stem:${stemWord(key)}`);
  const letters = Array.from(key);
  if (letters.length < 5) return keys;

  // A one-edit pair shares a key after dropping at most one code point on each side.
  // This also finds transpositions. The resolver checks the distance and digits.
  keys.push(`edit:${key}`);
  for (let index = 0; index < letters.length; index += 1) {
    const shortened = letters.slice(0, index).concat(letters.slice(index + 1)).join('');
    keys.push(`edit:${shortened}`);
  }
  return keys;
}

function indexVocabulary(vocabulary: readonly TagUse[]): Map<string, TagUse[]> {
  const index = new Map<string, TagUse[]>();
  for (const row of vocabulary) {
    for (const key of new Set(lookupKeys(row.tag))) {
      const matches = index.get(key) ?? [];
      matches.push(row);
      index.set(key, matches);
    }
  }
  return index;
}

function matchVocabulary(words: string, index: ReadonlyMap<string, TagUse[]>): CandidateResolution | null {
  const key = tagKey(words);
  if (key === null) return null;
  const possible = new Set<TagUse>();
  for (const lookup of lookupKeys(key)) {
    for (const row of index.get(lookup) ?? []) possible.add(row);
  }
  const resolution = resolveTag(words, [...possible]);
  return resolution?.kind === 'existing' ? resolution : null;
}

/**
 * Finds vocabulary tags by the library's key, stem and one-edit rules. Reads whole spaced words or contiguous
 * graphemes in unspaced text. Spaces, tabs, dashes and underscores can join adjacent words; punctuation and line
 * breaks end a phrase. Each key keeps one span, favoring body text over metadata and stronger matches in a field.
 */
export function extractTagCandidates(
  item: TagCandidateInput,
  vocabulary: readonly TagUse[],
  options: TagCandidateOptions = {},
): TagCandidate[] {
  let remaining = Math.floor(options.maxChars ?? DEFAULT_MAX_CHARS);
  if (vocabulary.length === 0 || !(remaining > 0)) return [];

  const maxSegments = Math.min(TAG_MAX_CHARS, vocabulary.reduce(
    (max, { tag }) => Math.max(max, Array.from(tag).length + 1), 1,
  ));
  const index = indexVocabulary(vocabulary);
  const matches = new Map<string, TagCandidate>();
  // Repeated phrases only run the resolver once. Bound the cache for long texts with many distinct words.
  const cache = new Map<string, CandidateResolution | null>();
  for (const { value, ...field } of sources(item)) {
    const { text, segments, consumed } = scanTagSource(value, remaining);
    remaining -= consumed;

    for (let first = 0; first < segments.length; first += 1) {
      const { start } = segments[first];
      const limit = Math.min(first + maxSegments, segments.length);
      for (let last = first; last < limit; last += 1) {
        const { start: wordStart, end } = segments[last];
        if (last > first && !JOINABLE_GAP.test(text.slice(segments[last - 1].end, wordStart))) break;
        const words = text.slice(start, end);
        let match = cache.get(words);
        if (match === undefined) {
          match = matchVocabulary(words, index);
          if (cache.size < CACHE_LIMIT) cache.set(words, match);
        }
        if (match === null) continue;
        const previous = matches.get(match.tag);
        if (previous && (previous.span.field !== field.field || MATCH_ORDER[previous.via] <= MATCH_ORDER[match.via])) continue;
        matches.set(match.tag, { ...match, span: { ...field, text: words, start, end } });
      }
    }
    if (remaining <= 0) break;
  }
  return [...matches.values()];
}
