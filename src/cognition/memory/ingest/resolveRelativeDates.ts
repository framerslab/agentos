/**
 * @file resolveRelativeDates.ts
 * @description Deterministic, linear-time `O(n)` calendar resolver for conversational
 * relative date expressions (`"last weekend"`, `"yesterday"`, `"next month"`,
 * `"last Fri"`, `"3 days ago"`, etc.).
 *
 * Designed with zero regular expressions (eliminating any polynomial backtracking risk)
 * and pure UTC calendar arithmetic so results are identical across host `TZ` settings.
 * Never mutates input text.
 *
 * @module agentos/memory/ingest/resolveRelativeDates
 */

import type { RelativeDateAnnotation } from '../core/types.js';

const DAY_MS = 86_400_000;

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

const MONTH_LOOKUP = new Map<string, number>([
  ['january', 1],
  ['jan', 1],
  ['february', 2],
  ['feb', 2],
  ['march', 3],
  ['mar', 3],
  ['april', 4],
  ['apr', 4],
  ['may', 5],
  ['june', 6],
  ['jun', 6],
  ['july', 7],
  ['jul', 7],
  ['august', 8],
  ['aug', 8],
  ['september', 9],
  ['sep', 9],
  ['sept', 9],
  ['october', 10],
  ['oct', 10],
  ['november', 11],
  ['nov', 11],
  ['december', 12],
  ['dec', 12],
]);

const FULL_WEEKDAY_LOOKUP = new Map<string, number>([
  ['sunday', 0],
  ['monday', 1],
  ['tuesday', 2],
  ['wednesday', 3],
  ['thursday', 4],
  ['friday', 5],
  ['saturday', 6],
]);

const ABBREV_WEEKDAY_LOOKUP = new Map<string, number>([
  ['sun', 0],
  ['mon', 1],
  ['tue', 2],
  ['tues', 2],
  ['wed', 3],
  ['weds', 3],
  ['thu', 4],
  ['thur', 4],
  ['thurs', 4],
  ['fri', 5],
  ['sat', 6],
]);

const ONES_1_TO_9 = new Map<string, number>([
  ['one', 1],
  ['two', 2],
  ['three', 3],
  ['four', 4],
  ['five', 5],
  ['six', 6],
  ['seven', 7],
  ['eight', 8],
  ['nine', 9],
]);

const NUMBER_WORDS = new Map<string, number>([
  ['a', 1],
  ['an', 1],
  ['one', 1],
  ['two', 2],
  ['three', 3],
  ['four', 4],
  ['five', 5],
  ['six', 6],
  ['seven', 7],
  ['eight', 8],
  ['nine', 9],
  ['ten', 10],
  ['eleven', 11],
  ['twelve', 12],
  ['thirteen', 13],
  ['fourteen', 14],
  ['fifteen', 15],
  ['sixteen', 16],
  ['seventeen', 17],
  ['eighteen', 18],
  ['nineteen', 19],
]);

const TENS_WORDS = new Map<string, number>([
  ['twenty', 20],
  ['thirty', 30],
  ['forty', 40],
  ['fifty', 50],
  ['sixty', 60],
  ['seventy', 70],
  ['eighty', 80],
  ['ninety', 90],
]);

const COMPOUND_AND_SCALE_WORDS = new Set<string>([
  'hundred',
  'hundreds',
  'thousand',
  'thousands',
  'million',
  'millions',
  'billion',
  'billions',
]);

const FRACTIONAL_PREFIX_WORDS = new Set<string>(['half', 'quarter']);

const NUMBER_BOUNDARY_WORDS = new Set<string>([
  'zero',
  ...NUMBER_WORDS.keys(),
  ...TENS_WORDS.keys(),
  ...COMPOUND_AND_SCALE_WORDS,
  'point',
]);
// Exclude indefinite articles 'a' and 'an' from blocking an adjacent number word ("about a five day trip" / "an eight week course").
NUMBER_BOUNDARY_WORDS.delete('a');
NUMBER_BOUNDARY_WORDS.delete('an');

const IDIOMATIC_JUST_YESTERDAY_CUES = new Set([
  'was',
  'were',
  'is',
  'be',
  'like',
  'feels',
  'felt',
  'seems',
  'seemed',
  'looks',
  'looked',
]);

const POSSESSIVE_OR_DETERMINER_BEFORE_MOD = new Set([
  'my',
  'your',
  'his',
  'its',
  'our',
  'their',
  'a',
  'an',
  'each',
  'every',
]);

/**
 * Words before `"her"` that introduce `"her"` as a possessive determiner (`"in her last year"`,
 * `"during her next month of residency"`) rather than an object pronoun (`"called her last Tues"`,
 * `"met her last year"`, `"will see her next Mon"`).
 */
const POSSESSIVE_HER_CUES = new Set([
  'in',
  'during',
  'throughout',
  'within',
  'on',
  'at',
  'from',
  'of',
  'into',
  'was',
  'were',
  'is',
]);

const DURATION_PREPOSITIONS = new Set([
  'in',
  'over',
  'for',
  'during',
  'within',
  'throughout',
]);

const PAST_MODIFIERS = new Set(['last', 'past', 'previous']);
const FUTURE_MODIFIERS = new Set(['next', 'coming', 'upcoming', 'following']);

type CalendarUnit = 'day' | 'week' | 'month' | 'year';

const UNIT_LOOKUP = new Map<string, CalendarUnit>([
  ['day', 'day'],
  ['days', 'day'],
  ['week', 'week'],
  ['weeks', 'week'],
  ['month', 'month'],
  ['months', 'month'],
  ['year', 'year'],
  ['years', 'year'],
]);

export interface ResolveRelativeDatesOptions {
  /**
   * Optional explicit IANA time zone (e.g. `'America/Los_Angeles'`, `'UTC'`) applied when
   * converting an instant (`Date`, Unix timestamp, or ISO timestamp with `'Z'` / offset) to its
   * anchor calendar date. When omitted, UTC / literal date components are used so output is
   * invariant across host `TZ` settings.
   */
  timeZone?: string;
  /** First day of week for `"last week"` / `"next week"` (`0` = Sunday, `1` = Monday). @default 1 */
  weekStartsOn?: 0 | 1;
}

