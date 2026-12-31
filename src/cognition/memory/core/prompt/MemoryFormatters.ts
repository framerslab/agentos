/**
 * @fileoverview Personality-specific memory formatting.
 *
 * Formats MemoryTrace objects into text appropriate for prompt injection,
 * with style adapted to the agent's personality:
 * - **structured** (high conscientiousness): a bullet that holds the trace's
 *   age and date, who said it, and its text, and nothing else:
 *   `- (26 days ago, 2026-10-13) They said: <text>`. Versions through 0.21.7
 *   wrote `- [episodic] <text> (<age>, <date> | <confidence> | relevance: 0.62 | tags: ...)`;
 *   the type tag, the confidence label, the relevance figure and the tags are
 *   no longer part of a line.
 * - **narrative** (high openness): flowing prose with associations
 * - **emotional** (high emotionality): includes emotional context annotations
 *
 * In every style a line says who said its text where the trace's provenance
 * tells: {@link THEIR_WORDS_PREFIX} on what the person said (sourceType
 * `user_statement` whose first tag is the role `user`, as a GMI's memory
 * bridge files a turn's input) and, in the memory block,
 * {@link OWN_WORDS_PREFIX} on the agent's own reply
 * ({@link asShownInMemoryBlock}). Every other trace carries no label: the
 * label is read, never guessed. A person's line gains the label only when the
 * words are the turn's own person's ({@link MemoryBlockPerson}): on a scope
 * several people's turns share, a line whose trace names another user, or no
 * user, carries none.
 *
 * A trace's content is rendered whole. Only a caller that passes
 * `maxChars` gets a shortened line: the content is cut at a word boundary so
 * the whole line fits `maxChars`, and ends with {@link MEMORY_CUT_MARKER}. A
 * cut never splits a surrogate pair. The cut form is for callers outside the
 * memory block: the prompt assembler passes no `maxChars`, and shows a trace
 * whole or leaves it out.
 *
 * Each line carries the trace's age and the UTC calendar date it was filed at
 * (`createdAt`: the `at` its write was given, else the time it was stored):
 * `just now`, `Nm ago` and `Nh ago` under a day; from a day on, the number of
 * UTC calendar days between the filed date and the date of `now`, as `Nd ago`
 * under a week and `N days ago` from a week on; then `, YYYY-MM-DD` (for
 * example `26 days ago, 2026-10-13`; a year past 9999 in ISO's expanded form,
 * `+275760-09-13`). A stored time with no calendar date, at or before the
 * epoch or past the last instant a Date holds, shows its age alone, and one
 * past that instant reads `just now`. A trace filed a minute or more after
 * `now` reads as ahead of it (`in 5d, 2023-05-30`). Counted in calendar days,
 * the age always agrees with the printed date.
 *
 * @module agentos/memory/prompt/MemoryFormatters
 */

import {
  isQuarantinedFromSemanticPromotion, PROVENANCE_AGREED_TAG, PROVENANCE_USER_ASSERTED_TAG,
} from '../types.js';
import type { MemoryBlockPerson, MemoryTrace, ScoredMemoryTrace } from '../types.js';
import { projectActiveClauseContent } from '../../retrieval/fact-supersession/AsyncFactSupersession.js';

export type FormattingStyle = 'structured' | 'narrative' | 'emotional';
type FormatTrace = MemoryTrace & Partial<Pick<ScoredMemoryTrace, 'retrievalScore'>>;

