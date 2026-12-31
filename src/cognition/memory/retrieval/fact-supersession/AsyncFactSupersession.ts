/**
 * @file AsyncFactSupersession.ts
 * @description Decoupled, browser-safe post-turn `(subject, predicate)` fact supersession
 * worker (`0 ms` query-time LLM overhead).
 *
 * Design invariants:
 * - **Zero Node built-ins (`F14`):** Safe for Node, browsers, workers, and WebViews.
 * - **Zero backtracking regular expressions:** All tokenization, cue detection, and deterministic
 *   slot extraction run in guaranteed linear `O(n)` time.
 * - **Decoupled & 0-LLM by default (`F11`):** Runs independently of `consolidation.enabled`;
 *   never auto-inherits `reflector.llmInvoker` or `featureDetectionLlmInvoker`.
 * - **True singleton exclusivity (`F15`):** Zero-LLM deterministic supersession is restricted to
 *   the 5 true singletons (`livesIn`, `worksAt`, `studiesAt`, `isNamed`, `marriedTo`).
 * - **Multi-fact slot preservation (`F10`):** Updating one slot on a multi-fact trace uses
 *   `mode: 'slot-only'` (`supersededSlots`) so surviving unrelated facts remain recallable.
 * - **Symmetric user & mind-filing fence (`F15`):** Enforces identical `(scope, scopeId)`,
 *   `(a.turnUserId ?? null) === (b.turnUserId ?? null)`, and matching `filing.subject`.
 * - **Clean shutdown (`F11`):** `stop()` clears all debounce timers, aborts in-flight LLM calls
 *   immediately, refuses late `enqueue()` calls, and `waitForIdle()` drains before store disposal.
 *
 * @module agentos/memory/retrieval/fact-supersession/AsyncFactSupersession
 */

import type { AsyncSupersessionConfig } from '../../core/config.js';
import type {
  MemoryScope,
  MemoryTrace,
  TraceFactSlot,
  TraceSupersessionRecord,
} from '../../core/types.js';
import { isQuarantinedFromSemanticPromotion } from '../../core/types.js';
import {
  canonicalizeSubject,
  isValidPredicate,
} from '../fact-graph/canonicalization.js';
import type { FactStore } from '../fact-graph/FactStore.js';
import type { IMemoryGraph } from '../graph/IMemoryGraph.js';
import type { MemoryStore } from '../store/MemoryStore.js';

/**
 * Restricted set of true singleton predicates eligible for zero-LLM deterministic supersession (`F15`).
 * Multi-valued predicates (`decidedOn`, `identifiesAs`, `drives`, `prefers`, etc.) require explicit
 * LLM adjudication so concurrent decisions, identities, or vehicles are never overwritten blindly.
 */
export const EXCLUSIVE_PREDICATES: ReadonlySet<string> = new Set<string>([
  'livesIn',
  'worksAt',
  'studiesAt',
  'isNamed',
  'marriedTo',
]);

const POSITIVE_PREFERENCE_PREDICATES: ReadonlySet<string> = new Set(['prefers']);
const NEGATIVE_PREFERENCE_PREDICATES: ReadonlySet<string> = new Set(['dislikes', 'avoids']);

const ADDITIVE_SINGLE_WORDS: ReadonlySet<string> = new Set([
  'also',
  'too',
  'second',
  'another',
  'both',
]);

const MIND_CHANGE_SINGLE_WORDS: ReadonlySet<string> = new Set([
  'actually',
  'switched',
  'stopped',
  'quit',
  'dropped',
  'cancelled',
  'canceled',
]);

const LEADING_DISCOURSE_PREFIXES: readonly string[] = [
  'actually, ',
  'actually ',
  'well, ',
  'honestly, ',
  'by the way, ',
  'btw, ',
  'update: ',
  'fyi, ',
  'note: ',
];

const TRAILING_TEMPORAL_QUALIFIERS: readonly string[] = [
  ' right now',
  ' last week',
  ' last month',
  ' last year',
  ' this week',
  ' this month',
  ' this year',
  ' yesterday',
  ' recently',
  ' anymore',
  ' instead',
  ' today',
  ' now',
];

interface PhraseRule {
  readonly prefix: string;
  readonly predicate: string;
  readonly requiresInheritedUser?: boolean;
}

const FIRST_PERSON_PHRASE_RULES: readonly PhraseRule[] = [
  // --- True singletons (EXCLUSIVE_PREDICATES) ---
  { prefix: 'i currently live in ', predicate: 'livesIn' },
  { prefix: 'i now live in ', predicate: 'livesIn' },
  { prefix: "i'm moving to ", predicate: 'livesIn' },
  { prefix: 'i am moving to ', predicate: 'livesIn' },
  { prefix: "i'm living in ", predicate: 'livesIn' },
  { prefix: 'i am living in ', predicate: 'livesIn' },
  { prefix: 'i just moved to ', predicate: 'livesIn' },
  { prefix: 'i relocated to ', predicate: 'livesIn' },
  { prefix: 'i moved to ', predicate: 'livesIn' },
  { prefix: 'i live in ', predicate: 'livesIn' },
  { prefix: 'i reside in ', predicate: 'livesIn' },
  { prefix: "i'm based in ", predicate: 'livesIn' },
  { prefix: 'i am based in ', predicate: 'livesIn' },
  { prefix: 'my current address is ', predicate: 'livesIn' },
  { prefix: 'my current city is ', predicate: 'livesIn' },
  { prefix: 'my home city is ', predicate: 'livesIn' },
  { prefix: 'my address is ', predicate: 'livesIn' },

  { prefix: 'i currently work at ', predicate: 'worksAt' },
  { prefix: 'i currently work for ', predicate: 'worksAt' },
  { prefix: 'i now work at ', predicate: 'worksAt' },
  { prefix: 'i now work for ', predicate: 'worksAt' },
  { prefix: 'i started working at ', predicate: 'worksAt' },
  { prefix: 'i started working for ', predicate: 'worksAt' },
  { prefix: "i'm working at ", predicate: 'worksAt' },
  { prefix: 'i am working at ', predicate: 'worksAt' },
  { prefix: "i'm working for ", predicate: 'worksAt' },
  { prefix: 'i am working for ', predicate: 'worksAt' },
  { prefix: 'i took a job at ', predicate: 'worksAt' },
  { prefix: 'i got a job at ', predicate: 'worksAt' },
  { prefix: 'i work at ', predicate: 'worksAt' },
  { prefix: 'i work for ', predicate: 'worksAt' },
  { prefix: 'i joined ', predicate: 'worksAt' },
  { prefix: 'my employer is ', predicate: 'worksAt' },
  { prefix: 'my company is ', predicate: 'worksAt' },

  { prefix: "i'm studying at ", predicate: 'studiesAt' },
  { prefix: 'i am studying at ', predicate: 'studiesAt' },
  { prefix: 'i go to school at ', predicate: 'studiesAt' },
  { prefix: 'i enrolled at ', predicate: 'studiesAt' },
  { prefix: 'i study at ', predicate: 'studiesAt' },
  { prefix: 'i attend ', predicate: 'studiesAt' },

  { prefix: 'my full name is ', predicate: 'isNamed' },
  { prefix: 'my name is ', predicate: 'isNamed' },
  { prefix: 'i am named ', predicate: 'isNamed' },
  { prefix: "i'm named ", predicate: 'isNamed' },
  { prefix: 'i go by ', predicate: 'isNamed' },
  { prefix: 'call me ', predicate: 'isNamed' },

  { prefix: "i'm married to ", predicate: 'marriedTo' },
  { prefix: 'i am married to ', predicate: 'marriedTo' },
  { prefix: 'i got married to ', predicate: 'marriedTo' },
  { prefix: 'i married ', predicate: 'marriedTo' },
  { prefix: "my spouse's name is ", predicate: 'marriedTo' },
  { prefix: "my wife's name is ", predicate: 'marriedTo' },
  { prefix: "my husband's name is ", predicate: 'marriedTo' },
  { prefix: 'my spouse’s name is ', predicate: 'marriedTo' },
  { prefix: 'my wife’s name is ', predicate: 'marriedTo' },
  { prefix: 'my husband’s name is ', predicate: 'marriedTo' },
  // Keep these phrases to locate clauses marked by earlier versions.
  { prefix: 'my spouse is ', predicate: 'marriedTo' },
  { prefix: 'my wife is ', predicate: 'marriedTo' },
  { prefix: 'my husband is ', predicate: 'marriedTo' },

  // --- Non-exclusive closed-schema predicates (require explicit LLM adjudication to supersede) ---
  { prefix: 'i decided to use ', predicate: 'decidedOn' },
  { prefix: 'we decided to use ', predicate: 'decidedOn' },
  { prefix: 'i decided on ', predicate: 'decidedOn' },
  { prefix: 'we decided on ', predicate: 'decidedOn' },
  { prefix: 'i settled on ', predicate: 'decidedOn' },

  { prefix: 'i identify as ', predicate: 'identifiesAs' },

  { prefix: 'i drive a ', predicate: 'drives' },
  { prefix: 'i drive an ', predicate: 'drives' },
  { prefix: 'i drive ', predicate: 'drives' },

  { prefix: "i don't like ", predicate: 'dislikes' },
  { prefix: 'i do not like ', predicate: 'dislikes' },
  { prefix: 'i dislike ', predicate: 'dislikes' },
  { prefix: 'i hate ', predicate: 'dislikes' },

  { prefix: 'i stay away from ', predicate: 'avoids' },
  { prefix: 'i avoid ', predicate: 'avoids' },

  { prefix: 'my favorite is ', predicate: 'prefers' },
  { prefix: 'i prefer ', predicate: 'prefers' },
  { prefix: 'i like ', predicate: 'prefers' },
  { prefix: 'i love ', predicate: 'prefers' },

  { prefix: "i'm allergic to ", predicate: 'allergicTo' },
  { prefix: 'i am allergic to ', predicate: 'allergicTo' },
  { prefix: 'i have a pet ', predicate: 'ownsPet' },
  { prefix: 'i committed to ', predicate: 'commitsTo' },
  { prefix: 'i commit to ', predicate: 'commitsTo' },
  { prefix: 'i believe ', predicate: 'believes' },

  // --- Subject-ellipsis continuations after coordinating "and" (e.g. "I live in NYC and work at Stripe") ---
  { prefix: 'started working at ', predicate: 'worksAt', requiresInheritedUser: true },
  { prefix: 'started working for ', predicate: 'worksAt', requiresInheritedUser: true },
  { prefix: 'currently work at ', predicate: 'worksAt', requiresInheritedUser: true },
  { prefix: 'working at ', predicate: 'worksAt', requiresInheritedUser: true },
  { prefix: 'working for ', predicate: 'worksAt', requiresInheritedUser: true },
  { prefix: 'work at ', predicate: 'worksAt', requiresInheritedUser: true },
  { prefix: 'work for ', predicate: 'worksAt', requiresInheritedUser: true },
  { prefix: 'live in ', predicate: 'livesIn', requiresInheritedUser: true },
  { prefix: 'living in ', predicate: 'livesIn', requiresInheritedUser: true },
  { prefix: 'moved to ', predicate: 'livesIn', requiresInheritedUser: true },
  { prefix: 'moving to ', predicate: 'livesIn', requiresInheritedUser: true },
  { prefix: 'based in ', predicate: 'livesIn', requiresInheritedUser: true },
  { prefix: 'reside in ', predicate: 'livesIn', requiresInheritedUser: true },
  { prefix: 'studying at ', predicate: 'studiesAt', requiresInheritedUser: true },
  { prefix: 'study at ', predicate: 'studiesAt', requiresInheritedUser: true },
  { prefix: 'enrolled at ', predicate: 'studiesAt', requiresInheritedUser: true },
  { prefix: 'married to ', predicate: 'marriedTo', requiresInheritedUser: true },
  { prefix: 'married ', predicate: 'marriedTo', requiresInheritedUser: true },
  { prefix: 'decided on ', predicate: 'decidedOn', requiresInheritedUser: true },
  { prefix: 'identify as ', predicate: 'identifiesAs', requiresInheritedUser: true },
  { prefix: 'drive a ', predicate: 'drives', requiresInheritedUser: true },
  { prefix: 'drive an ', predicate: 'drives', requiresInheritedUser: true },
  { prefix: 'drive ', predicate: 'drives', requiresInheritedUser: true },
  { prefix: 'prefer ', predicate: 'prefers', requiresInheritedUser: true },
  { prefix: 'dislike ', predicate: 'dislikes', requiresInheritedUser: true },
  { prefix: 'avoid ', predicate: 'avoids', requiresInheritedUser: true },
];