/** Structured output returned by {@link resolveRelativeDates}. */
export interface ResolveRelativeDatesResult {
  /** Ordered non-overlapping relative-date annotations resolved against `anchorDate`. */
  annotations: RelativeDateAnnotation[];
  /** Concise human- and BM25-readable summary line using full English month names (empty when `annotations` is empty). */
  contextSummary: string;
}

interface CalendarYmd {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
}

interface ScanToken {
  raw: string;
  lower: string;
  start: number;
  end: number;
  sepBefore: 'start' | 'space' | 'punct';
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isWordCode(code: number): boolean {
  return isAsciiAlpha(code) || isAsciiDigit(code);
}

function isHorizontalSpace(code: number): boolean {
  return code === 32 || code === 9;
}

function isAnyWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function pad4(n: number): string {
  if (n >= 1000) return String(n);
  if (n >= 100) return `0${n}`;
  if (n >= 10) return `00${n}`;
  return `000${n}`;
}

function utcMidnightDate(year: number, month: number, day: number): Date {
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

function daysInMonth(year: number, month: number): number {
  const d = new Date(0);
  d.setUTCFullYear(year, month, 0);
  d.setUTCHours(0, 0, 0, 0);
  return d.getUTCDate();
}

function isValidYmd(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || year < 100 || year > 9999) return false;
  if (!Number.isInteger(month) || month < 1 || month > 12) return false;
  if (!Number.isInteger(day) || day < 1 || day > daysInMonth(year, month)) return false;
  return true;
}

function ymdToUtcMs(ymd: CalendarYmd): number {
  return utcMidnightDate(ymd.year, ymd.month, ymd.day).getTime();
}

function utcMsToYmd(ms: number): CalendarYmd {
  const d = new Date(ms);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

function ymdToIso(ymd: CalendarYmd): string {
  return `${pad4(ymd.year)}-${pad2(ymd.month)}-${pad2(ymd.day)}`;
}

function formatSingleDay(ymd: CalendarYmd): string {
  return `${ymd.day} ${MONTH_NAMES[ymd.month - 1]} ${ymd.year}`;
}

function formatDayRange(startYmd: CalendarYmd, endYmd: CalendarYmd): string {
  if (
    startYmd.year === endYmd.year &&
    startYmd.month === endYmd.month &&
    startYmd.day === endYmd.day
  ) {
    return formatSingleDay(startYmd);
  }
  if (startYmd.year === endYmd.year && startYmd.month === endYmd.month) {
    return `${startYmd.day}\u2013${endYmd.day} ${MONTH_NAMES[startYmd.month - 1]} ${startYmd.year}`;
  }
  if (startYmd.year === endYmd.year) {
    return `${startYmd.day} ${MONTH_NAMES[startYmd.month - 1]}\u2013${endYmd.day} ${MONTH_NAMES[endYmd.month - 1]} ${startYmd.year}`;
  }
  return `${formatSingleDay(startYmd)}\u2013${formatSingleDay(endYmd)}`;
}

function addMonthsClamped(ymd: CalendarYmd, deltaMonths: number): CalendarYmd {
  const zeroBasedTotal = ymd.year * 12 + (ymd.month - 1) + deltaMonths;
  const targetYear = Math.floor(zeroBasedTotal / 12);
  const targetMonth = ((zeroBasedTotal % 12) + 12) % 12 + 1;
  const clampedDay = Math.min(ymd.day, daysInMonth(targetYear, targetMonth));
  return { year: targetYear, month: targetMonth, day: clampedDay };
}

function parsePositiveIntStrict(token: string, maxVal: number): number | undefined {
  if (token.length === 0 || token.length > 4) return undefined;
  let value = 0;
  for (let i = 0; i < token.length; i++) {
    const code = token.charCodeAt(i);
    if (!isAsciiDigit(code)) return undefined;
    value = value * 10 + (code - 48);
  }
  return value >= 1 && value <= maxVal ? value : undefined;
}

function instantToYmd(ms: number, timeZone?: string): CalendarYmd | null {
  if (!Number.isFinite(ms)) return null;
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(new Date(ms));
      let year = 0;
      let month = 0;
      let day = 0;
      for (const p of parts) {
        if (p.type === 'year') year = Number(p.value);
        else if (p.type === 'month') month = Number(p.value);
        else if (p.type === 'day') day = Number(p.value);
      }
      if (isValidYmd(year, month, day)) {
        return { year, month, day };
      }
    } catch {
      return null;
    }
  }
  const ymd = utcMsToYmd(ms);
  return isValidYmd(ymd.year, ymd.month, ymd.day) ? ymd : null;
}

function hasExplicitTimezoneDesignator(rest: string): boolean {
  const s = rest.trim();
  if (s.length === 0) return false;
  const upper = s.toUpperCase();
  if (
    upper.endsWith('Z') ||
    upper.endsWith('GMT') ||
    upper.endsWith('UTC')
  ) {
    return true;
  }
  // Check for trailing numeric UTC offset (+HH:MM, -HH:MM, +HHMM, -HHMM, +HH, -HH) after a time separator.
  const colonIdx = s.indexOf(':');
  if (colonIdx === -1) return false;
  for (let i = colonIdx + 1; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch === 43 || ch === 45) {
      // '+' or '-'
      const tail = s.slice(i + 1).trim();
      if (tail.length === 2 && isAsciiDigit(tail.charCodeAt(0)) && isAsciiDigit(tail.charCodeAt(1))) {
        return true;
      }
      if (
        tail.length === 4 &&
        isAsciiDigit(tail.charCodeAt(0)) &&
        isAsciiDigit(tail.charCodeAt(1)) &&
        isAsciiDigit(tail.charCodeAt(2)) &&
        isAsciiDigit(tail.charCodeAt(3))
      ) {
        return true;
      }
      if (
        tail.length === 5 &&
        isAsciiDigit(tail.charCodeAt(0)) &&
        isAsciiDigit(tail.charCodeAt(1)) &&
        tail.charCodeAt(2) === 58 &&
        isAsciiDigit(tail.charCodeAt(3)) &&
        isAsciiDigit(tail.charCodeAt(4))
      ) {
        return true;
      }
    }
  }
  return false;
}