/** Options for {@link formatMemoryTrace}. */
export interface FormatMemoryTraceOptions {
  /** Label ordinary statements as assertions, preserving explicit agreement and quarantine. */
  speakerLabelStyle?: 'default' | 'provenance';
  /**
   * The longest line, in characters, the caller has room for. When the whole
   * line is longer, the content is cut at a word boundary to fit and ends with
   * {@link MEMORY_CUT_MARKER}; when even a short cut does not fit
   * ({@link MIN_CUT_CONTENT_CHARS} characters of content), the result is the
   * empty string. Omitted: the content is rendered whole. The memory block
   * never passes it: no line of the block is a trace cut to fit.
   */
  maxChars?: number;
  /** The time ages are measured from, in epoch ms. Defaults to `Date.now()`. */
  now?: number;
  /**
   * Whose turn the line is shown on ({@link MemoryBlockPerson}), which decides whether a person's line may say
   * {@link THEIR_WORDS_PREFIX}. Unset: a trace filed for a second user (`turnUserId`) carries no label, and what the
   * person said otherwise does.
   */
  person?: MemoryBlockPerson;
  /**
   * When `false` (default), projects out or annotates obsolete clauses recorded in
   * `supersededSlots` so current-state prompts never present superseded slot claims as live facts.
   * When `true` (historical-prior recall), renders `trace.content` verbatim.
   */
  includeSuperseded?: boolean;
}

/** Ends the content of a trace the formatter cut to fit a caller's `maxChars`. No line of the memory block carries it. */
export const MEMORY_CUT_MARKER = ' …[cut]';

/** The least content, in characters, worth keeping when a trace is cut. */
export const MIN_CUT_CONTENT_CHARS = 40;

/** Starts the content of a line that shows the agent's own earlier reply in the memory block. */
export const OWN_WORDS_PREFIX = 'You said: ';

/** Starts the text of a line that shows what the person said to the agent. */
export const THEIR_WORDS_PREFIX = 'They said: ';

/** Labels a person's assertion without endorsing it. */
export const USER_ASSERTED_PREFIX = 'User asserted: ';
/** Labels a supported agreement with this person. */
export const AGREED_PREFIX = 'Agreed: ';

/**
 * The tag a GMI's memory bridge files the person's message under: its role, the first of the tags it stamps (the
 * persona id and the user id follow).
 */
export const PERSON_STATEMENT_TAG = 'user';

/**
 * The tag a GMI's memory bridge files each reply under: its role, the first of the tags it stamps (the persona id and
 * the user id follow).
 */
export const OWN_REPLY_TAG = 'assistant';

/**
 * `trace` as the memory block shows it. A GMI files each reply as a semantic trace with sourceType `agent_inference`
 * and the tag {@link OWN_REPLY_TAG}, and earlier versions filed it the same way. The block shows such a trace as a past
 * exchange, never as a fact: an episodic trace whose content starts with {@link OWN_WORDS_PREFIX}. Every other trace is
 * returned as it is, an `agent_inference` trace without the tag (a conclusion a host filed itself) among them. The
 * trace in the store is not changed. What the person said is returned as it is too: its line gains
 * {@link THEIR_WORDS_PREFIX} when it is rendered ({@link formatMemoryTrace}), and its content is not changed.
 */
