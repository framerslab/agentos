import { resolveTag, TAG_MAX_CHARS, type TagResolution, type TagUse } from './tags.js';
import { tagSegments } from './tokens.js';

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

function* sources(item: TagCandidateInput): Iterable<Source> {
  yield { field: 'text', value: item.text };
  if (item.title !== undefined) yield { field: 'title', value: item.title };
  for (const [headingIndex, value] of (item.headings ?? []).entries()) {
    yield { field: 'heading', headingIndex, value };
  }
  if (item.path != null) yield { field: 'path', value: item.path };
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
  const matches = new Map<string, TagCandidate>();
  // Repeated phrases only run the resolver once. Bound the cache for long texts with many distinct words.
  const cache = new Map<string, CandidateResolution | null>();
  for (const { value, ...field } of sources(item)) {
    const prefix = value.slice(0, remaining);
    const text = prefix.replace(/[\uD800-\uDBFF]$/u, '').normalize('NFC');
    remaining -= prefix.length;
    const segments = tagSegments(text, { wordSegmenter: null });
    // The cut may fall inside a word. Skip that final segment without looking beyond the budget.
    if (prefix.length < value.length && segments.at(-1)?.end === text.length) segments.pop();

    for (let first = 0; first < segments.length; first += 1) {
      const { start } = segments[first];
      const limit = Math.min(first + maxSegments, segments.length);
      for (let last = first; last < limit; last += 1) {
        const { start: wordStart, end } = segments[last];
        if (last > first && !JOINABLE_GAP.test(text.slice(segments[last - 1].end, wordStart))) break;
        const words = text.slice(start, end);
        let match = cache.get(words);
        if (match === undefined) {
          const resolution = resolveTag(words, vocabulary);
          match = resolution?.kind === 'existing' ? resolution : null;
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