function parseLeadingIsoPrefix(trimmed: string): {
  ymd: CalendarYmd;
  hasTimePart: boolean;
  hasExplicitTz: boolean;
} | null {
  if (trimmed.length < 8) return null;
  for (let i = 0; i < 4; i++) {
    if (!isAsciiDigit(trimmed.charCodeAt(i))) return null;
  }
  const sep1 = trimmed.charCodeAt(4);
  if (sep1 !== 45 && sep1 !== 47) return null; // '-' or '/'
  let pos = 5;
  let monthDigits = 0;
  while (pos < trimmed.length && monthDigits < 2 && isAsciiDigit(trimmed.charCodeAt(pos))) {
    pos++;
    monthDigits++;
  }
  if (monthDigits === 0 || pos >= trimmed.length || trimmed.charCodeAt(pos) !== sep1) {
    return null;
  }
  pos++;
  const dayStart = pos;
  let dayDigits = 0;
  while (pos < trimmed.length && dayDigits < 2 && isAsciiDigit(trimmed.charCodeAt(pos))) {
    pos++;
    dayDigits++;
  }
  if (dayDigits === 0) return null;
  if (pos < trimmed.length && isWordCode(trimmed.charCodeAt(pos)) && trimmed.charCodeAt(pos) !== 84 && trimmed.charCodeAt(pos) !== 116) {
    return null;
  }
  const year = Number(trimmed.slice(0, 4));
  const month = Number(trimmed.slice(5, 5 + monthDigits));
  const day = Number(trimmed.slice(dayStart, dayStart + dayDigits));
  if (!isValidYmd(year, month, day)) return null;
  const rest = trimmed.slice(pos).trim();
  const hasTimePart = rest.length > 0 && (trimmed[pos] === 'T' || trimmed[pos] === 't' || rest.includes(':'));
  const hasExplicitTz = hasTimePart && hasExplicitTimezoneDesignator(rest);
  return { ymd: { year, month, day }, hasTimePart, hasExplicitTz };
}

function parseEnglishDateTokens(trimmed: string): CalendarYmd | null {
  // Scan alphanumeric tokens with adjacent characters so clock fragments like "1:56" are never mistaken for day numbers.
  const parts: Array<{ lower: string; start: number; end: number }> = [];
  let start = -1;
  for (let i = 0; i < trimmed.length; i++) {
    if (isWordCode(trimmed.charCodeAt(i))) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      parts.push({ lower: trimmed.slice(start, i).toLowerCase(), start, end: i });
      start = -1;
    }
  }
  if (start !== -1) {
    parts.push({ lower: trimmed.slice(start).toLowerCase(), start, end: trimmed.length });
  }

  const isClockAdjacent = (tok: { start: number; end: number }): boolean => {
    const prev = tok.start > 0 ? trimmed.charCodeAt(tok.start - 1) : 0;
    const next = tok.end < trimmed.length ? trimmed.charCodeAt(tok.end) : 0;
    return prev === 58 || next === 58; // ':'
  };

  for (let i = 0; i < parts.length; i++) {
    const month = MONTH_LOOKUP.get(parts[i].lower);
    if (month === undefined) continue;

    // Form 1: "<day> <Month>[,] <year>" (e.g. "9 August 2023" or "1:56 pm on 8 May, 2023")
    if (i >= 1 && i + 1 < parts.length && !isClockAdjacent(parts[i - 1])) {
      const day = parsePositiveIntStrict(parts[i - 1].lower, 31);
      const year =
        parts[i + 1].lower.length === 4 ? parsePositiveIntStrict(parts[i + 1].lower, 9999) : undefined;
      if (day !== undefined && year !== undefined && year >= 1000 && isValidYmd(year, month, day)) {
        return { year, month, day };
      }
    }

    // Form 2: "<Month> <day>[,] <year>" (e.g. "August 9, 2023")
    if (i + 2 < parts.length && !isClockAdjacent(parts[i + 1])) {
      const day = parsePositiveIntStrict(parts[i + 1].lower, 31);
      const year =
        parts[i + 2].lower.length === 4 ? parsePositiveIntStrict(parts[i + 2].lower, 9999) : undefined;
      if (day !== undefined && year !== undefined && year >= 1000 && isValidYmd(year, month, day)) {
        return { year, month, day };
      }
    }
  }
  return null;
}

function normalizeIsoOffsetForDateParse(s: string): string {
  const colonIdx = s.indexOf(':');
  if (colonIdx === -1) return s;
  const len = s.length;
  // Normalize trailing hour-only `+HH` / `-HH` to `+HH:00` / `-HH:00`.
  if (len >= colonIdx + 4) {
    const sign3 = s.charCodeAt(len - 3);
    if (
      (sign3 === 43 || sign3 === 45) &&
      isAsciiDigit(s.charCodeAt(len - 2)) &&
      isAsciiDigit(s.charCodeAt(len - 1))
    ) {
      return `${s}:00`;
    }
  }
  // Normalize trailing compact `+HHMM` / `-HHMM` to `+HH:MM` / `-HH:MM`.
  if (len >= colonIdx + 6) {
    const sign5 = s.charCodeAt(len - 5);
    if (
      (sign5 === 43 || sign5 === 45) &&
      isAsciiDigit(s.charCodeAt(len - 4)) &&
      isAsciiDigit(s.charCodeAt(len - 3)) &&
      isAsciiDigit(s.charCodeAt(len - 2)) &&
      isAsciiDigit(s.charCodeAt(len - 1))
    ) {
      return `${s.slice(0, len - 2)}:${s.slice(len - 2)}`;
    }
  }
  return s;
}

/**
 * Deterministic host-`TZ`-invariant parser converting `anchorDate` into `{ year, month, day }`.
 */