export function asShownInMemoryBlock<T extends MemoryTrace>(trace: T): T {
  if (trace.provenance?.sourceType !== 'agent_inference') return trace;
  if (!Array.isArray(trace.tags) || !trace.tags.includes(OWN_REPLY_TAG)) return trace;
  return { ...trace, type: 'episodic', content: `${OWN_WORDS_PREFIX}${trace.content}` };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** The last instant a `Date` holds (+275760-09-13), in epoch ms. */
const LATEST_DATE_MS = 8.64e15;

/**
 * The age of a timestamp: `just now`, `Nm ago` and `Nh ago` under a day; from
 * a day on, the UTC calendar days between the timestamp's date and `now`'s
 * date, as `Nd ago` under a week and `N days ago` from a week on, so a model
 * can count days and the age agrees with the date printed beside it. A
 * timestamp a minute or more after `now` (a memory filed at a time after the
 * recall's own) reads the same way ahead: `in Nm`, `in Nh`, `in Nd`,
 * `in N days`. A timestamp past the last instant a `Date` holds has no date
 * (a nanosecond epoch stored as milliseconds) and is told no age ahead: it
 * reads `just now`.
 */
function timeAgo(timestampMs: number, now: number): string {
  const elapsed = now - timestampMs;
  if (elapsed <= -MINUTE_MS && timestampMs <= LATEST_DATE_MS) {
    const ahead = Math.floor(-elapsed / MINUTE_MS);
    if (ahead < 60) return `in ${ahead}m`;
    const hours = Math.floor(ahead / 60);
    if (hours < 24) return `in ${hours}h`;
    const days = Math.floor(timestampMs / DAY_MS) - Math.floor(now / DAY_MS);
    if (days < 7) return `in ${days}d`;
    return `in ${days} days`;
  }
  const minutes = Math.floor(elapsed / MINUTE_MS);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(now / DAY_MS) - Math.floor(timestampMs / DAY_MS);
  if (days < 7) return `${days}d ago`;
  return `${days} days ago`;
}

/**
 * The UTC calendar date (YYYY-MM-DD) of a timestamp, or undefined when it has
 * none or lies outside the range a Date can hold (toISOString would throw).
 * A year past 9999 keeps its whole date in ISO's expanded form
 * (`+275760-09-13`): the part of the ISO string before its `T`.
 */
function calendarDate(timestampMs: number): string | undefined {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return undefined;
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return undefined;
  const iso = date.toISOString();
  return iso.slice(0, iso.indexOf('T'));
}

/**
 * The age of a timestamp with its UTC calendar date beside it, as the memory block dates a recalled trace:
 * `26 days ago, 2026-10-13`, or the age alone when the timestamp has no date.
 *
 * @param timestampMs - When the trace was stored, in epoch ms.
 * @param now - The time the age is measured from, in epoch ms.
 * @returns The age and the date.
 */
export function formatMemoryAge(timestampMs: number, now: number): string {
  const age = timeAgo(timestampMs, now);
  const date = calendarDate(timestampMs);
  return date ? `${age}, ${date}` : age;
}

/** The age of a trace with the date it was filed at (`createdAt`) beside it: `26 days ago, 2026-10-13`. */
function when(trace: FormatTrace, now: number): string {
  return formatMemoryAge(trace.createdAt, now);
}

/**
 * Who said `trace`'s text, as the start of its line's text: {@link THEIR_WORDS_PREFIX} on what the turn's person said,
 * and `''` on every other trace. What a person said is read from the trace's provenance: sourceType `user_statement`
 * and {@link PERSON_STATEMENT_TAG} as the first tag, which is how a GMI's memory bridge files a turn's input (a host
 * that files a trace that way through `AgentMemory.remember` or `encode` gets the label too). A fact a host filed
 * without the role tag, an observation, a consolidated or imported trace, an operator's note and a typed fact carry no
 * label. Whose words they are: a souled agent's mind files each person's words under that person's own key with the
 * side that said them (`filing.speaker`), which is read alone. Otherwise they are read from the trace's second user
 * (`turnUserId`) and the turn's `person`: a trace filed for a second user is labelled only on that user's own turn, and
 * on a scope several people's turns share (`person.sharedScope`) a trace with no second user is labelled on no turn,
 * since an anonymous turn and the session's own user file it alike. So a line never says the person said what they did
 * not. The agent's own reply carries its label in its content ({@link asShownInMemoryBlock}).
 */
function speakerLabel(trace: FormatTrace, { person, speakerLabelStyle }: FormatMemoryTraceOptions): string {
  if (trace.provenance?.sourceType !== 'user_statement') return '';
  if (!Array.isArray(trace.tags) || trace.tags[0] !== PERSON_STATEMENT_TAG) return '';
  const ownsLine = trace.filing
    ? trace.filing.speaker === 'user'
    : typeof trace.turnUserId === 'string' && trace.turnUserId !== ''
      ? trace.turnUserId === person?.turnUserId
      : person?.sharedScope !== true;
  if (!ownsLine) return '';
  const provenance = (trace.structuredData?.premiseGuard as { speakerProvenance?: unknown } | undefined)?.speakerProvenance;
  if (isQuarantinedFromSemanticPromotion(trace) || trace.tags.includes(PROVENANCE_USER_ASSERTED_TAG) || provenance === 'user_asserted') {
    return USER_ASSERTED_PREFIX;
  }
  if (trace.tags.includes(PROVENANCE_AGREED_TAG) || provenance === 'agreed') return AGREED_PREFIX;
  return speakerLabelStyle === 'provenance' ? USER_ASSERTED_PREFIX : THEIR_WORDS_PREFIX;
}

function valenceEmoji(valence: number): string {
  if (valence > 0.3) return '(+)';
  if (valence < -0.3) return '(-)';
  return '(~)';
}

/**
 * The first `maxChars` UTF-16 code units of `text`, one fewer when the last
 * would be the first half of a surrogate pair, so a cut never leaves a lone
 * surrogate.
 */
export function sliceWholeCodePoints(text: string, maxChars: number): string {
  const end = Math.max(0, Math.floor(maxChars));
  if (end >= text.length) return text;
  const last = text.charCodeAt(end - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, end - 1) : text.slice(0, end);
}

/**
 * The first `maxChars` characters of `content` or fewer, ending at a word
 * boundary when one falls in the second half of that span, and never inside
 * a surrogate pair.
 */
function cutAtWordBoundary(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content;
  const span = content.slice(0, maxChars + 1);
  const lastSpace = span.search(/\s\S*$/);
  const cut = lastSpace > maxChars / 2 ? span.slice(0, lastSpace) : sliceWholeCodePoints(content, maxChars);
  return cut.trimEnd();
}

/**
 * `content` cut at a word boundary so that it and {@link MEMORY_CUT_MARKER}
 * fit `maxChars`, ending with the marker; `''` when the cut would keep fewer
 * than {@link MIN_CUT_CONTENT_CHARS} characters.
 */
export function cutMemoryContent(content: string, maxChars: number): string {
  const room = Math.floor(maxChars) - MEMORY_CUT_MARKER.length;
  if (room < MIN_CUT_CONTENT_CHARS) return '';
  const cut = cutAtWordBoundary(content, room);
  if (cut.length < MIN_CUT_CONTENT_CHARS) return '';
  return `${cut}${MEMORY_CUT_MARKER}`;
}

// ---------------------------------------------------------------------------
// Formatters (each renders the content it is given, whole)
// ---------------------------------------------------------------------------

/**
 * The structured line: the trace's age and date, who said it, and its text. Its type, its stored confidence, its
 * retrieval score and its tags are not part of the line.
 */
function formatStructured(trace: FormatTrace, content: string, now: number, options: FormatMemoryTraceOptions): string {
  return `- (${when(trace, now)}) ${speakerLabel(trace, options)}${content}`;
}

function formatNarrative(trace: FormatTrace, content: string, now: number, options: FormatMemoryTraceOptions): string {
  let text = `${when(trace, now)}: ${speakerLabel(trace, options)}${content}`;
  if (trace.associatedTraceIds.length > 0) {
    text += ` [linked to ${trace.associatedTraceIds.length} other memories]`;
  }
  if (trace.entities.length > 0) {
    text += ` (involves: ${trace.entities.slice(0, 3).join(', ')})`;
  }
  return text;
}

function formatEmotional(trace: FormatTrace, content: string, now: number, options: FormatMemoryTraceOptions): string {
  const emoji = valenceEmoji(trace.emotionalContext.valence);
  const intensity = trace.emotionalContext.intensity;

  let text = `${emoji} ${when(trace, now)}: ${speakerLabel(trace, options)}${content}`;
  if (intensity > 0.6) {
    text += ` [strongly felt, mood: ${trace.emotionalContext.gmiMood}]`;
  } else if (intensity > 0.3) {
    text += ` [mood: ${trace.emotionalContext.gmiMood}]`;
  }
  return text;
}

const MAX_SUPERSESSION_SUFFIX_CHARS = 96;
const MAX_PROVENANCE_PART_CHARS = 40;

/**
 * Collapse ASCII/Unicode line separators and control characters (`<= U+0020`, `U+007F..U+009F`,
 * `U+2028`, `U+2029`) to single spaces in linear O(n) time without regular expressions.
 */
function sanitizeSingleLine(value: string): string {
  let out = '';
  let prevSpace = false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    const isWsOrCtrl =
      code <= 32 ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029;
    if (isWsOrCtrl) {
      if (!prevSpace && out.length > 0) {
        out += ' ';
        prevSpace = true;
      }
    } else {
      out += value[i];
      prevSpace = false;
    }
  }
  return prevSpace ? out.slice(0, -1) : out;
}

