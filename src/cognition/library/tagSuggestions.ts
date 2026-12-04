import { extractTagCandidates, type TagCandidateInput, type TagCandidateOptions } from './tagCandidates.js';
import { findTagQuotes, tagLabelHeld, type TagQuote } from './tagEvidence.js';
import { extractTagKeywords } from './tagKeywords.js';
import { tagLanguageOf } from './tagLanguage.js';
import { extractTagPhrases } from './tagPhrases.js';
import { refusalOf } from './tagRefusal.js';
import { preferredTagOrder, resolveTag, TAG_SUGGESTIONS_MAX, type TagResolution, type TagUse } from './tags.js';

/** A label and its requested body quotes, subject to the same checks as an extracted candidate. */
export interface TagProposal {
  /** The label to resolve against the host's vocabulary. */
  label: string;
  /** One or two excerpts of the item's body text. */
  quotes: readonly string[];
}

/** Host choices and scan limits for one suggestion call. */
export interface TagSuggestionOptions extends TagCandidateOptions {
  /** Canonical keys the item already holds. */
  heldKeys?: readonly string[];
  /** Canonical keys a person declined for this item. */
  declinedKeys?: readonly string[];
  /** Supplied proposals in preference order. When omitted, the suggester derives phrase and keyword proposals. */
  proposals?: readonly TagProposal[];
}

/** A grounded proposal for the host to show. */
export interface TagSuggestion {
  /** Whether the proposal uses a vocabulary entry or offers a new label. */
  kind: TagResolution['kind'];
  /** Its canonical key. */
  tag: string;
  /** Its stored vocabulary spelling or normalized new label. */
  label: string;
  /** Verified evidence with offsets in the original body text. */
  quotes: readonly TagQuote[];
}

interface ResolvedProposal {
  resolution: TagResolution;
  quotes: readonly string[];
}

type TagExclusions = Pick<TagSuggestionOptions, 'heldKeys' | 'declinedKeys'>;

const NEW_TAG_LIMIT = 3;
const NEW_VOCABULARY_LIMIT = 500;
const CONTEXT_BOUNDARY = /[!?](?=\s|$)|(?<!\.)\.(?!\.)(?=\s|$)|[。！？]|\r?\n[\t ]*\r?\n/gu;
const ABBREVIATION = /\b(?:dr|mr|mrs|ms|mx|prof|rev|sr|jr|st|vs|fig|vol|no|e\.g|i\.e|a\.m|p\.m)\.$/iu;
const INITIALS = /\b(?:[A-Z]\.)+$/u;

/** Reads to the sentence or paragraph edges so a narrowed quote cannot hide a negation. */
function quoteContext(text: string, quote: TagQuote): string {
  let start = 0;
  let end = text.length;
  for (const boundary of text.matchAll(CONTEXT_BOUNDARY)) {
    const next = boundary.index + boundary[0].length;
    if (boundary[0] === '.') {
      const preceding = text.slice(Math.max(0, next - 12), next);
      if (ABBREVIATION.test(preceding) || INITIALS.test(preceding)) continue;
    }
    if (next <= quote.start) {
      start = next;
    } else if (next >= quote.end) {
      end = next;
      break;
    }
  }
  return text.slice(start, end);
}

/**
 * Verifies tag proposals against the body and ranks existing vocabulary tags before new ones.
 * An item gets up to five suggestions, including up to three new English labels when its vocabulary has at most
 * 500 keys. Each key appears at most once. Held and declined keys are excluded.
 */
export function suggestTags(
  item: TagCandidateInput,
  vocabulary: readonly TagUse[],
  options: TagSuggestionOptions = {},
): TagSuggestion[] {
  const proposals = options.proposals ?? (new Set(vocabulary.map(({ tag }) => tag)).size <= NEW_VOCABULARY_LIMIT
    ? bodyProposals(item, options)
    : []);
  const pending = [
    ...extractTagCandidates(item, vocabulary, options)
      .map(({ span, ...resolution }) => ({ resolution, quotes: [span.text] })),
    ...resolveProposals(proposals, vocabulary),
  ];
  return rankTagProposals(item.text, vocabulary, options, pending);
}

function bodyProposals(item: TagCandidateInput, options: TagCandidateOptions): TagProposal[] {
  const phrases = extractTagPhrases(item, options);
  const keywords = extractTagKeywords(item, options);
  const mixed = phrases.flatMap((phrase, index) => index < keywords.length ? [phrase, keywords[index]] : [phrase]);
  return mixed.concat(keywords.slice(phrases.length));
}

function resolveProposals(proposals: readonly TagProposal[], vocabulary: readonly TagUse[]): ResolvedProposal[] {
  return proposals.flatMap(({ label, quotes }) => {
    const resolution = resolveTag(label, vocabulary);
    return resolution === null ? [] : [{ resolution, quotes }];
  });
}

/** Checks supplied proposals with a rule for their verified quote contexts. Used by the model proposer. */
export function suggestProvidedTags(
  text: string,
  vocabulary: readonly TagUse[],
  proposals: readonly TagProposal[],
  options: TagExclusions,
  allowsContext: (context: string) => boolean,
): TagSuggestion[] {
  return rankTagProposals(text, vocabulary, options, resolveProposals(proposals, vocabulary), allowsContext);
}

function rankTagProposals(
  text: string,
  vocabulary: readonly TagUse[],
  options: TagExclusions,
  pending: ResolvedProposal[],
  allowsContext?: (context: string) => boolean,
): TagSuggestion[] {
  const excluded = new Set([...(options.heldKeys ?? []), ...(options.declinedKeys ?? [])]);

  const ordered = [...vocabulary].sort(preferredTagOrder);
  const rank = new Map(ordered.map(({ tag }, index) => [tag, index]));
  const rows = new Map(ordered.map((row) => [row.tag, row]));
  const priority = ({ resolution }: ResolvedProposal): number => rank.get(resolution.tag) ?? ordered.length;
  pending.sort((left, right) => priority(left) - priority(right));

  const allowNew = rank.size <= NEW_VOCABULARY_LIMIT
    && pending.some(({ resolution }) => resolution.kind === 'new')
    && tagLanguageOf(text) === 'en';
  let newCount = 0;
  const result: TagSuggestion[] = [];
  for (const { resolution: { kind, tag, label }, quotes: requested } of pending) {
    if (excluded.has(tag) || (kind === 'new' && (!allowNew || newCount >= NEW_TAG_LIMIT))) continue;
    const quotes = findTagQuotes(text, requested);
    if (quotes === null) continue;
    if (allowsContext && quotes.some((quote) => !allowsContext(quoteContext(text, quote)))) continue;
    if (kind === 'new') {
      if (!quotes.some((quote) => tagLabelHeld(label, [quote.text])
        && tagLabelHeld(label, [quoteContext(text, quote)]))) continue;
      if (refusalOf(label, [text]) !== null) continue;
      newCount += 1;
    } else {
      const row = rows.get(tag);
      // A verified excerpt must also contain a vocabulary match for the resolved tag.
      if (row === undefined || !quotes.some(({ text }) => extractTagCandidates({ text }, [row]).length > 0)) continue;
    }
    result.push({ kind, tag, label, quotes });
    excluded.add(tag);
    if (result.length === TAG_SUGGESTIONS_MAX) break;
  }
  return result;
}