export function parseAnchorCalendarDate(
  anchorDate: Date | number | string,
  options?: ResolveRelativeDatesOptions,
): CalendarYmd | null {
  if (typeof anchorDate === 'number') {
    return instantToYmd(anchorDate, options?.timeZone);
  }
  if (anchorDate instanceof Date) {
    return instantToYmd(anchorDate.getTime(), options?.timeZone);
  }
  if (typeof anchorDate === 'string') {
    const trimmed = anchorDate.trim();
    if (trimmed.length === 0) return null;
    const isoLead = parseLeadingIsoPrefix(trimmed);
    if (isoLead) {
      // Only convert through `Date.parse` when the anchor string carries an explicit UTC/offset
      // designator (`Z`, `GMT`, `UTC`, `+HH:MM`, `-HH:MM`, `+HHMM`, `+HH`); offset-free wall-clock
      // ISO strings (`2023-08-09T23:30:00`) keep their literal calendar date across all host `TZ` settings.
      if (options?.timeZone && isoLead.hasTimePart && isoLead.hasExplicitTz) {
        const parsedMs = Date.parse(normalizeIsoOffsetForDateParse(trimmed));
        if (Number.isFinite(parsedMs)) {
          return instantToYmd(parsedMs, options.timeZone);
        }
      }
      return isoLead.ymd;
    }
    if (options?.timeZone && hasExplicitTimezoneDesignator(trimmed)) {
      const directMs = Date.parse(trimmed);
      const parsedMs = Number.isFinite(directMs)
        ? directMs
        : Date.parse(normalizeIsoOffsetForDateParse(trimmed));
      if (Number.isFinite(parsedMs)) {
        return instantToYmd(parsedMs, options.timeZone);
      }
    }
    const english = parseEnglishDateTokens(trimmed);
    if (english) return english;
  }
  return null;
}

/** Formats a parsed `anchorDate` as `"D Month YYYY"` (e.g. `"9 August 2023"`), or `undefined` when invalid. */
export function formatAnchorCalendarDate(
  anchorDate: Date | number | string,
  options?: ResolveRelativeDatesOptions,
): string | undefined {
  const ymd = parseAnchorCalendarDate(anchorDate, options);
  return ymd ? formatSingleDay(ymd) : undefined;
}

/**
 * Mark excluded code spans (fenced ```...``` and single-line `...`) and URLs (`http://`, `https://`, `www.`)
 * in a single `O(n)` pass so tokens inside code or links are never treated as natural-language dates.
 */
function buildExcludedMask(text: string): Uint8Array {
  const len = text.length;
  const mask = new Uint8Array(len);
  let i = 0;
  while (i < len) {
    const code = text.charCodeAt(i);

    // Backtick code spans
    if (code === 96) {
      if (i + 2 < len && text.charCodeAt(i + 1) === 96 && text.charCodeAt(i + 2) === 96) {
        const closeFence = text.indexOf('```', i + 3);
        const end = closeFence === -1 ? len : closeFence + 3;
        mask.fill(1, i, end);
        i = end;
        continue;
      }
      // Single-line inline backtick span: close before next newline
      let closeTick = -1;
      for (let j = i + 1; j < len; j++) {
        const c = text.charCodeAt(j);
        if (c === 10 || c === 13) break;
        if (c === 96) {
          closeTick = j;
          break;
        }
      }
      if (closeTick !== -1) {
        mask.fill(1, i, closeTick + 1);
        i = closeTick + 1;
        continue;
      }
    }

    // URL spans starting at word boundary (`http://`, `https://`, `www.`)
    if (i === 0 || !isWordCode(text.charCodeAt(i - 1))) {
      const isHttp =
        (code === 104 || code === 72) &&
        (text.startsWith('http://', i) ||
          text.startsWith('https://', i) ||
          text.startsWith('HTTP://', i) ||
          text.startsWith('HTTPS://', i));
      const isWww =
        (code === 119 || code === 87) &&
        (text.startsWith('www.', i) || text.startsWith('WWW.', i));
      if (isHttp || isWww) {
        let end = i;
        while (end < len) {
          const c = text.charCodeAt(end);
          if (isAnyWhitespace(c) || c === 60 || c === 62 || c === 34) break;
          end++;
        }
        mask.fill(1, i, end);
        i = end;
        continue;
      }
    }

    i++;
  }
  return mask;
}

function tokenizeNonExcluded(text: string, mask: Uint8Array): ScanToken[] {
  const tokens: ScanToken[] = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    if (mask[i] === 1 || !isWordCode(text.charCodeAt(i))) {
      i++;
      continue;
    }
    const start = i;
    while (i < len && mask[i] === 0 && isWordCode(text.charCodeAt(i))) {
      i++;
    }
    const end = i;
    let sepBefore: 'start' | 'space' | 'punct' = 'start';
    if (tokens.length > 0) {
      const prevEnd = tokens[tokens.length - 1].end;
      let onlyHorizSpace = end > prevEnd;
      for (let k = prevEnd; k < start; k++) {
        if (mask[k] === 1 || !isHorizontalSpace(text.charCodeAt(k))) {
          onlyHorizSpace = false;
          break;
        }
      }
      sepBefore = onlyHorizSpace ? 'space' : 'punct';
    }
    const raw = text.slice(start, end);
    tokens.push({
      raw,
      lower: raw.toLowerCase(),
      start,
      end,
      sepBefore,
    });
  }
  return tokens;
}

function isSpaceLinked(tokens: readonly ScanToken[], idx: number): boolean {
  return idx > 0 && idx < tokens.length && tokens[idx].sepBefore === 'space';
}

/**
 * True when `tokens[endIdx]` is immediately followed by `"of <noun>"` (e.g. `"last week of June"`,
 * `"first weekend of August"`, `"in my last year of college"`, `"last day of school"`).
 */
function isFollowedByOfPhrase(tokens: readonly ScanToken[], endIdx: number): boolean {
  return (
    isSpaceLinked(tokens, endIdx + 1) &&
    tokens[endIdx + 1].lower === 'of' &&
    isSpaceLinked(tokens, endIdx + 2)
  );
}

function isAllAsciiDigits(token: string): boolean {
  if (token.length === 0) return false;
  for (let i = 0; i < token.length; i++) {
    if (!isAsciiDigit(token.charCodeAt(i))) return false;
  }
  return true;
}

function isNumberBoundaryToken(lower: string): boolean {
  return NUMBER_BOUNDARY_WORDS.has(lower) || isAllAsciiDigits(lower);
}

function isSingleHyphenBetween(text: string, prevEnd: number, nextStart: number): boolean {
  return nextStart === prevEnd + 1 && text.charCodeAt(prevEnd) === 45; // '-'
}