function readSupersededSlots(
  trace: Pick<MemoryTrace, 'supersededSlots' | 'structuredData'>,
): readonly string[] {
  if (Array.isArray(trace.supersededSlots) && trace.supersededSlots.length > 0) {
    return trace.supersededSlots.filter((s): s is string => typeof s === 'string' && s.length > 0);
  }
  const sd = trace.structuredData;
  if (sd && typeof sd === 'object') {
    const nested = (sd as { supersession?: unknown }).supersession;
    if (nested && typeof nested === 'object') {
      const slots = (nested as { supersededSlots?: unknown }).supersededSlots;
      if (Array.isArray(slots) && slots.length > 0) {
        return slots.filter((s): s is string => typeof s === 'string' && s.length > 0);
      }
    }
  }
  return [];
}

/**
 * Projects `trace.content` for ordinary (non-historical) current-memory rendering when
 * `trace` carries `supersededSlots` (slot-only supersession, `Codex P2 #3`).
 *
 * - Strips clauses matching superseded slot keys while preserving unaffected clauses
 *   (e.g. `"I live in NYC and work at Stripe"` -> `"I work at Stripe"`,
 *   `"I live in NYC. My dog is called Fido."` -> `"My dog is called Fido"`).
 * - Appends `[superseded slot: ...]` when an adjudicated slot could not be isolated to a
 *   deterministic clause so obsolete claims are never rendered unmarked as current state.
 * - Preserves `trace.content` verbatim when `options.includeSuperseded === true`.
 */