const CONJUNCTION_CONTINUATION_PREFIXES: readonly string[] = [
  'i ',
  "i'm ",
  'my ',
  'we ',
  ...FIRST_PERSON_PHRASE_RULES.filter((r) => r.requiresInheritedUser).map((r) => r.prefix),
];

const ADJUDICATION_SYSTEM_PROMPT = `You adjudicate memory fact supersession between ONE newly encoded memory trace and older candidate traces in the same user scope.

Rules:
1. Report a supersession ONLY when the new trace explicitly retracts, replaces, or updates an older claim by the same speaker (e.g., mind change, switched preference/decision, stopped/no longer true).
2. Complementary or additive facts (e.g., choosing React for frontend AND Postgres for database, owning two vehicles, liking two foods) do NOT supersede each other.
3. Never report a loserId that is not listed in the candidates.
4. Set "loserHasOtherLiveFacts": true when the older trace ALSO states another unrelated fact that was NOT updated by the new trace; otherwise false.
5. Keep "previousValue" and "currentValue" concise literal values/phrases (<= 60 characters).
6. Return JSON only:
{"supersessions":[{"loserId":"...","factKey":"user:prefers","previousValue":"...","currentValue":"...","loserHasOtherLiveFacts":false,"reason":"..."}]}`;

/** Options for constructing {@link AsyncFactSupersession}. */
export interface AsyncFactSupersessionOptions {
  store: MemoryStore;
  graph?: () => IMemoryGraph | null;
  factStore?: FactStore | null;
  config?: AsyncSupersessionConfig;
}

/** Summary telemetry returned by {@link AsyncFactSupersession.flush} and {@link AsyncFactSupersession.sweepAllKnownScopes}. */
export interface SupersessionCycleResult {
  scopesProcessed: number;
  tracesInspected: number;
  supersessionsApplied: number;
  slotOnlyUpdates: number;
  llmCalls: number;
}

interface AdjudicatedSupersessionItem {
  loserId: string;
  factKey?: string;
  previousValue: string;
  currentValue: string;
  loserHasOtherLiveFacts: boolean;
  reason?: string;
}

/** Canonical `${subject}:${predicate}` key for a {@link TraceFactSlot}. */
export function canonicalSlotKey(slot: Pick<TraceFactSlot, 'subject' | 'predicate'>): string {
  return `${canonicalizeSubject(slot.subject)}:${slot.predicate}`;
}

/** Linear O(n) lowercase ASCII alphanumeric word tokenizer (zero regular expressions). */
export function tokenizeLowerWords(text: string): string[] {
  const words: string[] = [];
  if (!text) return words;
  const lower = text.toLowerCase();
  let start = -1;
  for (let i = 0; i < lower.length; i++) {
    const code = lower.charCodeAt(i);
    const isWordChar =
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 95;
    if (isWordChar) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      words.push(lower.slice(start, i));
      start = -1;
    }
  }
  if (start !== -1) {
    words.push(lower.slice(start));
  }
  return words;
}

/** Collapse whitespace runs to single spaces and trim ends in O(n) time. */
function normalizeInlineWhitespace(text: string): string {
  let out = '';
  let prevSpace = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const isWs = code === 32 || code === 9 || code === 10 || code === 13;
    if (isWs) {
      if (!prevSpace && out.length > 0) {
        out += ' ';
        prevSpace = true;
      }
    } else {
      out += text[i];
      prevSpace = false;
    }
  }
  return prevSpace ? out.slice(0, -1) : out;
}

/** Trim ASCII punctuation and whitespace from start/end of a phrase in O(n) time. */
function trimSpanPunctuation(text: string): string {
  let start = 0;
  let end = text.length;
  const isTrimChar = (ch: string): boolean =>
    ch === ' ' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === '\r' ||
    ch === '.' ||
    ch === ',' ||
    ch === '!' ||
    ch === '?' ||
    ch === ';' ||
    ch === ':' ||
    ch === '"' ||
    ch === "'";
  while (start < end && isTrimChar(text[start]!)) start++;
  while (end > start && isTrimChar(text[end - 1]!)) end--;
  return text.slice(start, end);
}

/** Clean an extracted object value while preserving original casing. */
function cleanExtractedObject(raw: string, truncate = true): string {
  let cleaned = trimSpanPunctuation(normalizeInlineWhitespace(raw));
  if (!cleaned) return '';
  const lower = cleaned.toLowerCase();
  for (const suffix of TRAILING_TEMPORAL_QUALIFIERS) {
    if (lower.endsWith(suffix) && cleaned.length > suffix.length) {
      cleaned = trimSpanPunctuation(cleaned.slice(0, cleaned.length - suffix.length));
      break;
    }
  }
  if (truncate && cleaned.length > 80) {
    cleaned = trimSpanPunctuation(cleaned.slice(0, 80));
  }
  return cleaned;
}

// Calendar words often carry a capital even in ordinary prose. A few ambiguous
// names (May, Friday) are safer to miss than to infer from a request to call.
const TIME_WORDS = new Set([
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
  'september', 'october', 'november', 'december',
  'now', 'later', 'today', 'tonight', 'tomorrow', 'yesterday', 'soon', 'noon', 'midnight',
  'morning', 'afternoon', 'evening', 'night', 'weekend', 'eve',
  'christmas', 'easter', 'thanksgiving', 'asap', 'eod', 'eob', 'cob',
]);
// A few ordinary complements of these phrases also occur with an initial capital.
const AMBIGUOUS_WORDS = new Set([
  'a', 'an', 'the', 'bus', 'gym', 'couch', 'church', 'mass', 'pregnant', 'hiring', 'free', 'home', 'hell',
  'back', 'maybe', 'he', 'him', 'she', 'her', 'they', 'them', "new year's eve", "new year's day",
]);
const NAME_CONNECTORS = new Set([
  'of', 'the', 'de', 'del', 'la', 'van', 'von', 'da', '&',
  'der', 'den', 'dos', 'das', 'du', 'ten', 'al', 'bin', 'and',
  'am', 'an', 'auf', 'di', 'do', 'e', 'el', 'las', 'le', 'les', 'los', 'on', 'op', 'sur', 'upon', 'y',
]);
const COMPANY_SUFFIX = /^(?:inc|ltd|llc|llp|corp|co|gmbh|plc|sa|ag)\.?$/i;
/** What can follow a place, an employer or a school and say more about it. "Google headquarters" is not taken apart. */
const AFTER_A_PLACE = new Set([
  'after', 'around', 'at', 'because', 'before', 'by', 'close', 'during', 'full-time', 'in', 'near', 'on', 'remotely',
  'since', 'so', 'to', 'until', 'when', 'where', 'which', 'while',
]);
const MONTH_OR_DAY = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|' +
  'oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|(?:mon|tues|wednes|thurs|fri|satur|sun)days?';
/** The time a statement gives behind the name: "in May", "last week", "on July 4", "at the end of the year", "two years ago". */
const WHEN = new RegExp(
  '^(?:(?:right )?now|today|yesterday|recently|again|already|finally|instead|permanently|soon|these days|at the moment' +
    '|(?:\\S+ ){1,3}ago' +
    '|(?:(?:back|early|late|since|on|in|at|the|start|beginning|middle|end|of|last|next|this|\\d{1,2}(?:st|nd|rd|th)) ){0,6}' +
    `(?:${MONTH_OR_DAY}|spring|summer|autumn|fall|winter|week|month|year|decade|\\d{4})(?: \\d{1,2}(?:st|nd|rd|th)?)?(?:,? \\d{4})?` +
    ')(?=$|[ ,.])[ ,.]*',
  'i',
);
/** One shift or an afternoon at a table does not make a place somebody's employer. */
const ONE_DAY = /\b(?:today|tonight|tomorrow|yesterday|right now|this (?:morning|afternoon|evening|week)|in the (?:morning|afternoon|evening))\b/i;

/** A part of a day, a date or an hour: "Monday", "July 4", "9 AM", "next Friday". */
function isTimeWord(word: string): boolean {
  const lower = word.toLowerCase().replace(/[.,]$/, '');
  return !/\D/.test(lower) || /^(?:\d{1,2}(?::\d\d)?(?:am|pm)|am|pm|next|this|last)$/.test(lower) ||
    TIME_WORDS.has(lower) || (lower.endsWith('s') && TIME_WORDS.has(lower.slice(0, -1)));
}