function hasAdjacentDecimalPoint(text: string, start: number, end: number): boolean {
  if (start >= 2 && text.charCodeAt(start - 1) === 46 && isAsciiDigit(text.charCodeAt(start - 2))) {
    return true;
  }
  if (end + 1 < text.length && text.charCodeAt(end) === 46 && isAsciiDigit(text.charCodeAt(end + 1))) {
    return true;
  }
  return false;
}

function hasAdjacentFractionSlash(
  tokens: readonly ScanToken[],
  text: string,
  idx: number,
  start: number,
  end: number,
): boolean {
  // Compact `1/2`: numerator immediately before `/<digit>` or denominator immediately after `<digit>/`.
  if (start >= 2 && text.charCodeAt(start - 1) === 47 && isAsciiDigit(text.charCodeAt(start - 2))) {
    return true;
  }
  if (end + 1 < text.length && text.charCodeAt(end) === 47 && isAsciiDigit(text.charCodeAt(end + 1))) {
    return true;
  }
  // Spaced `1 / 2`: adjacent digit token separated only by horizontal whitespace and a single `/`.
  const onlySpacedSlashBetween = (leftEnd: number, rightStart: number): boolean => {
    let slashes = 0;
    for (let k = leftEnd; k < rightStart; k++) {
      const ch = text.charCodeAt(k);
      if (ch === 47) slashes += 1;
      else if (!isHorizontalSpace(ch)) return false;
    }
    return slashes === 1;
  };
  if (
    idx > 0 &&
    isAllAsciiDigits(tokens[idx - 1].lower) &&
    onlySpacedSlashBetween(tokens[idx - 1].end, start)
  ) {
    return true;
  }
  if (
    idx + 1 < tokens.length &&
    isAllAsciiDigits(tokens[idx + 1].lower) &&
    onlySpacedSlashBetween(end, tokens[idx + 1].start)
  ) {
    return true;
  }
  return false;
}

function hasAdjacentThousandsComma(text: string, start: number, end: number): boolean {
  // Trailing 3-digit grouped fragment after `digits,` (e.g. `500` in `1,500 years ago`).
  if (
    end - start === 3 &&
    start >= 2 &&
    text.charCodeAt(start - 1) === 44 &&
    isAsciiDigit(text.charCodeAt(start - 2)) &&
    isAsciiDigit(text.charCodeAt(start)) &&
    isAsciiDigit(text.charCodeAt(start + 1)) &&
    isAsciiDigit(text.charCodeAt(start + 2))
  ) {
    return true;
  }
  // Leading grouped prefix before `,DDD` (e.g. `1` in `1,500 years ago`).
  if (
    end + 4 <= text.length &&
    isAsciiDigit(text.charCodeAt(end - 1)) &&
    text.charCodeAt(end) === 44 &&
    isAsciiDigit(text.charCodeAt(end + 1)) &&
    isAsciiDigit(text.charCodeAt(end + 2)) &&
    isAsciiDigit(text.charCodeAt(end + 3)) &&
    (end + 4 === text.length || !isAsciiDigit(text.charCodeAt(end + 4)))
  ) {
    return true;
  }
  return false;
}

function isCapitalizedAbbrev(raw: string): boolean {
  if (raw.length < 2) return false;
  const first = raw.charCodeAt(0);
  const second = raw.charCodeAt(1);
  return first >= 65 && first <= 90 && second >= 97 && second <= 122;
}

function resolveWeekdayToken(tok: ScanToken): number | undefined {
  const full = FULL_WEEKDAY_LOOKUP.get(tok.lower);
  if (full !== undefined) return full;
  if (isCapitalizedAbbrev(tok.raw)) {
    return ABBREV_WEEKDAY_LOOKUP.get(tok.lower);
  }
  return undefined;
}

/**
 * Parses an integer or English count (`1..3650`, including compound `"twenty-one"`..`"ninety-nine"`)
 * starting at `tokens[idx]`, rejecting fractional decimals (`"1.5"`) and suffixes of larger numbers.
 */
function parseCompoundCountAt(
  tokens: readonly ScanToken[],
  text: string,
  idx: number,
): { count: number; nextIdx: number } | undefined {
  if (idx < 0 || idx >= tokens.length) return undefined;
  const tok = tokens[idx];
  if (
    hasAdjacentDecimalPoint(text, tok.start, tok.end) ||
    hasAdjacentThousandsComma(text, tok.start, tok.end) ||
    hasAdjacentFractionSlash(tokens, text, idx, tok.start, tok.end)
  ) {
    return undefined;
  }

  if (
    idx > 0 &&
    (isSpaceLinked(tokens, idx) || isSingleHyphenBetween(text, tokens[idx - 1].end, tok.start)) &&
    (isNumberBoundaryToken(tokens[idx - 1].lower) ||
      FRACTIONAL_PREFIX_WORDS.has(tokens[idx - 1].lower) ||
      (tokens[idx - 1].lower === 'and' &&
        idx >= 2 &&
        isSpaceLinked(tokens, idx - 1) &&
        COMPOUND_AND_SCALE_WORDS.has(tokens[idx - 2].lower)))
  ) {
    return undefined;
  }

  const tens = TENS_WORDS.get(tok.lower);
  if (tens !== undefined) {
    if (
      idx + 1 < tokens.length &&
      (isSpaceLinked(tokens, idx + 1) ||
        isSingleHyphenBetween(text, tok.end, tokens[idx + 1].start))
    ) {
      const nextTok = tokens[idx + 1];
      const ones = ONES_1_TO_9.get(nextTok.lower);
      if (ones !== undefined) {
        if (hasAdjacentDecimalPoint(text, nextTok.start, nextTok.end)) return undefined;
        if (
          idx + 2 < tokens.length &&
          (isSpaceLinked(tokens, idx + 2) ||
            isSingleHyphenBetween(text, nextTok.end, tokens[idx + 2].start)) &&
          isNumberBoundaryToken(tokens[idx + 2].lower)
        ) {
          return undefined;
        }
        return { count: tens + ones, nextIdx: idx + 2 };
      }
      if (isNumberBoundaryToken(nextTok.lower)) return undefined;
    }
    return { count: tens, nextIdx: idx + 1 };
  }

  const single =
    NUMBER_WORDS.get(tok.lower) ?? parsePositiveIntStrict(tok.lower, 3650);
  if (single === undefined) return undefined;
  if (
    idx + 1 < tokens.length &&
    (isSpaceLinked(tokens, idx + 1) ||
      isSingleHyphenBetween(text, tok.end, tokens[idx + 1].start)) &&
    isNumberBoundaryToken(tokens[idx + 1].lower)
  ) {
    return undefined;
  }
  return { count: single, nextIdx: idx + 1 };
}