export function projectCurrentTraceContent(
  trace: Pick<MemoryTrace, 'content' | 'supersededSlots' | 'structuredData'>,
  options?: Pick<FormatMemoryTraceOptions, 'includeSuperseded'>,
): string {
  if (options?.includeSuperseded) return trace.content;
  const supersededSlots = readSupersededSlots(trace);
  if (supersededSlots.length === 0) return trace.content;

  const hasOwnWordsPrefix = trace.content.startsWith(OWN_WORDS_PREFIX);
  const rawBody = hasOwnWordsPrefix
    ? trace.content.slice(OWN_WORDS_PREFIX.length)
    : trace.content;

  const projected = projectActiveClauseContent(rawBody, supersededSlots);
  const cleanedSlots = supersededSlots
    .map((s) => sanitizeSingleLine(s))
    .filter((s) => s.length > 0)
    .slice(0, 4);
  const slotTag =
    cleanedSlots.length > 0 ? `[superseded slot: ${cleanedSlots.join(', ')}]` : '[superseded slot]';

  let nextBody: string;
  if (projected.strippedAny && !projected.allStripped && projected.text.length > 0) {
    // A clause was taken out and another marked one was not found: what is left may still state it.
    nextBody = projected.missed ? `${projected.text} ${slotTag}` : projected.text;
  } else if (projected.allStripped) {
    nextBody = slotTag;
  } else {
    nextBody = `${rawBody} ${slotTag}`;
  }
  return hasOwnWordsPrefix ? `${OWN_WORDS_PREFIX}${nextBody}` : nextBody;
}

/**
 * Compact inline provenance suffix (` [updated: X -> Y]`, capped at `<= 96` chars,
 * newlines stripped) rendered on winning traces carrying `supersedes` history.
 */
export function formatSupersessionSuffix(trace: Pick<MemoryTrace, 'content' | 'supersedes'>): string {
  if (!Array.isArray(trace.supersedes) || trace.supersedes.length === 0) return '';
  const latest = trace.supersedes[trace.supersedes.length - 1];
  if (!latest || typeof latest.previousValue !== 'string') return '';
  const prev = sliceWholeCodePoints(
    sanitizeSingleLine(latest.previousValue),
    MAX_PROVENANCE_PART_CHARS,
  );
  if (!prev) return '';
  const rawCurr =
    typeof latest.currentValue === 'string' && latest.currentValue.length > 0
      ? latest.currentValue
      : trace.content;
  const curr = sliceWholeCodePoints(sanitizeSingleLine(rawCurr), MAX_PROVENANCE_PART_CHARS);
  if (!curr) return '';
  const suffix = ` [updated: ${prev} -> ${curr}]`;
  return suffix.length <= MAX_SUPERSESSION_SUFFIX_CHARS
    ? suffix
    : `${sliceWholeCodePoints(suffix, MAX_SUPERSESSION_SUFFIX_CHARS - 1)}]`;
}