/** The part of a word a name can hold: up to an emoji, a bracket, a comma or any other sign. */
function namePart(word: string): string {
  return /^[\p{L}\p{M}\d.'’&/-]*/u.exec(word)![0];
}

/** A word written as a name is: with a capital somewhere, or a number beside one. */
function isNameWord(word: string): boolean {
  const part = namePart(word);
  return /^\d+$/.test(part) || (/[\p{Lu}\p{Lt}]/u.test(part) && !/^[&/]|[&/]$/.test(part));
}

/** How many joining words stand at `at` inside a name ("von der" Leyen). None when no name goes on after them. */
function connectorsAt(words: readonly string[], at: number): number {
  let next = at;
  while (next < words.length && NAME_CONNECTORS.has(words[next]!)) next++;
  const goesOn = next < words.length && isNameWord(words[next]!) && !(words[next - 1] === 'on' && isTimeWord(words[next]!));
  return goesOn ? next - at : 0;
}

/**
 * The name a phrase gives, or undefined when its words are not written as one. It is the run of name words after the
 * phrase, and what follows it must be something that can follow a name: a time, a reason, company, a remark behind a
 * comma or in brackets, an emoji. `more` tells that the sentence says more than the name and a time.
 */
function readName(raw: string, predicate: string, prefix: string): { name: string; more: boolean } | undefined {
  if (predicate === 'marriedTo' && prefix.endsWith(' is ') && !prefix.endsWith(' name is ')) return undefined;
  if (/\bwork(?:ing)? (?:at|for) $/.test(prefix) && !prefix.includes('started ') && ONE_DAY.test(raw)) return undefined;
  // People also join calls, lunches and clubs.
  const joined = prefix === 'i joined ';
  if (joined && / for /i.test(raw)) return undefined;
  const ofPerson = predicate === 'isNamed' || predicate === 'marriedTo';

  // A name has 80 characters at most. The rest of the sentence only has to begin like one that can follow it.
  const words = trimSpanPunctuation(normalizeInlineWhitespace(raw.slice(0, 200).replace(/[™®©"“”]/g, ''))).split(' ');
  const parts: string[] = [];
  let at = 0;
  let rest = '';
  if (words.length > 1 && words[0]!.toLowerCase() === 'the') parts.push(words[at++]!);
  const first = at;
  while (at < words.length) {
    const connectors = at > first ? connectorsAt(words, at) : 0;
    if (connectors > 0) {
      parts.push(...words.slice(at, at + connectors));
      at += connectors;
    }
    const word = words[at]!;
    const next = words[at + 1] ?? '';
    // "2 years ago" is no part of the name, "Studio 54" is one.
    if (!isNameWord(word) || (/^\d+$/.test(word) && /^(?:hour|day|week|month|year)s?\b/i.test(next))) break;
    const part = namePart(word);
    if (ofPerson && part.includes('/')) return undefined;
    at++;
    const goesOn = word === `${part},` && ((predicate === 'livesIn' && isNameWord(next)) || COMPANY_SUFFIX.test(next));
    parts.push(goesOn ? word : part);
    if (part !== word && !goesOn) {
      rest = `${word.slice(part.length)} `;
      break;
    }
  }
  rest = (rest + words.slice(at).join(' ')).trim();

  const name = cleanExtractedObject(parts.join(' '), false);
  if (name.length > 80 || !/[\p{Lu}\p{Lt}]/u.test(name)) return undefined;
  const plain = name.toLowerCase().replace(/^the /, '');
  if (plain.split(' ').every(isTimeWord) || AMBIGUOUS_WORDS.has(plain)) return undefined;

  if (!rest) return { name, more: false };
  if (/^[^\p{L}\p{N}]/u.test(rest)) return { name, more: /[\p{L}\p{N}]/u.test(rest) };
  const word = rest.split(' ', 1)[0]!.toLowerCase();
  if (word === 'as' || word === 'from' || word === 'with' || word === 'for') return { name, more: true };
  // "Call me Kim in May" asks for a call, and "I go by Uber to work" names a ride.
  if (prefix === 'call me ' || prefix === 'i go by ') return undefined;
  if (WHEN.test(rest)) return { name, more: rest.replace(WHEN, '') !== '' };
  if (word === 'and' || word === 'but') return { name, more: true };
  return !ofPerson && !joined && AFTER_A_PLACE.has(word) ? { name, more: true } : undefined;
}

/** Linear O(n) check for additive cues (`also`, `too`, `as well`, `second`, `another`, `part-time`, `both`). */
export function hasAdditiveCue(text: string): boolean {
  const words = tokenizeLowerWords(text);
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (ADDITIVE_SINGLE_WORDS.has(w)) return true;
    if (i + 1 < words.length) {
      const next = words[i + 1]!;
      if ((w === 'as' && next === 'well') || (w === 'part' && next === 'time')) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Linear O(n) check for explicit mind-change / retraction cues
 * (`actually`, `changed my mind`, `no longer`, `switched`, `instead of`, `stopped`, `quit`,
 * `not ... anymore`, `moved from`, `used to`, `dropped`, `cancelled`).
 */
export function hasMindChangeCue(text: string): boolean {
  const words = tokenizeLowerWords(text);
  if (words.length === 0) return false;

  let sawNegation = text.toLowerCase().includes("n't ");
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (w === 'not' || w === 'never') sawNegation = true;
    if (w === 'anymore' && sawNegation) return true;
    if (MIND_CHANGE_SINGLE_WORDS.has(w)) return true;

    if (i + 1 < words.length) {
      const next = words[i + 1]!;
      if (
        (w === 'no' && next === 'longer') ||
        (w === 'instead' && next === 'of') ||
        (w === 'moved' && next === 'from') ||
        (w === 'used' && next === 'to') ||
        (w === 'changed' && next === 'from') ||
        (w === 'rather' && next === 'than')
      ) {
        return true;
      }
    }
    if (
      i + 2 < words.length &&
      w === 'changed' &&
      words[i + 1] === 'my' &&
      words[i + 2] === 'mind'
    ) {
      return true;
    }
  }
  return false;
}

export interface ClauseSegment {
  text: string;
  sentenceIndex: number;
  continuesSentence: boolean;
  isQuestion: boolean;
}

export interface ExtractedClauseSlot {
  slot: TraceFactSlot;
  clauseIndex: number;
  /** Set when the value is not written as a name. Only the search for a marked clause takes one. */
  unnamed?: true;
}

export interface DeterministicExtractionAnalysis {
  clauses: ClauseSegment[];
  clauseSlots: ExtractedClauseSlot[];
  slots: TraceFactSlot[];
  /**
   * True iff `content` produced at least one clause and EVERY clause yielded a recognized
   * deterministic fact slot (zero unrecognized clauses). Prevents whole-trace supersession
   * from hiding unrecognized sentences such as `"My dog is called Fido."` (`Codex P1 #1`).
   */
  allClausesRecognized: boolean;
  /** Clauses whose fact shares the clause with something else ("I live in Lisbon with my daughter Ana"). */
  mixedClauses: ReadonlySet<number>;
}

const NON_TERMINAL_ABBREVIATIONS: ReadonlySet<string> = new Set([
  'st',
  'dr',
  'mr',
  'mrs',
  'ms',
  'prof',
  'mt',
  'ft',
  'ste',
  'apt',
  'dept',
  'univ',
  'vs',
  'no',
  'fig',
]);

const ORG_SUFFIX_ABBREVIATIONS: ReadonlySet<string> = new Set([
  'inc',
  'ltd',
  'corp',
  'co',
  'llc',
  'plc',
  'jr',
  'sr',
  'etc',
]);

const NEW_SENTENCE_STARTER_PREFIXES: readonly string[] = [
  'i ',
  "i'm ",
  'my ',
  'we ',
  'our ',
  'he ',
  'she ',
  'they ',
  'it ',
  'the ',
  'this ',
  'that ',
  'actually',
  'update:',
  'note:',
];

function isAsciiLetterOrDigit(code: number): boolean {
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57)
  );
}

function isSentenceBoundaryPeriod(content: string, dotIndex: number, segStart: number): boolean {
  const nextIdx = dotIndex + 1;
  if (nextIdx >= content.length) return true;
  const nextChar = content[nextIdx]!;
  // Internal dot without trailing whitespace (e.g. "U.S.", "Node.js", "3.14", "frame.dev")
  if (nextChar !== ' ' && nextChar !== '\t' && nextChar !== '\n' && nextChar !== '\r') {
    return false;
  }

  // Extract lowercase word immediately preceding the period.
  let wordEnd = dotIndex;
  while (wordEnd > segStart && content[wordEnd - 1] === '.') {
    wordEnd--;
  }
  let wordStart = wordEnd;
  while (wordStart > segStart && isAsciiLetterOrDigit(content.charCodeAt(wordStart - 1))) {
    wordStart--;
  }
  const prevWord = content.slice(wordStart, wordEnd).toLowerCase();
  if (!prevWord) return true;

  // Single-letter initial (e.g. "J. K. Rowling", "U. S. Bank") or title/place prefix ("St. Louis", "Dr. Smith")
  if (prevWord.length === 1 || NON_TERMINAL_ABBREVIATIONS.has(prevWord)) {
    return false;
  }

  // Dotted acronym ending before space (e.g. "U.S. Bank" where '.' precedes 'U')
  if (wordStart > segStart && content[wordStart - 1] === '.') {
    return false;
  }

  if (ORG_SUFFIX_ABBREVIATIONS.has(prevWord)) {
    const afterSpace = content.slice(nextIdx).trimStart().toLowerCase();
    if (!afterSpace) return true;
    return NEW_SENTENCE_STARTER_PREFIXES.some((prefix) => afterSpace.startsWith(prefix));
  }

  return true;
}

/**
 * Splits text into sentence and coordinating-conjunction clauses in guaranteed linear `O(n)`
 * time without regular expressions.
 *
 * - Preserves abbreviations (`"St. Louis"`, `"Dr. Smith"`, `"U.S."`, `"Acme Inc."`).
 * - Marks interrogative sentences (`?`) with `isQuestion: true` so questions never trigger
 *   deterministic state updates.
 * - Uses monotonic conjunction cursors (`andIdx` / `butIdx`) so conjunction-heavy text stays strictly `O(n)`.
 */
function splitIntoClauses(content: string): ClauseSegment[] {
  const sentences: Array<{ text: string; isQuestion: boolean }> = [];
  let segStart = 0;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!;
    if (ch === '.' && !isSentenceBoundaryPeriod(content, i, segStart)) {
      continue;
    }
    if (ch === '.' || ch === '!' || ch === '?' || ch === ';' || ch === '\n') {
      const piece = normalizeInlineWhitespace(content.slice(segStart, i));
      if (piece) {
        sentences.push({ text: piece, isQuestion: ch === '?' });
      }
      segStart = i + 1;
    }
  }
  if (segStart < content.length) {
    const rawTail = normalizeInlineWhitespace(content.slice(segStart));
    if (rawTail) {
      sentences.push({ text: rawTail, isQuestion: rawTail.endsWith('?') });
    }
  }

  const clauses: ClauseSegment[] = [];
  const sepLen = 5;

  for (let sentenceIndex = 0; sentenceIndex < sentences.length; sentenceIndex++) {
    const { text: sentence, isQuestion } = sentences[sentenceIndex]!;
    const lower = sentence.toLowerCase();
    let cursor = 0;
    let isContinuation = false;
    let andIdx = lower.indexOf(' and ', 0);
    let butIdx = lower.indexOf(' but ', 0);

    while (cursor < sentence.length) {
      let splitAt = -1;
      let nextCursor = -1;
      let searchFrom = cursor;

      while (searchFrom < lower.length) {
        if (andIdx !== -1 && andIdx < searchFrom) {
          andIdx = lower.indexOf(' and ', searchFrom);
        }
        if (butIdx !== -1 && butIdx < searchFrom) {
          butIdx = lower.indexOf(' but ', searchFrom);
        }

        let candidateIdx = -1;
        if (andIdx !== -1 && (butIdx === -1 || andIdx < butIdx)) {
          candidateIdx = andIdx;
        } else if (butIdx !== -1) {
          candidateIdx = butIdx;
        }
        if (candidateIdx === -1) break;

        const rhsStart = candidateIdx + sepLen;
        let wsOffset = rhsStart;
        while (wsOffset < lower.length && lower.charCodeAt(wsOffset) <= 32) {
          wsOffset++;
        }
        const matchesContinuation = CONJUNCTION_CONTINUATION_PREFIXES.some((p) =>
          lower.startsWith(p, wsOffset),
        );
        if (matchesContinuation) {
          splitAt =
            candidateIdx > cursor && sentence[candidateIdx - 1] === ','
              ? candidateIdx - 1
              : candidateIdx;
          nextCursor = wsOffset;
          break;
        }
        searchFrom = rhsStart;
      }

      if (splitAt === -1) {
        const piece = trimSpanPunctuation(sentence.slice(cursor));
        if (piece) {
          clauses.push({
            text: piece,
            sentenceIndex,
            continuesSentence: isContinuation,
            isQuestion,
          });
        }
        break;
      } else {
        const piece = trimSpanPunctuation(sentence.slice(cursor, splitAt));
        if (piece) {
          clauses.push({
            text: piece,
            sentenceIndex,
            continuesSentence: isContinuation,
            isQuestion,
          });
        }
        cursor = nextCursor;
        isContinuation = true;
      }
    }
  }

  return clauses;
}

/**
 * Extract first-person statements that can initiate a replacement. A name, spouse,
 * home, employer or school needs a proper name in the original clause.
 */
export function analyzeDeterministicFactExtraction(content: string): DeterministicExtractionAnalysis {
  return analyzeClauses(content, true);
}

/** Rendering uses the original phrases. Only new matches need the name check. */
function analyzeClauses(
  content: string,
  checkNames: boolean,
  saved?: TraceFactSlot[],
): DeterministicExtractionAnalysis {
  if (!content) {
    return {
      clauses: [],
      clauseSlots: [],
      slots: saved ?? [],
      allClausesRecognized: false,
      mixedClauses: new Set(),
    };
  }
  // Consolidation shortens old words and adds the mood, one word in brackets.
  const clauses = splitIntoClauses(content.replace(/ \[[\w-]+\]$/, ''));
  let slots: TraceFactSlot[] = [];
  const rejected = saved?.length ? new Set<string>() : undefined;
  const clauseSlots: ExtractedClauseSlot[] = [];
  const seen = new Set<string>();
  const recognizedClauseIndices = new Set<number>();
  const mixedClauses = new Set<number>();
  let activeSentenceHasUserSubject = false;

  const pushSlot = (
    clauseIndex: number,
    subject: string,
    predicate: string,
    rawObject: string,
    prefix = '',
  ): void => {
    if (!isValidPredicate(predicate)) return;
    let obj = cleanExtractedObject(rawObject);
    let unnamed = false;
    if (EXCLUSIVE_PREDICATES.has(predicate)) {
      const { text } = clauses[clauseIndex]!;
      const read = text === text.toUpperCase() ? undefined : readName(rawObject, predicate, prefix);
      if (read?.more) mixedClauses.add(clauseIndex);
      unnamed = read === undefined;
      // Earlier versions did not know these phrases, so no clause was marked by them: they need a name to find one, too.
      const newSpousePhrase = predicate === 'marriedTo' && prefix.endsWith(' name is ');
      if (checkNames || newSpousePhrase) {
        const name = read?.name ?? '';
        // Ignore only a value the old phrase produced and today's rule rejects or shortens.
        if (rejected && !newSpousePhrase && obj && obj !== name) rejected.add(`${predicate}\0${obj}`);
        obj = name;
      }
    }
    if (!obj) return;
    const canonicalSubj = canonicalizeSubject(subject);
    const slot: TraceFactSlot = {
      subject: canonicalSubj,
      predicate,
      object: obj,
    };
    if (!mixedClauses.has(clauseIndex)) recognizedClauseIndices.add(clauseIndex);
    clauseSlots.push({ slot, clauseIndex, ...(unnamed ? { unnamed: true as const } : {}) });
    const dedupeKey = `${canonicalSubj}\0${predicate}\0${obj.toLowerCase()}`;
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      slots.push(slot);
    }
  };

  for (let clauseIndex = 0; clauseIndex < clauses.length; clauseIndex++) {
    const clause = clauses[clauseIndex]!;
    if (!clause.continuesSentence) {
      activeSentenceHasUserSubject = false;
    }
    // Interrogative clauses ("I live in Berlin?") are questions, never factual state updates.
    if (clause.isQuestion) {
      continue;
    }

    let working = clause.text;
    let lower = working.toLowerCase();

    for (const discourse of LEADING_DISCOURSE_PREFIXES) {
      if (lower.startsWith(discourse)) {
        working = trimSpanPunctuation(working.slice(discourse.length));
        lower = working.toLowerCase();
        break;
      }
    }

    // Strip leading "i changed my mind," / "i changed my mind and " preamble inside a clause
    for (const preamble of [
      'i changed my mind, ',
      'i changed my mind and ',
      'i changed my mind ',
    ]) {
      if (lower.startsWith(preamble)) {
        working = trimSpanPunctuation(working.slice(preamble.length));
        lower = working.toLowerCase();
        activeSentenceHasUserSubject = true;
        break;
      }
    }

    // Check explicit "moved from <old> to <new>" / "relocated from <old> to <new>"
    if (lower.startsWith('i moved from ') || (activeSentenceHasUserSubject && lower.startsWith('moved from '))) {
      const prefixLen = lower.startsWith('i moved from ') ? 'i moved from '.length : 'moved from '.length;
      const rest = working.slice(prefixLen);
      const toIdx = rest.toLowerCase().indexOf(' to ');
      if (toIdx > 0) {
        activeSentenceHasUserSubject = true;
        pushSlot(clauseIndex, 'user', 'livesIn', rest.slice(toIdx + 4));
        continue;
      }
    }

    // Strip trailing "instead of <old>" / "rather than <old>" when extracting the new object
    let rhsCut = working;
    const insteadIdx = lower.indexOf(' instead of ');
    if (insteadIdx > 0) {
      rhsCut = trimSpanPunctuation(working.slice(0, insteadIdx));
    } else {
      const ratherIdx = lower.indexOf(' rather than ');
      if (ratherIdx > 0) {
        rhsCut = trimSpanPunctuation(working.slice(0, ratherIdx));
      }
    }
    const rhsLower = rhsCut.toLowerCase();

    for (const rule of FIRST_PERSON_PHRASE_RULES) {
      if (rule.requiresInheritedUser && !activeSentenceHasUserSubject) continue;
      if (rhsLower.startsWith(rule.prefix)) {
        const rawObj = rhsCut.slice(rule.prefix.length);
        // The prefix still supplies the subject of "and work at Acme" if its own value fails, unless it is about a spouse.
        activeSentenceHasUserSubject = !(rule.predicate === 'marriedTo' && rule.prefix.startsWith('my '));
        pushSlot(clauseIndex, 'user', rule.predicate, rawObj, rule.prefix);
        break;
      }
    }
  }

  if (saved && rejected) {
    const kept = rejected.size
      ? saved.filter((s) => s.subject !== 'user' || !rejected.has(`${s.predicate}\0${s.object}`))
      : saved;
    const keys = new Set(kept.map(canonicalSlotKey));
    // What the words state counts beside what was saved: a memory with a live fact is never replaced whole.
    const missing = slots.filter((s) => !keys.has(canonicalSlotKey(s)));
    slots = missing.length ? kept.concat(missing) : kept;
  }

  return {
    clauses,
    clauseSlots,
    slots,
    allClausesRecognized:
      clauses.length > 0 && recognizedClauseIndices.size === clauses.length,
    mixedClauses,
  };
}

/**
 * Extract first-person statements without a model. A lowercase value cannot
 * replace a person's name, spouse, home, employer or school.
 */
export function extractDeterministicFactSlots(content: string): TraceFactSlot[] {
  return analyzeDeterministicFactExtraction(content).slots;
}

const EXPLICIT_SUBJECT_PREFIXES: readonly string[] = [
  'i ',
  "i'm ",
  'i am ',
  'my ',
  'we ',
  'our ',
];

/**
 * Projects a multi-fact trace's content for ordinary (non-historical) current-memory rendering
 * when a subset of its slots have been superseded (`supersededSlots`, `Codex P2 #3`).
 *
 * - Finds marked clauses by phrase, even if their values would no longer pass the name check.
 * - Restores `"I "` on surviving subject-ellipsis continuations (`"I live in NYC and work at Stripe"` -> `"I work at Stripe"`).
 * - Preserves unaffected unrecognized clauses (`"I live in NYC. My dog is called Fido."` -> `"My dog is called Fido"`).
 * - Keeps a clause that says more than its superseded fact (`"I live in Lisbon with my daughter Ana"`).
 * - Returns `strippedAny: false` when deterministic rules could not isolate the superseded clause, and `missed: true`
 *   when they isolated one and not another, so the caller can append an explicit `[superseded slot: ...]` marker.
 */
export function projectActiveClauseContent(
  content: string,
  supersededSlots: readonly string[],
): { text: string; strippedAny: boolean; allStripped: boolean; missed: boolean } {
  if (!content || supersededSlots.length === 0) {
    return { text: content, strippedAny: false, allStripped: false, missed: false };
  }
  const suppressed = new Set(supersededSlots);
  const analysis = analyzeClauses(content, false);
  // An earlier version can have marked words that are no name ("i live in paris"). Beside a clause that gives the name,
  // such words are something else: "I work at Google. I joined the gym."
  const named = new Set(analysis.clauseSlots.filter(({ unnamed }) => !unnamed).map(({ slot }) => canonicalSlotKey(slot)));
  const clauseSlots = analysis.clauseSlots.filter(({ slot, unnamed }) => !unnamed || !named.has(canonicalSlotKey(slot)));
  if (analysis.clauses.length === 0) {
    return { text: content, strippedAny: false, allStripped: false, missed: true };
  }
  const stated = new Set(clauseSlots.map(({ slot }) => canonicalSlotKey(slot)));
  let missed = supersededSlots.some((key) => !stated.has(key));

  const slotKeysByClause = new Map<number, string[]>();
  for (const { slot, clauseIndex } of clauseSlots) {
    const key = canonicalSlotKey(slot);
    let list = slotKeysByClause.get(clauseIndex);
    if (!list) {
      list = [];
      slotKeysByClause.set(clauseIndex, list);
    }
    list.push(key);
  }

  const kept: Array<{ text: string; sentenceIndex: number; continuesKeptSentence: boolean }> = [];
  const sentenceHasKeptHead = new Set<number>();
  let omittedCount = 0;

  for (let idx = 0; idx < analysis.clauses.length; idx++) {
    const clause = analysis.clauses[idx]!;
    const clauseKeys = slotKeysByClause.get(idx);
    const isSupersededClause =
      Boolean(clauseKeys && clauseKeys.length > 0) &&
      clauseKeys!.every((k) => suppressed.has(k));

    if (isSupersededClause && !analysis.mixedClauses.has(idx)) {
      omittedCount += 1;
      continue;
    }
    if (isSupersededClause) missed = true;

    const hadEarlierKeptInSentence = sentenceHasKeptHead.has(clause.sentenceIndex);
    let renderedClause = clause.text;
    if (clause.continuesSentence && !hadEarlierKeptInSentence) {
      const lowerClause = renderedClause.toLowerCase();
      const hasExplicitSubject = EXPLICIT_SUBJECT_PREFIXES.some((p) =>
        lowerClause.startsWith(p),
      );
      if (!hasExplicitSubject) {
        renderedClause = `I ${renderedClause}`;
      }
    }

    sentenceHasKeptHead.add(clause.sentenceIndex);
    kept.push({
      text: renderedClause,
      sentenceIndex: clause.sentenceIndex,
      continuesKeptSentence: hadEarlierKeptInSentence,
    });
  }

  if (omittedCount === 0) {
    return { text: content, strippedAny: false, allStripped: false, missed };
  }
  if (kept.length === 0) {
    return { text: '', strippedAny: true, allStripped: true, missed };
  }

  let out = kept[0]!.text;
  for (let i = 1; i < kept.length; i++) {
    const cur = kept[i]!;
    out += cur.continuesKeptSentence ? ` and ${cur.text}` : `. ${cur.text}`;
  }
  return { text: out, strippedAny: true, allStripped: false, missed };
}

/** Extract explicit `<new> instead of <old>` / `switched from <old> to <new>` hint pairs in O(n) time. */
function extractReplacementHint(content: string): { oldSpan: string; newSpan: string } | null {
  const normalized = normalizeInlineWhitespace(content);
  const lower = normalized.toLowerCase();

  const switchedIdx = lower.indexOf('switched from ');
  if (switchedIdx !== -1) {
    const afterFrom = normalized.slice(switchedIdx + 'switched from '.length);
    const toIdx = afterFrom.toLowerCase().indexOf(' to ');
    if (toIdx > 0) {
      const oldSpan = cleanExtractedObject(afterFrom.slice(0, toIdx));
      const newSpan = cleanExtractedObject(afterFrom.slice(toIdx + 4));
      if (oldSpan && newSpan) return { oldSpan, newSpan };
    }
  }

  const switchedToIdx = lower.indexOf('switched to ');
  if (switchedToIdx !== -1) {
    const afterTo = normalized.slice(switchedToIdx + 'switched to '.length);
    const insteadIdx = afterTo.toLowerCase().indexOf(' instead of ');
    const fromIdx = afterTo.toLowerCase().indexOf(' from ');
    const splitIdx = insteadIdx > 0 ? insteadIdx : fromIdx > 0 ? fromIdx : -1;
    const sepLen = insteadIdx > 0 ? ' instead of '.length : ' from '.length;
    if (splitIdx > 0) {
      const newSpan = cleanExtractedObject(afterTo.slice(0, splitIdx));
      const oldSpan = cleanExtractedObject(afterTo.slice(splitIdx + sepLen));
      if (oldSpan && newSpan) return { oldSpan, newSpan };
    }
  }

  const insteadIdx = lower.indexOf(' instead of ');
  if (insteadIdx > 0) {
    let leftPart = normalized.slice(0, insteadIdx);
    const lastComma = leftPart.lastIndexOf(',');
    if (lastComma !== -1 && lastComma + 1 < leftPart.length) {
      leftPart = leftPart.slice(lastComma + 1);
    }
    const rightPart = normalized.slice(insteadIdx + ' instead of '.length);
    let endRight = rightPart.length;
    for (let i = 0; i < rightPart.length; i++) {
      const ch = rightPart[i]!;
      if (ch === '.' || ch === '!' || ch === '?' || ch === ';' || ch === ',') {
        endRight = i;
        break;
      }
    }
    const newSpan = cleanExtractedObject(leftPart);
    const oldSpan = cleanExtractedObject(rightPart.slice(0, endRight));
    if (oldSpan && newSpan) return { oldSpan, newSpan };
  }

  return null;
}

/** Strip optional Markdown ```json ... ``` code fences in O(n) without regular expressions. */
function stripCodeFence(raw: string): string {
  let text = raw.trim();
  if (text.startsWith('```')) {
    const firstNewline = text.indexOf('\n');
    text = firstNewline !== -1 ? text.slice(firstNewline + 1) : text.slice(3);
  }
  if (text.endsWith('```')) {
    text = text.slice(0, text.length - 3);
  }
  return text.trim();
}

function truncate60(value: string): string {
  const cleaned = normalizeInlineWhitespace(value);
  return cleaned.length <= 60 ? cleaned : cleaned.slice(0, 60).trimEnd();
}

function arePredicatesOpposingPolarity(predA: string, predB: string): boolean {
  return (
    (POSITIVE_PREFERENCE_PREDICATES.has(predA) && NEGATIVE_PREFERENCE_PREDICATES.has(predB)) ||
    (NEGATIVE_PREFERENCE_PREDICATES.has(predA) && POSITIVE_PREFERENCE_PREDICATES.has(predB))
  );
}

/**
 * Returns `false` for assistant-generated reply traces (`sourceType: 'agent_inference'` + `'assistant'` tag,
 * or mind-filed `speaker: 'assistant'`) so assistant replies never supersede user facts or get matched
 * as first-person user statements during sweeps.
 */
export function isEligibleFactAssertionTrace(trace: MemoryTrace): boolean {
  if (!trace || !trace.isActive || isQuarantinedFromSemanticPromotion(trace)) return false;
  if (trace.filing?.speaker === 'assistant') return false;
  if (
    trace.provenance?.sourceType === 'agent_inference' &&
    Array.isArray(trace.tags) &&
    trace.tags.includes('assistant')
  ) {
    return false;
  }
  return true;
}

/**
 * Computes the FactStore subject namespace for `trace` so distinct speakers (`turnUserId`)
 * or mind-filed subjects (`filing.subject`) sharing a thread/conversation scope never overwrite
 * each other's `user` bucket in {@link FactStore}, while single-user/owner traces keep `'user'`.
 */
function resolveFactStoreSubject(trace: MemoryTrace, slotSubject: string): string {
  const canonical = canonicalizeSubject(slotSubject);
  if (canonical !== 'user') return canonical;
  if (trace.filing) {
    const userSuffix = trace.turnUserId ? `:${trace.turnUserId}` : '';
    return `filing:${trace.filing.subject.kind}:${trace.filing.subject.id}${userSuffix}`;
  }
  if (trace.turnUserId) {
    return `user:${trace.turnUserId}`;
  }
  return 'user';
}

function isStoreTraceDeletedOrPending(
  store: Partial<Pick<MemoryStore, 'isDeleted'>> & { isDeletePending?: (traceId: string) => boolean },
  traceId: string,
): boolean {
  return Boolean(store.isDeleted?.(traceId)) || Boolean(store.isDeletePending?.(traceId));
}

/**
 * Unconditional scope, symmetric `turnUserId`, and `filing.subject` safety fence (`F15`).
 */
export function passesSupersessionFence(
  older: MemoryTrace,
  newer: MemoryTrace,
  store?: Pick<MemoryStore, 'isDeleted'> & { isDeletePending?: (traceId: string) => boolean },
): boolean {
  if (older.id === newer.id) return false;
  if (!isEligibleFactAssertionTrace(older) || !isEligibleFactAssertionTrace(newer)) return false;
  if (store && (isStoreTraceDeletedOrPending(store, older.id) || isStoreTraceDeletedOrPending(store, newer.id))) {
    return false;
  }
  if (older.scope !== newer.scope || older.scopeId !== newer.scopeId) return false;
  if ((older.turnUserId ?? null) !== (newer.turnUserId ?? null)) return false;
  if (older.filing || newer.filing) {
    if (
      !older.filing ||
      !newer.filing ||
      older.filing.subject.kind !== newer.filing.subject.kind ||
      older.filing.subject.id !== newer.filing.subject.id
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Decoupled, browser-safe async post-turn `(subject, predicate)` fact supersession processor.
 */
export class AsyncFactSupersession {
  private readonly store: MemoryStore;
  private readonly getGraph: () => IMemoryGraph | null;
  private readonly factStore: FactStore | null;
  private readonly enabled: boolean;
  private readonly debounceMs: number;
  private readonly llmInvoker?: NonNullable<AsyncSupersessionConfig['llmInvoker']>;
  private readonly maxSemanticNeighbors: number;
  private readonly neighborSimilarityThreshold: number;
  private readonly llmTimeoutMs: number;
  private readonly maxProvenanceHistory: number;

  private stopped = false;
  private enqueueSeq = 0;
  private sweepCursor = 0;
  private readonly enqueueOrder = new Map<string, number>();
  private readonly pendingByScope = new Map<
    string,
    { scope: MemoryScope; scopeId: string; traceIds: string[] }
  >();
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly scopeChains = new Map<string, Promise<void>>();
  private readonly abortController = new AbortController();
  private readonly inFlight = new Set<Promise<void>>();

  constructor(options: AsyncFactSupersessionOptions) {
    this.store = options.store;
    this.getGraph = options.graph ?? (() => null);
    this.factStore = options.factStore ?? null;

    const cfg = options.config;
    this.enabled = cfg?.enabled !== false;
    this.debounceMs = Math.max(0, cfg?.debounceMs ?? 250);
    // F11: strictly use ONLY explicit `asyncSupersession.llmInvoker` — never inherit reflector/observer LLMs.
    this.llmInvoker = cfg?.llmInvoker;
    this.maxSemanticNeighbors = Math.max(1, cfg?.maxSemanticNeighbors ?? 8);
    this.neighborSimilarityThreshold = cfg?.neighborSimilarityThreshold ?? 0.65;
    this.llmTimeoutMs = Math.max(100, cfg?.llmTimeoutMs ?? 8000);
    this.maxProvenanceHistory = Math.max(1, cfg?.maxProvenanceHistory ?? 5);
  }

  /** Whether this worker has been stopped via {@link stop}. */
  isStopped(): boolean {
    return this.stopped;
  }

  /**
   * Queue a newly stored trace for debounced per-`(scope, scopeId)` supersession resolution.
   * Fire-and-forget (`0 ms` hot-path cost); debounce timer is `.unref()`'d so it never keeps
   * short-lived processes alive. Refuses late calls after {@link stop}.
   */
  enqueue(trace: MemoryTrace): void {
    if (this.stopped || !this.enabled) return;
    if (!trace || !isEligibleFactAssertionTrace(trace) || !trace.scopeId) return;

    this.enqueueOrder.set(trace.id, ++this.enqueueSeq);
    // Bound enqueueOrder map growth on long-running daemons
    if (this.enqueueOrder.size > 10_000) {
      const oldestKey = this.enqueueOrder.keys().next().value;
      if (oldestKey !== undefined) this.enqueueOrder.delete(oldestKey);
    }

    const key = `${trace.scope}:${trace.scopeId}`;
    let bucket = this.pendingByScope.get(key);
    if (!bucket) {
      bucket = { scope: trace.scope, scopeId: trace.scopeId, traceIds: [] };
      this.pendingByScope.set(key, bucket);
    }
    if (!bucket.traceIds.includes(trace.id)) {
      bucket.traceIds.push(trace.id);
    }

    const existingTimer = this.debounceTimers.get(key);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
    }

    const timer = setTimeout(() => {
      this.debounceTimers.delete(key);
      if (this.stopped) return;
      void this.scheduleScopeDrain(key);
    }, this.debounceMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.debounceTimers.set(key, timer);
  }

  /**
   * Immediately flush all pending debounced per-scope queues and await any in-flight work.
   */
  async flush(): Promise<SupersessionCycleResult> {
    const aggregate: SupersessionCycleResult = {
      scopesProcessed: 0,
      tracesInspected: 0,
      supersessionsApplied: 0,
      slotOnlyUpdates: 0,
      llmCalls: 0,
    };
    if (this.stopped || !this.enabled) {
      await this.waitForIdle();
      return aggregate;
    }

    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();

    const keys = [...this.pendingByScope.keys()];
    const results = await Promise.all(keys.map((key) => this.scheduleScopeDrain(key)));
    for (const res of results) {
      aggregate.scopesProcessed += res.scopesProcessed;
      aggregate.tracesInspected += res.tracesInspected;
      aggregate.supersessionsApplied += res.supersessionsApplied;
      aggregate.slotOnlyUpdates += res.slotOnlyUpdates;
      aggregate.llmCalls += res.llmCalls;
    }

    await this.waitForIdle();
    return aggregate;
  }

  /**
   * Consolidation Step 4b sweep: inspects scopes returned by `store.listKnownScopes()`
   * (rotating across cycles when `options.maxTraces` budget is reached) so traces persisted
   * directly via `store.store()` or cold unhydrated rows are also reconciled.
   */
  async sweepAllKnownScopes(options?: { maxTraces?: number }): Promise<SupersessionCycleResult> {
    const aggregate: SupersessionCycleResult = {
      scopesProcessed: 0,
      tracesInspected: 0,
      supersessionsApplied: 0,
      slotOnlyUpdates: 0,
      llmCalls: 0,
    };
    if (this.stopped || !this.enabled) return aggregate;

    // Drain any pending debounced items first.
    const flushed = await this.flush();
    aggregate.scopesProcessed += flushed.scopesProcessed;
    aggregate.tracesInspected += flushed.tracesInspected;
    aggregate.supersessionsApplied += flushed.supersessionsApplied;
    aggregate.slotOnlyUpdates += flushed.slotOnlyUpdates;
    aggregate.llmCalls += flushed.llmCalls;

    if (this.stopped || typeof this.store.listKnownScopes !== 'function') {
      return aggregate;
    }

    let scopes: Array<{ scope: MemoryScope; scopeId: string }>;
    try {
      scopes = await this.store.listKnownScopes();
    } catch {
      return aggregate;
    }
    if (scopes.length === 0) return aggregate;

    const maxTracesBudget =
      options?.maxTraces !== undefined && Number.isFinite(options.maxTraces) && options.maxTraces > 0
        ? Math.floor(options.maxTraces)
        : Number.POSITIVE_INFINITY;
    let sweptTraces = 0;
    const startIdx = this.sweepCursor % scopes.length;

    for (let offset = 0; offset < scopes.length; offset++) {
      if (this.stopped || this.abortController.signal.aborted) break;
      if (sweptTraces >= maxTracesBudget) {
        this.sweepCursor = (startIdx + offset) % scopes.length;
        break;
      }
      const { scope, scopeId } = scopes[(startIdx + offset) % scopes.length]!;
      const key = `${scope}:${scopeId}`;
      const res = await this.runTrackedScopeTask(key, async () => {
        const scopeTraces = await this.loadActiveScopeTraces(scope, scopeId, true);
        if (scopeTraces.length < 2) {
          if (scopeTraces.length === 1) {
            const single = scopeTraces[0]!;
            if (isEligibleFactAssertionTrace(single) && !single.supersededBy) {
              const slots = analyzeClauses(single.content, true, single.factSlots).slots;
              this.syncFactStoreForTrace(single, slots);
            }
          }
          return {
            scopesProcessed: scopeTraces.length > 0 ? 1 : 0,
            tracesInspected: scopeTraces.length,
            supersessionsApplied: 0,
            slotOnlyUpdates: 0,
            llmCalls: 0,
          };
        }
        const scopePosition = new Map<string, number>();
        scopeTraces.forEach((t, idx) => scopePosition.set(t.id, idx));
        const ordered = [...scopeTraces].sort((a, b) =>
          this.compareTraceChronology(a, b, scopePosition),
        );
        const remainingBudget = Number.isFinite(maxTracesBudget)
          ? Math.max(1, maxTracesBudget - sweptTraces)
          : ordered.length;
        const candidateTargets = ordered
          .slice(1)
          .filter(isEligibleFactAssertionTrace)
          .slice(-remainingBudget)
          .map((t) => t.id);
        return this.processNewTracesInScope(
          scope,
          scopeId,
          candidateTargets,
          ordered,
          scopePosition,
        );
      });
      aggregate.scopesProcessed += res.scopesProcessed;
      aggregate.tracesInspected += res.tracesInspected;
      aggregate.supersessionsApplied += res.supersessionsApplied;
      aggregate.slotOnlyUpdates += res.slotOnlyUpdates;
      aggregate.llmCalls += res.llmCalls;
      sweptTraces += res.tracesInspected;
    }

    return aggregate;
  }

  /**
   * Immediately cancels all pending debounce timers, aborts any in-flight LLM adjudication call,
   * and prevents any further `enqueue()` or store writes.
   */
  stop(): void {
    this.stopped = true;
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    this.pendingByScope.clear();
    this.abortController.abort();
  }

  /**
   * Resolves once all currently executing tasks settle, or after optional `timeoutMs`
   * so stalled storage/provider I/O never deadlocks shutdown indefinitely.
   */
  async waitForIdle(timeoutMs?: number): Promise<void> {
    if (this.inFlight.size === 0) return;
    const drain = (async (): Promise<void> => {
      while (this.inFlight.size > 0) {
        await Promise.allSettled([...this.inFlight]);
      }
    })();
    if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      await drain;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        drain,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          (timer as unknown as { unref?: () => void }).unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------------------
  // Internal execution
  // ---------------------------------------------------------------------------

  private scheduleScopeDrain(key: string): Promise<SupersessionCycleResult> {
    const bucket = this.pendingByScope.get(key);
    if (!bucket || bucket.traceIds.length === 0) {
      this.pendingByScope.delete(key);
      return Promise.resolve({
        scopesProcessed: 0,
        tracesInspected: 0,
        supersessionsApplied: 0,
        slotOnlyUpdates: 0,
        llmCalls: 0,
      });
    }
    this.pendingByScope.delete(key);
    const { scope, scopeId, traceIds } = bucket;
    return this.runTrackedScopeTask(key, async () => {
      const scopeTraces = await this.loadActiveScopeTraces(scope, scopeId, false);
      const scopePosition = new Map<string, number>();
      scopeTraces.forEach((t, idx) => scopePosition.set(t.id, idx));
      return this.processNewTracesInScope(scope, scopeId, traceIds, scopeTraces, scopePosition);
    });
  }

  private runTrackedScopeTask(
    key: string,
    fn: () => Promise<SupersessionCycleResult>,
  ): Promise<SupersessionCycleResult> {
    const empty: SupersessionCycleResult = {
      scopesProcessed: 0,
      tracesInspected: 0,
      supersessionsApplied: 0,
      slotOnlyUpdates: 0,
      llmCalls: 0,
    };
    const prev = this.scopeChains.get(key) ?? Promise.resolve();
    const tracked = prev
      .catch(() => undefined)
      .then(async () => {
        if (this.stopped || this.abortController.signal.aborted) return empty;
        try {
          return await fn();
        } catch {
          return empty;
        }
      });
    const voidTracked = tracked.then(
      () => undefined,
      () => undefined,
    );
    this.scopeChains.set(key, voidTracked);
    this.inFlight.add(voidTracked);
    void voidTracked.finally(() => {
      this.inFlight.delete(voidTracked);
      if (this.scopeChains.get(key) === voidTracked) {
        this.scopeChains.delete(key);
      }
    });
    return tracked;
  }

  private async loadActiveScopeTraces(
    scope: MemoryScope,
    scopeId: string,
    hydrateColdRows = false,
  ): Promise<MemoryTrace[]> {
    if (this.stopped || this.abortController.signal.aborted) return [];
    try {
      if (
        hydrateColdRows &&
        typeof (this.store as { hydrateScope?: (s: MemoryScope, sid: string) => Promise<number> })
          .hydrateScope === 'function'
      ) {
        await (
          this.store as { hydrateScope: (s: MemoryScope, sid: string) => Promise<number> }
        ).hydrateScope(scope, scopeId);
      }
      if (typeof this.store.getByScope === 'function') {
        const traces = await this.store.getByScope(scope, scopeId);
        // Prefer live mutable cache references when available so slot updates reflect immediately.
        return traces
          .map((t) => (typeof this.store.getTrace === 'function' ? this.store.getTrace(t.id) ?? t : t))
          .filter(
            (t) =>
              isEligibleFactAssertionTrace(t) &&
              !isStoreTraceDeletedOrPending(this.store, t.id),
          );
      }
      if (typeof this.store.listTraces === 'function') {
        return this.store
          .listTraces({ activeOnly: true, scope, scopeId })
          .map((t) => (typeof this.store.getTrace === 'function' ? this.store.getTrace(t.id) ?? t : t))
          .filter(
            (t) =>
              isEligibleFactAssertionTrace(t) &&
              !isStoreTraceDeletedOrPending(this.store, t.id),
          );
      }
    } catch {
      // Non-critical: store may have been disposed concurrently.
    }
    return [];
  }

  private compareTraceChronology(
    a: MemoryTrace,
    b: MemoryTrace,
    scopePosition?: ReadonlyMap<string, number>,
  ): number {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    const seqA = this.enqueueOrder.get(a.id);
    const seqB = this.enqueueOrder.get(b.id);
    if (seqA !== undefined && seqB !== undefined && seqA !== seqB) {
      return seqA - seqB;
    }
    if (scopePosition) {
      const posA = scopePosition.get(a.id);
      const posB = scopePosition.get(b.id);
      if (posA !== undefined && posB !== undefined && posA !== posB) {
        return posA - posB;
      }
    }
    return 0;
  }

  private isStrictlyOlder(
    older: MemoryTrace,
    newer: MemoryTrace,
    scopePosition?: ReadonlyMap<string, number>,
  ): boolean {
    return this.compareTraceChronology(older, newer, scopePosition) < 0;
  }

  private getOrExtractSlots(trace: MemoryTrace): TraceFactSlot[] {
    if (trace.factSlots && trace.factSlots.length > 0) {
      return trace.factSlots;
    }
    return extractDeterministicFactSlots(trace.content);
  }

  private syncFactStoreForTrace(trace: MemoryTrace, slots: readonly TraceFactSlot[]): void {
    if (!this.factStore || slots.length === 0 || this.stopped) return;
    if (!isEligibleFactAssertionTrace(trace) || isStoreTraceDeletedOrPending(this.store, trace.id)) {
      return;
    }
    const suppressedSlots = new Set(trace.supersededSlots ?? []);
    const liveFacts = slots
      .filter((slot) => !trace.supersededBy && !suppressedSlots.has(canonicalSlotKey(slot)))
      .map((slot) => ({
        subject: resolveFactStoreSubject(trace, slot.subject),
        predicate: slot.predicate,
        object: slot.object,
        timestamp: trace.createdAt,
        sourceTraceIds: [trace.id],
        sourceSpan: trace.content,
      }));
    if (liveFacts.length > 0 && !this.stopped && !isStoreTraceDeletedOrPending(this.store, trace.id)) {
      if (typeof this.factStore.replaceTraceSlotFacts === 'function') {
        this.factStore.replaceTraceSlotFacts(trace.scope, trace.scopeId, trace.id, liveFacts);
      } else {
        this.factStore.upsert(trace.scope, trace.scopeId, liveFacts);
      }
    }
  }

  private async processNewTracesInScope(
    scope: MemoryScope,
    scopeId: string,
    newTraceIds: readonly string[],
    scopeTraces: readonly MemoryTrace[],
    scopePosition?: ReadonlyMap<string, number>,
  ): Promise<SupersessionCycleResult> {
    const stats: SupersessionCycleResult = {
      scopesProcessed: 1,
      tracesInspected: 0,
      supersessionsApplied: 0,
      slotOnlyUpdates: 0,
      llmCalls: 0,
    };
    if (this.stopped || this.abortController.signal.aborted) return stats;

    const byId = new Map<string, MemoryTrace>();
    for (const t of scopeTraces) {
      if (isEligibleFactAssertionTrace(t)) byId.set(t.id, t);
    }
    for (const id of newTraceIds) {
      if (!byId.has(id) && typeof this.store.getTrace === 'function') {
        const cached = this.store.getTrace(id);
        if (
          cached &&
          isEligibleFactAssertionTrace(cached) &&
          cached.scope === scope &&
          cached.scopeId === scopeId
        ) {
          byId.set(id, cached);
        }
      }
    }

    // Include any already-stored newer traces in the same scope when an older trace arrives out of order
    // (e.g. batch import flushing Berlin dated T=200 before NYC dated T=100) so the newer trace supersedes the older.
    const targetIdSet = new Set<string>(newTraceIds);
    const seedTraces = newTraceIds
      .map((id) => byId.get(id))
      .filter((t): t is MemoryTrace => Boolean(t && isEligibleFactAssertionTrace(t) && !t.supersededBy));

    if (seedTraces.length > 0) {
      for (const candidate of byId.values()) {
        if (targetIdSet.has(candidate.id) || candidate.supersededBy || !isEligibleFactAssertionTrace(candidate)) {
          continue;
        }
        const isNewerThanSeed = seedTraces.some(
          (seed) =>
            passesSupersessionFence(seed, candidate, this.store) &&
            this.isStrictlyOlder(seed, candidate, scopePosition),
        );
        if (isNewerThanSeed) {
          targetIdSet.add(candidate.id);
        }
      }
    }

    const targets = [...targetIdSet]
      .map((id) => byId.get(id))
      .filter((t): t is MemoryTrace => Boolean(t && isEligibleFactAssertionTrace(t) && !t.supersededBy))
      .sort((a, b) => this.compareTraceChronology(a, b, scopePosition));

    for (const newTrace of targets) {
      if (this.stopped || this.abortController.signal.aborted) break;
      if (
        !isEligibleFactAssertionTrace(newTrace) ||
        isStoreTraceDeletedOrPending(this.store, newTrace.id) ||
        newTrace.supersededBy
      ) {
        continue;
      }
      stats.tracesInspected += 1;

      const newSlots = analyzeClauses(newTrace.content, true, newTrace.factSlots).slots;
      if (newSlots.length > 0 && (!newTrace.factSlots || newTrace.factSlots.length === 0)) {
        newTrace.factSlots = newSlots.map((s) => ({ ...s }));
      }
      this.syncFactStoreForTrace(newTrace, newSlots);

      const canReplace = newSlots.some((slot) => EXCLUSIVE_PREDICATES.has(slot.predicate)) &&
        !hasAdditiveCue(newTrace.content);
      if (!canReplace && !this.llmInvoker) continue;

      const olderCandidates = [...byId.values()]
        .filter(
          (old) =>
            !old.supersededBy &&
            passesSupersessionFence(old, newTrace, this.store) &&
            this.isStrictlyOlder(old, newTrace, scopePosition),
        )
        .sort((a, b) => this.compareTraceChronology(a, b, scopePosition));

      if (olderCandidates.length === 0) continue;

      const alreadyResolvedLosers = new Set<string>(
        (newTrace.supersedes ?? []).map((entry) => entry.traceId),
      );

      // -----------------------------------------------------------------------
      // Case A: 0-LLM Deterministic Singleton Supersession (`EXCLUSIVE_PREDICATES`)
      // -----------------------------------------------------------------------
      if (canReplace) {
        const winnerSuppressedSlots = new Set<string>(newTrace.supersededSlots ?? []);
        for (const newSlot of newSlots) {
          if (!EXCLUSIVE_PREDICATES.has(newSlot.predicate)) continue;
          const slotKey = canonicalSlotKey(newSlot);
          // Do not use a slot on `newTrace` that was already superseded by an even newer trace.
          if (winnerSuppressedSlots.has(slotKey)) continue;
          const normNewObj = newSlot.object.trim().toLowerCase();

          for (const oldTrace of olderCandidates) {
            if (this.stopped || this.abortController.signal.aborted) break;
            if (oldTrace.supersededBy) continue;
            if (oldTrace.supersededSlots?.includes(slotKey)) continue;

            const oldAnalysis = analyzeClauses(oldTrace.content, true, oldTrace.factSlots);
            const oldSlots = oldAnalysis.slots;
            const matchingOldSlot = oldSlots.find(
              (s) => canonicalSlotKey(s) === slotKey && s.object.trim().toLowerCase() !== normNewObj,
            );
            if (!matchingOldSlot) continue;

            this.syncFactStoreForTrace(oldTrace, oldSlots);

            const nextOldSupersededSlots = new Set<string>([
              ...(oldTrace.supersededSlots ?? []),
              slotKey,
            ]);
            const oldAllSlotsKeys = oldSlots.map(canonicalSlotKey);
            // Codex P1 #1: ONLY mark `whole-trace` superseded when deterministic extraction accounted
            // for ALL clauses in `oldTrace.content` AND every extracted slot is now superseded.
            // Unrecognized sentences/clauses (e.g. "My dog is called Fido.") stay live via `slot-only`.
            const allLoserSlotsSuperseded =
              oldAnalysis.allClausesRecognized &&
              oldAllSlotsKeys.length > 0 &&
              oldAllSlotsKeys.every((k) => nextOldSupersededSlots.has(k));
            const mode = allLoserSlotsSuperseded ? 'whole-trace' : 'slot-only';
            const now = Date.now();
            const record: TraceSupersessionRecord = {
              traceId: oldTrace.id,
              currentTraceId: newTrace.id,
              factKey: slotKey,
              previousValue: truncate60(matchingOldSlot.object),
              currentValue: truncate60(newSlot.object),
              previousTimestamp: oldTrace.createdAt,
              supersededAt: now,
            };

            if (this.stopped || this.abortController.signal.aborted) break;
            const applied = await this.applyRecord(
              newTrace,
              oldTrace,
              record,
              mode,
              newSlots,
              oldSlots,
            );
            if (applied) {
              alreadyResolvedLosers.add(oldTrace.id);
              stats.supersessionsApplied += 1;
              if (mode === 'slot-only') stats.slotOnlyUpdates += 1;
            }
          }
        }
      }

      if (this.stopped || this.abortController.signal.aborted) break;

      // -----------------------------------------------------------------------
      // Case B: Multi-Valued / Mind-Change Adjudication (Explicit `llmInvoker` ONLY)
      // -----------------------------------------------------------------------
      if (!this.llmInvoker) continue;

      const mindChange = hasMindChangeCue(newTrace.content);
      const replacementHint = extractReplacementHint(newTrace.content);
      const hasOpposingPolarityCandidate =
        newSlots.length > 0 &&
        olderCandidates.some((old) => {
          if (alreadyResolvedLosers.has(old.id) || old.supersededBy) return false;
          const oldSlots = this.getOrExtractSlots(old);
          return newSlots.some((ns) =>
            oldSlots.some(
              (os) =>
                canonicalizeSubject(ns.subject) === canonicalizeSubject(os.subject) &&
                arePredicatesOpposingPolarity(ns.predicate, os.predicate),
            ),
          );
        });

      if (!mindChange && !hasOpposingPolarityCandidate) {
        continue;
      }

      const candidateMap = new Map<string, MemoryTrace>();

      // 1. Prioritize explicit replacement-span & shared-slot/opposing-polarity candidates FIRST
      //    so small `maxSemanticNeighbors` never crowds out an explicitly retracted trace.
      const hintOldLower = replacementHint?.oldSpan.toLowerCase();
      for (const oldTrace of olderCandidates) {
        if (candidateMap.size >= this.maxSemanticNeighbors) break;
        if (alreadyResolvedLosers.has(oldTrace.id) || oldTrace.supersededBy) continue;

        const oldSlots = analyzeClauses(oldTrace.content, true, oldTrace.factSlots).slots;
        const sharesSlotOrPolarity =
          newSlots.length > 0 &&
          newSlots.some((ns) =>
            oldSlots.some(
              (os) =>
                canonicalizeSubject(ns.subject) === canonicalizeSubject(os.subject) &&
                (ns.predicate === os.predicate ||
                  arePredicatesOpposingPolarity(ns.predicate, os.predicate)),
            ),
          );
        const mentionsRetractedSpan =
          Boolean(hintOldLower) && oldTrace.content.toLowerCase().includes(hintOldLower!);
        if (mentionsRetractedSpan || sharesSlotOrPolarity) {
          candidateMap.set(oldTrace.id, oldTrace);
        }
      }

      // 2. Fill remaining headroom with zero-re-embed semantic neighbors from `MemoryStore.findSimilarByTraceId`
      if (
        candidateMap.size < this.maxSemanticNeighbors &&
        typeof this.store.findSimilarByTraceId === 'function'
      ) {
        const neighbors = await this.store.findSimilarByTraceId(newTrace.id, {
          topK: this.maxSemanticNeighbors,
          minSimilarity: this.neighborSimilarityThreshold,
        });
        for (const { trace: neighbor } of neighbors) {
          if (candidateMap.size >= this.maxSemanticNeighbors) break;
          if (
            !candidateMap.has(neighbor.id) &&
            !alreadyResolvedLosers.has(neighbor.id) &&
            !neighbor.supersededBy &&
            passesSupersessionFence(neighbor, newTrace, this.store) &&
            this.isStrictlyOlder(neighbor, newTrace, scopePosition)
          ) {
            candidateMap.set(neighbor.id, byId.get(neighbor.id) ?? neighbor);
          }
        }
      }

      // 3. If small scope still has room, include remaining older fenced candidates
      if (
        candidateMap.size < this.maxSemanticNeighbors &&
        olderCandidates.length <= this.maxSemanticNeighbors
      ) {
        for (const oldTrace of olderCandidates) {
          if (candidateMap.size >= this.maxSemanticNeighbors) break;
          if (alreadyResolvedLosers.has(oldTrace.id) || oldTrace.supersededBy) continue;
          if (!candidateMap.has(oldTrace.id)) {
            candidateMap.set(oldTrace.id, oldTrace);
          }
        }
      }

      if (candidateMap.size === 0 || this.stopped || this.abortController.signal.aborted) {
        continue;
      }

      const winnerContentSnapshot = newTrace.content;
      const loserContentSnapshots = new Map<string, string>();
      for (const [id, cand] of candidateMap) {
        loserContentSnapshots.set(id, cand.content);
      }

      stats.llmCalls += 1;
      const adjudicated = await this.adjudicateWithLlm(newTrace, [...candidateMap.values()]);
      if (this.stopped || this.abortController.signal.aborted || adjudicated.length === 0) {
        continue;
      }

      for (const item of adjudicated) {
        if (this.stopped || this.abortController.signal.aborted) break;
        const loser = candidateMap.get(item.loserId);
        if (!loser || loser.supersededBy) continue;
        if (!passesSupersessionFence(loser, newTrace, this.store)) continue;
        if (!this.isStrictlyOlder(loser, newTrace, scopePosition)) continue;
        if (
          newTrace.content !== winnerContentSnapshot ||
          loser.content !== loserContentSnapshots.get(loser.id)
        ) {
          continue;
        }

        // The model judges what a sentence says. Every phrase counts as a fact here, so one the name check refuses still
        // keeps its memory from being replaced whole.
        const oldAnalysis = analyzeClauses(loser.content, false);
        const stated = oldAnalysis.slots;
        const savedKeys = new Set((loser.factSlots ?? []).map(canonicalSlotKey));
        const oldSlots = [...(loser.factSlots ?? []), ...stated.filter((s) => !savedKeys.has(canonicalSlotKey(s)))];
        const rawFactKey =
          item.factKey && item.factKey.includes(':') ? item.factKey : undefined;
        let validFactKey: string | undefined;
        if (rawFactKey) {
          const colonIdx = rawFactKey.indexOf(':');
          const subj = canonicalizeSubject(rawFactKey.slice(0, colonIdx));
          const pred = rawFactKey.slice(colonIdx + 1);
          if (subj && isValidPredicate(pred)) {
            const candidateKey = `${subj}:${pred}`;
            // Reject fabricated keys when deterministic extraction completely covered `loser` with other slots.
            const contradictsCompleteExtraction =
              oldAnalysis.allClausesRecognized &&
              oldSlots.length > 0 &&
              !oldSlots.some((s) => canonicalSlotKey(s) === candidateKey);
            if (!contradictsCompleteExtraction) {
              validFactKey = candidateKey;
            }
          }
        }

        const nextOldSupersededSlots = new Set<string>(loser.supersededSlots ?? []);
        if (validFactKey) nextOldSupersededSlots.add(validFactKey);
        const oldAllSlotKeys = oldSlots.map(canonicalSlotKey);
        const allExtractedCovered =
          oldAllSlotKeys.length === 0
            ? oldAnalysis.clauses.length <= 1
            : oldAllSlotKeys.length === 1 && validFactKey === undefined
              ? oldAnalysis.allClausesRecognized
              : validFactKey !== undefined &&
                oldAllSlotKeys.every((k) => nextOldSupersededSlots.has(k));
        const allLoserSlotsSuperseded = allExtractedCovered && !item.loserHasOtherLiveFacts;
        const mode = allLoserSlotsSuperseded ? 'whole-trace' : 'slot-only';
        if (mode === 'slot-only' && !validFactKey) {
          // Slot-only updates require a validated slot key so no phantom history is written without suppressing a slot.
          continue;
        }

        const prevVal = truncate60(
          item.previousValue || replacementHint?.oldSpan || loser.content,
        );
        const currVal = truncate60(
          item.currentValue || replacementHint?.newSpan || newTrace.content,
        );
        const record: TraceSupersessionRecord = {
          traceId: loser.id,
          currentTraceId: newTrace.id,
          ...(validFactKey ? { factKey: validFactKey } : {}),
          previousValue: prevVal,
          currentValue: currVal,
          previousTimestamp: loser.createdAt,
          supersededAt: Date.now(),
        };

        const applied = await this.applyRecord(
          newTrace,
          loser,
          record,
          mode,
          newSlots,
          analyzeClauses(loser.content, true, loser.factSlots).slots,
          winnerContentSnapshot,
          loserContentSnapshots.get(loser.id),
        );
        if (applied) {
          stats.supersessionsApplied += 1;
          if (mode === 'slot-only') stats.slotOnlyUpdates += 1;
          if (
            validFactKey &&
            this.factStore &&
            !this.stopped &&
            !isStoreTraceDeletedOrPending(this.store, newTrace.id)
          ) {
            const colonIdx = validFactKey.indexOf(':');
            const rawSubj = validFactKey.slice(0, colonIdx);
            const pred = validFactKey.slice(colonIdx + 1);
            const subj = resolveFactStoreSubject(newTrace, rawSubj);
            const adjudicatedFact = {
              subject: subj,
              predicate: pred,
              object: currVal,
              timestamp: newTrace.createdAt,
              sourceTraceIds: [newTrace.id],
              sourceSpan: newTrace.content,
            };
            if (typeof this.factStore.replaceTraceSlotFacts === 'function') {
              this.factStore.replaceTraceSlotFacts(newTrace.scope, newTrace.scopeId, newTrace.id, [
                adjudicatedFact,
              ]);
            } else {
              this.factStore.upsert(newTrace.scope, newTrace.scopeId, [adjudicatedFact]);
            }
          }
        }
      }
    }

    return stats;
  }

  private async applyRecord(
    winner: MemoryTrace,
    loser: MemoryTrace,
    record: TraceSupersessionRecord,
    mode: 'whole-trace' | 'slot-only',
    winnerSlots: readonly TraceFactSlot[],
    loserSlots: readonly TraceFactSlot[],
    expectedWinnerContent?: string,
    expectedLoserContent?: string,
  ): Promise<boolean> {
    if (this.stopped || this.abortController.signal.aborted) return false;
    if (typeof this.store.applySupersession !== 'function') return false;

    const res = await this.store.applySupersession(winner.id, loser.id, record, {
      mode,
      maxProvenanceHistory: this.maxProvenanceHistory,
      ...(winnerSlots.length > 0 ? { winnerFactSlots: [...winnerSlots] } : {}),
      ...(loserSlots.length > 0 ? { loserFactSlots: [...loserSlots] } : {}),
      ...(expectedWinnerContent !== undefined ? { expectedWinnerContent } : {}),
      ...(expectedLoserContent !== undefined ? { expectedLoserContent } : {}),
    });
    if (!res.applied) return false;

    if (!this.stopped && !this.abortController.signal.aborted) {
      const graph = this.getGraph();
      if (graph && graph.hasNode(winner.id) && graph.hasNode(loser.id)) {
        try {
          await graph.addEdge({
            sourceId: winner.id,
            targetId: loser.id,
            type: 'SUPERSEDES',
            weight: 0.9,
            createdAt: record.supersededAt,
          });
        } catch {
          // Graph edge emission is best-effort.
        }
      }
    }

    return true;
  }

  private async adjudicateWithLlm(
    newTrace: MemoryTrace,
    candidates: readonly MemoryTrace[],
  ): Promise<AdjudicatedSupersessionItem[]> {
    if (!this.llmInvoker || this.stopped || this.abortController.signal.aborted) return [];

    const candidateLines = candidates.map((c) => {
      const ts = new Date(c.createdAt).toISOString();
      const excerpt = c.content.length > 400 ? `${c.content.slice(0, 400)}...` : c.content;
      return `- id=${JSON.stringify(c.id)} | createdAt=${ts} | content=${JSON.stringify(excerpt)}`;
    });

    const userPrompt = [
      `New trace (id=${JSON.stringify(newTrace.id)}, createdAt=${new Date(newTrace.createdAt).toISOString()}):`,
      JSON.stringify(newTrace.content),
      '',
      'Older candidate traces in the same scope:',
      ...candidateLines,
      '',
      'Identify any older candidate claims superseded by the new trace. Return JSON only.',
    ].join('\n');

    let rawResponse: string;
    try {
      rawResponse = await this.invokeLlmBounded(ADJUDICATION_SYSTEM_PROMPT, userPrompt);
    } catch {
      return [];
    }

    if (this.stopped || this.abortController.signal.aborted) return [];
    return this.parseAdjudicationResponse(rawResponse);
  }

  private invokeLlmBounded(systemPrompt: string, userPrompt: string): Promise<string> {
    if (!this.llmInvoker) return Promise.reject(new Error('No llmInvoker configured'));
    if (this.stopped || this.abortController.signal.aborted) {
      return Promise.reject(new Error('AsyncFactSupersession aborted'));
    }

    const callController = new AbortController();
    const onParentAbort = (): void => callController.abort();
    this.abortController.signal.addEventListener('abort', onParentAbort, { once: true });

    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.abortController.signal.removeEventListener('abort', onParentAbort);
        callController.signal.removeEventListener('abort', onCallAbort);
        fn();
      };

      const onCallAbort = (): void => {
        finish(() => reject(new Error('AsyncFactSupersession aborted')));
      };
      callController.signal.addEventListener('abort', onCallAbort, { once: true });

      const timer = setTimeout(() => {
        callController.abort();
        finish(() => reject(new Error('AsyncFactSupersession LLM timeout')));
      }, this.llmTimeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();

      this.llmInvoker!(systemPrompt, userPrompt, callController.signal).then(
        (text) => finish(() => resolve(text)),
        (err) => finish(() => reject(err)),
      );
    });
  }

  private parseAdjudicationResponse(raw: string): AdjudicatedSupersessionItem[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripCodeFence(raw));
    } catch {
      return [];
    }
    if (!parsed || typeof parsed !== 'object') return [];
    const list = (parsed as { supersessions?: unknown }).supersessions;
    if (!Array.isArray(list)) return [];

    const out: AdjudicatedSupersessionItem[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const loserId = typeof rec.loserId === 'string' && rec.loserId.length > 0 ? rec.loserId : null;
      if (!loserId) continue;
      // Require an explicit boolean so omitted `loserHasOtherLiveFacts` never defaults to whole-trace suppression.
      if (typeof rec.loserHasOtherLiveFacts !== 'boolean') continue;
      const previousValue = typeof rec.previousValue === 'string' ? rec.previousValue : '';
      const currentValue = typeof rec.currentValue === 'string' ? rec.currentValue : '';
      const factKey = typeof rec.factKey === 'string' && rec.factKey.length > 0 ? rec.factKey : undefined;
      const loserHasOtherLiveFacts = rec.loserHasOtherLiveFacts;
      const reason = typeof rec.reason === 'string' ? rec.reason : undefined;
      out.push({
        loserId,
        ...(factKey ? { factKey } : {}),
        previousValue,
        currentValue,
        loserHasOtherLiveFacts,
        ...(reason ? { reason } : {}),
      });
    }
    return out;
  }
}