function isIdiomaticYesterday(tokens: readonly ScanToken[], idx: number): boolean {
  if (!isSpaceLinked(tokens, idx)) return false;
  const prev1 = tokens[idx - 1].lower;
  // Suppress simile/copula "like just yesterday", "was just yesterday", "feels just yesterday",
  // while preserving literal "I signed the lease just yesterday" / "Just yesterday we spoke".
  if (prev1 === 'just') {
    if (!isSpaceLinked(tokens, idx - 1)) return false;
    return IDIOMATIC_JUST_YESTERDAY_CUES.has(tokens[idx - 2].lower);
  }
  // "feels like yesterday", "seems like yesterday", "looks like yesterday"
  if (prev1 === 'like') return true;
  // "born yesterday"
  if (prev1 === 'born') return true;
  // "like it was yesterday", "as if it were yesterday"
  if ((prev1 === 'was' || prev1 === 'were') && isSpaceLinked(tokens, idx - 1)) {
    const prev2 = tokens[idx - 2].lower;
    if (prev2 === 'it' && isSpaceLinked(tokens, idx - 2)) {
      const prev3 = tokens[idx - 3].lower;
      if (prev3 === 'like' || prev3 === 'if' || prev3 === 'as') return true;
    }
  }
  return false;
}

function isIdiomaticTomorrow(tokens: readonly ScanToken[], idx: number): boolean {
  if (!isSpaceLinked(tokens, idx)) return false;
  const prev1 = tokens[idx - 1].lower;
  return prev1 === 'no' || prev1 === 'gone';
}

function makeSingleDayAnnotation(
  text: string,
  startOffset: number,
  endOffset: number,
  dayMs: number,
): RelativeDateAnnotation | null {
  if (!Number.isFinite(dayMs)) return null;
  const ymd = utcMsToYmd(dayMs);
  if (!isValidYmd(ymd.year, ymd.month, ymd.day)) return null;
  return {
    phrase: text.slice(startOffset, endOffset),
    resolvedText: formatSingleDay(ymd),
    startIso: ymdToIso(ymd),
    startOffset,
    endOffset,
  };
}

function makeRangeAnnotation(
  text: string,
  startOffset: number,
  endOffset: number,
  startMs: number,
  endMs: number,
): RelativeDateAnnotation | null {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const sYmd = utcMsToYmd(startMs);
  const eYmd = utcMsToYmd(endMs);
  if (!isValidYmd(sYmd.year, sYmd.month, sYmd.day) || !isValidYmd(eYmd.year, eYmd.month, eYmd.day)) {
    return null;
  }
  const sIso = ymdToIso(sYmd);
  const eIso = ymdToIso(eYmd);
  return {
    phrase: text.slice(startOffset, endOffset),
    resolvedText: formatDayRange(sYmd, eYmd),
    startIso: sIso,
    ...(eIso !== sIso ? { endIso: eIso } : {}),
    startOffset,
    endOffset,
  };
}

function makeMonthAnnotation(
  text: string,
  startOffset: number,
  endOffset: number,
  year: number,
  month: number,
): RelativeDateAnnotation | null {
  if (!isValidYmd(year, month, 1)) return null;
  const lastDay = daysInMonth(year, month);
  return {
    phrase: text.slice(startOffset, endOffset),
    resolvedText: `${MONTH_NAMES[month - 1]} ${year}`,
    startIso: ymdToIso({ year, month, day: 1 }),
    endIso: ymdToIso({ year, month, day: lastDay }),
    startOffset,
    endOffset,
  };
}

function makeYearAnnotation(
  text: string,
  startOffset: number,
  endOffset: number,
  year: number,
): RelativeDateAnnotation | null {
  if (!isValidYmd(year, 1, 1)) return null;
  return {
    phrase: text.slice(startOffset, endOffset),
    resolvedText: String(year),
    startIso: `${pad4(year)}-01-01`,
    endIso: `${pad4(year)}-12-31`,
    startOffset,
    endOffset,
  };
}

function pushIfValid(
  annotations: RelativeDateAnnotation[],
  ann: RelativeDateAnnotation | null,
): void {
  if (ann !== null) annotations.push(ann);
}

function shiftByCalendarUnit(
  anchorYmd: CalendarYmd,
  anchorMs: number,
  count: number,
  unit: CalendarUnit,
  direction: -1 | 1,
): number {
  const signed = count * direction;
  if (unit === 'day') return anchorMs + signed * DAY_MS;
  if (unit === 'week') return anchorMs + signed * 7 * DAY_MS;
  if (unit === 'month') return ymdToUtcMs(addMonthsClamped(anchorYmd, signed));
  return ymdToUtcMs(addMonthsClamped(anchorYmd, signed * 12));
}

/**
 * Resolve relative calendar phrases in `text` against `anchorDate` without mutating `text`.
 */