function render(trace: FormatTrace, style: FormattingStyle, content: string, now: number, options: FormatMemoryTraceOptions): string {
  const suffix = formatSupersessionSuffix(trace);
  switch (style) {
    case 'narrative':
      return formatNarrative(trace, content, now, options) + suffix;
    case 'emotional':
      return formatEmotional(trace, content, now, options) + suffix;
    case 'structured':
    default:
      return formatStructured(trace, content, now, options) + suffix;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * The length, in characters, of the line {@link formatMemoryTrace} renders for
 * a trace whole, without building it. The speaker label of a line that has
 * one is counted.
 */
export function memoryTraceLineLength(
  trace: FormatTrace,
  style: FormattingStyle,
  options: Pick<FormatMemoryTraceOptions, 'now' | 'person' | 'speakerLabelStyle' | 'includeSuperseded'> = {},
): number {
  const effectiveContent = projectCurrentTraceContent(trace, options);
  return render(trace, style, '', options.now ?? Date.now(), options).length + effectiveContent.length;
}

/**
 * Format a single memory trace according to the given style.
 *
 * The structured line is `- (<age>, <date>) <text>`; versions through 0.21.7
 * wrote `- [<type>] <text> (<age>, <date> | <confidence> | relevance: <score> | tags: <tags>)`.
 * In every style the text of what the person said (sourceType
 * `user_statement` whose first tag is {@link PERSON_STATEMENT_TAG}) starts
 * with {@link THEIR_WORDS_PREFIX} when the words are the person's of
 * `options.person`'s turn (see {@link FormatMemoryTraceOptions.person}); no
 * other trace gains a label here.
 *
 * Without `options.maxChars` the line carries the trace's whole content,
 * however long. Versions through 0.15.120 cut the content to about 300
 * characters (350 in the narrative style); a caller that relied on that bound
 * passes `maxChars`.
 *
 * With `options.maxChars` smaller than the whole line, the content is cut at
 * a word boundary (never inside a surrogate pair) so the line fits and ends
 * with {@link MEMORY_CUT_MARKER}, or the result is `''` when the cut would
 * keep fewer than {@link MIN_CUT_CONTENT_CHARS} characters of content.
 */
export function formatMemoryTrace(
  trace: FormatTrace,
  style: FormattingStyle,
  options: FormatMemoryTraceOptions = {},
): string {
  const now = options.now ?? Date.now();
  const { maxChars } = options;
  const effectiveContent = projectCurrentTraceContent(trace, options);
  if (maxChars === undefined) return render(trace, style, effectiveContent, now, options);

  const bare = render(trace, style, '', now, options).length;
  if (bare + effectiveContent.length <= maxChars) return render(trace, style, effectiveContent, now, options);

  const cut = cutMemoryContent(effectiveContent, Math.floor(maxChars) - bare);
  if (!cut) return '';
  return render(trace, style, cut, now, options);
}

/**
 * Format multiple traces, one line each, joined with newlines.
 *
 * Each line carries its trace's whole content, however long. Versions through
 * 0.15.120 cut each to about 300 characters (350 in the narrative style); a
 * caller that needs a bound calls {@link formatMemoryTrace} with `maxChars`.
 */
export function formatMemoryTraces(
  traces: FormatTrace[],
  style: FormattingStyle,
  options: Pick<FormatMemoryTraceOptions, 'now' | 'person' | 'speakerLabelStyle' | 'includeSuperseded'> = {},
): string {
  return traces.map((t) => formatMemoryTrace(t, style, options)).join('\n');
}