export function resolveRelativeDates(
  text: string,
  anchorDate: Date | number | string,
  options?: ResolveRelativeDatesOptions,
): ResolveRelativeDatesResult {
  if (typeof text !== 'string' || text.length === 0) {
    return { annotations: [], contextSummary: '' };
  }
  const anchorYmd = parseAnchorCalendarDate(anchorDate, options);
  if (!anchorYmd) {
    return { annotations: [], contextSummary: '' };
  }

  const weekStartsOn: 0 | 1 = options?.weekStartsOn === 0 ? 0 : 1;
  const anchorMs = ymdToUtcMs(anchorYmd);
  const anchorDow = new Date(anchorMs).getUTCDay(); // 0 = Sun .. 6 = Sat

  const mask = buildExcludedMask(text);
  const tokens = tokenizeNonExcluded(text, mask);
  const annotations: RelativeDateAnnotation[] = [];

  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    const w = tok.lower;

    // 1. "(the) day before yesterday" / "(the) day after tomorrow"
    if (
      w === 'the' &&
      isSpaceLinked(tokens, i + 1) &&
      tokens[i + 1].lower === 'day' &&
      isSpaceLinked(tokens, i + 2) &&
      isSpaceLinked(tokens, i + 3)
    ) {
      const prep = tokens[i + 2].lower;
      const target = tokens[i + 3].lower;
      if (prep === 'before' && target === 'yesterday') {
        pushIfValid(
          annotations,
          makeSingleDayAnnotation(text, tok.start, tokens[i + 3].end, anchorMs - 2 * DAY_MS),
        );
        i += 4;
        continue;
      }
      if (prep === 'after' && target === 'tomorrow') {
        pushIfValid(
          annotations,
          makeSingleDayAnnotation(text, tok.start, tokens[i + 3].end, anchorMs + 2 * DAY_MS),
        );
        i += 4;
        continue;
      }
    }
    if (
      w === 'day' &&
      isSpaceLinked(tokens, i + 1) &&
      isSpaceLinked(tokens, i + 2)
    ) {
      const prep = tokens[i + 1].lower;
      const target = tokens[i + 2].lower;
      if (prep === 'before' && target === 'yesterday') {
        pushIfValid(
          annotations,
          makeSingleDayAnnotation(text, tok.start, tokens[i + 2].end, anchorMs - 2 * DAY_MS),
        );
        i += 3;
        continue;
      }
      if (prep === 'after' && target === 'tomorrow') {
        pushIfValid(
          annotations,
          makeSingleDayAnnotation(text, tok.start, tokens[i + 2].end, anchorMs + 2 * DAY_MS),
        );
        i += 3;
        continue;
      }
    }

    // 2. Trailing duration prepositions: "in/over/for/during/within/throughout the last/past <unit | N units>"
    if (
      DURATION_PREPOSITIONS.has(w) &&
      isSpaceLinked(tokens, i + 1) &&
      tokens[i + 1].lower === 'the' &&
      isSpaceLinked(tokens, i + 2) &&
      (tokens[i + 2].lower === 'last' || tokens[i + 2].lower === 'past') &&
      isSpaceLinked(tokens, i + 3)
    ) {
      const afterMod = tokens[i + 3].lower;
      const singleUnit = UNIT_LOOKUP.get(afterMod);
      if (
        singleUnit !== undefined &&
        (afterMod === 'day' || afterMod === 'week' || afterMod === 'month' || afterMod === 'year')
      ) {
        if (!isFollowedByOfPhrase(tokens, i + 3)) {
          const startMs = shiftByCalendarUnit(anchorYmd, anchorMs, 1, singleUnit, -1);
          pushIfValid(
            annotations,
            makeRangeAnnotation(text, tok.start, tokens[i + 3].end, startMs, anchorMs),
          );
        }
        i += 4;
        continue;
      }
      const parsedCount = parseCompoundCountAt(tokens, text, i + 3);
      if (parsedCount !== undefined && isSpaceLinked(tokens, parsedCount.nextIdx)) {
        const unitIdx = parsedCount.nextIdx;
        const pluralUnit = UNIT_LOOKUP.get(tokens[unitIdx].lower);
        if (pluralUnit !== undefined) {
          if (!isFollowedByOfPhrase(tokens, unitIdx)) {
            const startMs = shiftByCalendarUnit(anchorYmd, anchorMs, parsedCount.count, pluralUnit, -1);
            pushIfValid(
              annotations,
              makeRangeAnnotation(text, tok.start, tokens[unitIdx].end, startMs, anchorMs),
            );
          }
          i = unitIdx + 1;
          continue;
        }
      }
    }

    // 3. Standalone "yesterday" / "tomorrow" (excluding idioms)
    if (w === 'yesterday') {
      if (!isIdiomaticYesterday(tokens, i)) {
        pushIfValid(
          annotations,
          makeSingleDayAnnotation(text, tok.start, tok.end, anchorMs - DAY_MS),
        );
      }
      i += 1;
      continue;
    }
    if (w === 'tomorrow') {
      if (!isIdiomaticTomorrow(tokens, i)) {
        pushIfValid(
          annotations,
          makeSingleDayAnnotation(text, tok.start, tok.end, anchorMs + DAY_MS),
        );
      }
      i += 1;
      continue;
    }

    // 4. Modifier + closed calendar noun ("last weekend", "this past weekend", "next month", "last Fri", "last Tues", etc.)
    let modKind: 'past' | 'future' | 'this' | null = null;
    let nounIdx = -1;
    let isExplicitNext = false;
    if (
      w === 'this' &&
      isSpaceLinked(tokens, i + 1) &&
      (tokens[i + 1].lower === 'past' || tokens[i + 1].lower === 'coming') &&
      isSpaceLinked(tokens, i + 2)
    ) {
      modKind = tokens[i + 1].lower === 'past' ? 'past' : 'future';
      nounIdx = i + 2;
    } else if (PAST_MODIFIERS.has(w) && isSpaceLinked(tokens, i + 1)) {
      modKind = 'past';
      nounIdx = i + 1;
    } else if (FUTURE_MODIFIERS.has(w) && isSpaceLinked(tokens, i + 1)) {
      modKind = 'future';
      nounIdx = i + 1;
      isExplicitNext = w === 'next';
    } else if (w === 'this' && isSpaceLinked(tokens, i + 1)) {
      modKind = 'this';
      nounIdx = i + 1;
    }

    if (modKind !== null && nounIdx !== -1) {
      const nounTok = tokens[nounIdx];
      const noun = nounTok.lower;
      const targetDow = resolveWeekdayToken(nounTok);
      const isClosedNoun =
        noun === 'weekend' ||
        noun === 'week' ||
        noun === 'month' ||
        noun === 'year' ||
        targetDow !== undefined;

      if (isClosedNoun) {
        // Discourse-relative "the next/previous/following <unit>" (e.g. "in 2019 ... and the next year")
        // and determiner/possessive phrases ("my last year", "a next week", "in her last year") are not
        // anchored to `anchorDate`, whereas object-pronoun "her" ("called her last Tues", "met her last year") is.
        const prevWord = i > 0 && isSpaceLinked(tokens, i) ? tokens[i - 1].lower : undefined;
        const isPossessiveHer =
          prevWord === 'her' &&
          targetDow === undefined &&
          (!isSpaceLinked(tokens, i - 1) ||
            (i >= 2 && POSSESSIVE_HER_CUES.has(tokens[i - 2].lower)));
        if (
          (prevWord === 'the' &&
            (w === 'next' || w === 'previous' || w === 'following')) ||
          w === 'following' ||
          isPossessiveHer ||
          (prevWord !== undefined && POSSESSIVE_OR_DETERMINER_BEFORE_MOD.has(prevWord))
        ) {
          i = nounIdx + 1;
          continue;
        }
        if (isFollowedByOfPhrase(tokens, nounIdx)) {
          // Partitive or already-anchored "of <X>" ("last week of June", "last year of college") -> skip.
          i = nounIdx + 3;
          continue;
        }

        if (noun === 'weekend') {
          let satOffset: number;
          if (modKind === 'past') {
            // On Saturday (-7) or Sunday (-8), "last weekend" means the previous full Sat-Sun weekend.
            satOffset = anchorDow === 6 ? -7 : anchorDow === 0 ? -8 : -(anchorDow + 1);
          } else if (modKind === 'this') {
            satOffset = anchorDow === 6 ? 0 : anchorDow === 0 ? -1 : 6 - anchorDow;
          } else if (isExplicitNext) {
            // On Mon-Fri, "this weekend" is the upcoming Sat-Sun (6 - anchorDow), while "next weekend"
            // advances to the following weekend (+7 days) so the two resolve to distinct weekends.
            satOffset = anchorDow === 6 ? 7 : anchorDow === 0 ? 6 : 13 - anchorDow;
          } else {
            satOffset = anchorDow === 6 ? 7 : anchorDow === 0 ? 6 : 6 - anchorDow;
          }
          const satMs = anchorMs + satOffset * DAY_MS;
          const sunMs = satMs + DAY_MS;
          pushIfValid(annotations, makeRangeAnnotation(text, tok.start, nounTok.end, satMs, sunMs));
          i = nounIdx + 1;
          continue;
        }

        if (noun === 'week') {
          const daysSinceStart = (anchorDow - weekStartsOn + 7) % 7;
          const currentWeekStartMs = anchorMs - daysSinceStart * DAY_MS;
          const weekShift = modKind === 'past' ? -7 : modKind === 'future' ? 7 : 0;
          const startMs = currentWeekStartMs + weekShift * DAY_MS;
          const endMs = startMs + 6 * DAY_MS;
          pushIfValid(
            annotations,
            makeRangeAnnotation(text, tok.start, nounTok.end, startMs, endMs),
          );
          i = nounIdx + 1;
          continue;
        }

        if (noun === 'month') {
          const monthDelta = modKind === 'past' ? -1 : modKind === 'future' ? 1 : 0;
          const shifted = addMonthsClamped({ year: anchorYmd.year, month: anchorYmd.month, day: 1 }, monthDelta);
          pushIfValid(
            annotations,
            makeMonthAnnotation(text, tok.start, nounTok.end, shifted.year, shifted.month),
          );
          i = nounIdx + 1;
          continue;
        }

        if (noun === 'year') {
          const targetYear =
            modKind === 'past'
              ? anchorYmd.year - 1
              : modKind === 'future'
                ? anchorYmd.year + 1
                : anchorYmd.year;
          pushIfValid(annotations, makeYearAnnotation(text, tok.start, nounTok.end, targetYear));
          i = nounIdx + 1;
          continue;
        }

        if (targetDow !== undefined) {
          let delta: number;
          if (modKind === 'past') {
            delta = -(((anchorDow - targetDow + 7) % 7) || 7);
          } else if (modKind === 'future') {
            delta = ((targetDow - anchorDow + 7) % 7) || 7;
          } else {
            delta = (targetDow - anchorDow + 7) % 7;
          }
          pushIfValid(
            annotations,
            makeSingleDayAnnotation(text, tok.start, nounTok.end, anchorMs + delta * DAY_MS),
          );
          i = nounIdx + 1;
          continue;
        }
      }
    }

    // 5. "<N> <days|weeks|months|years> ago | from now" (discourse-relative "later" intentionally omitted)
    const countParsed = parseCompoundCountAt(tokens, text, i);
    if (countParsed !== undefined && isSpaceLinked(tokens, countParsed.nextIdx)) {
      const unitIdx = countParsed.nextIdx;
      const unit = UNIT_LOOKUP.get(tokens[unitIdx].lower);
      if (unit !== undefined && isSpaceLinked(tokens, unitIdx + 1)) {
        const dirWord = tokens[unitIdx + 1].lower;
        if (dirWord === 'ago') {
          const resolvedMs = shiftByCalendarUnit(anchorYmd, anchorMs, countParsed.count, unit, -1);
          pushIfValid(
            annotations,
            makeSingleDayAnnotation(text, tok.start, tokens[unitIdx + 1].end, resolvedMs),
          );
          i = unitIdx + 2;
          continue;
        }
        if (
          dirWord === 'from' &&
          isSpaceLinked(tokens, unitIdx + 2) &&
          tokens[unitIdx + 2].lower === 'now'
        ) {
          const resolvedMs = shiftByCalendarUnit(anchorYmd, anchorMs, countParsed.count, unit, 1);
          pushIfValid(
            annotations,
            makeSingleDayAnnotation(text, tok.start, tokens[unitIdx + 2].end, resolvedMs),
          );
          i = unitIdx + 3;
          continue;
        }
      }
    }

    i += 1;
  }

  if (annotations.length === 0) {
    return { annotations: [], contextSummary: '' };
  }

  const seenPairs = new Set<string>();
  const summaryParts: string[] = [];
  for (const ann of annotations) {
    const dedupKey = `${ann.phrase.toLowerCase()}=>${ann.resolvedText}`;
    if (seenPairs.has(dedupKey)) continue;
    seenPairs.add(dedupKey);
    summaryParts.push(`"${ann.phrase}" -> ${ann.resolvedText}`);
  }

  return {
    annotations,
    contextSummary: `Temporal context: ${summaryParts.join('; ')}`,
  };
}
