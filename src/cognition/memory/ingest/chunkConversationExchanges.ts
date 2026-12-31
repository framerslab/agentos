/**
 * @file chunkConversationExchanges.ts
 * @description Multi-speaker and dyadic conversational exchange chunker for
 * cognitive memory ingestion (`encodeBatch` / `storeBatch`).
 *
 * Groups consecutive dialogue turns into 2-to-3-turn speaker exchanges with
 * configurable sliding overlap so cross-turn coreferences ("Yes, the first one
 * you mentioned") stay attached to their antecedent without doubling chunk count,
 * and avoids double-prepending `user: ` when turns already carry an inline
 * speaker prefix (such as `Caroline: ...` or `Melanie: ...`).
 *
 * Uses bounded linear-time `O(n)` string scanning with zero regular expressions.
 *
 * @module agentos/memory/ingest/chunkConversationExchanges
 */

import type { RelativeDateAnnotation } from '../core/types.js';
import {
  formatAnchorCalendarDate,
  resolveRelativeDates,
} from './resolveRelativeDates.js';

const CANONICAL_ROLES = new Set(['user', 'assistant', 'system']);

const HONORIFIC_PREFIXES = new Set(['dr.', 'mr.', 'ms.', 'mrs.', 'prof.']);

/** Non-speaker prose, header, and field labels that commonly precede a colon. */
const NON_SPEAKER_COLON_LABELS = new Set([
  'action',
  'agenda',
  'answer',
  'assistant',
  'background',
  'bcc',
  'body',
  'budget',
  'bug',
  'category',
  'caution',
  'cc',
  'chapter',
  'city',
  'code',
  'command',
  'comment',
  'company',
  'conclusion',
  'config',
  'context',
  'cost',
  'country',
  'data',
  'date',
  'deadline',
  'decision',
  'default',
  'description',
  'detail',
  'details',
  'dinner',
  'draft',
  'email',
  'end',
  'env',
  'error',
  'event',
  'example',
  'fact',
  'feature',
  'field',
  'file',
  'fix',
  'flight',
  'folder',
  'format',
  'friday',
  'from',
  'fwd',
  'goal',
  'heading',
  'hint',
  'home',
  'host',
  'hotel',
  'http',
  'https',
  'id',
  'important',
  'info',
  'input',
  'issue',
  'item',
  'job',
  'key',
  'label',
  'level',
  'line',
  'link',
  'list',
  'location',
  'log',
  'lunch',
  'mailto',
  'meeting',
  'memo',
  'message',
  'method',
  'metric',
  'mode',
  'model',
  'monday',
  'name',
  'next',
  'note',
  'notes',
  'number',
  'objective',
  'office',
  'option',
  'order',
  'output',
  'owner',
  'page',
  'part',
  'path',
  'payload',
  'phase',
  'phone',
  'place',
  'plan',
  'plans',
  'point',
  'port',
  'post',
  'price',
  'priority',
  'problem',
  'project',
  'prompt',
  'ps',
  'query',
  'question',
  'quote',
  're',
  'reason',
  'ref',
  'reference',
  'reminder',
  'reply',
  'report',
  'request',
  'response',
  'result',
  'review',
  'role',
  'room',
  'route',
  'rule',
  'saturday',
  'schedule',
  'score',
  'section',
  'server',
  'session',
  'setting',
  'solution',
  'source',
  'stage',
  'start',
  'state',
  'status',
  'step',
  'subject',
  'summary',
  'sunday',
  'system',
  'table',
  'tag',
  'target',
  'task',
  'team',
  'test',
  'text',
  'theme',
  'thursday',
  'time',
  'tip',
  'title',
  'tl;dr',
  'tldr',
  'to',
  'today',
  'todo',
  'tomorrow',
  'tool',
  'topic',
  'total',
  'travel',
  'trip',
  'tuesday',
  'type',
  'unit',
  'update',
  'url',
  'user',
  'value',
  'venue',
  'version',
  'warning',
  'wednesday',
  'week',
  'why',
  'work',
  'yesterday',
]);

/** Input turn passed to {@link chunkConversationExchanges}. */
export interface ConversationExchangeTurn {
  /** Role or speaker label (e.g. `'user'`, `'assistant'`, `'Caroline'`, `'Melanie'`). */
  role?: string;
  /** Explicit speaker display name (takes precedence over `role` when present). */
  speaker?: string;
  /** Turn text. May already begin with `"Speaker: "` or `"user: "`. */
  content: string;
  /** Optional turn timestamp in Unix milliseconds. */
  timestamp?: number;
  /** Optional caller turn identifier. */
  id?: string;
}

/** Options for {@link chunkConversationExchanges}. */
export interface ChunkConversationExchangesOptions {
  /**
   * Number of consecutive non-empty turns per exchange chunk (minimum `1`).
   * @default 3
   */
  windowSize?: number;
  /**
   * Number of trailing turns carried into the next exchange chunk as overlap,
   * clamped to `[0, windowSize - 1]`. Negative finite values clamp to `0`.
   * With defaults (`windowSize: 3, overlapTurns: 1`), stride is `2` turns.
   * @default 1
   */
  overlapTurns?: number;
  /**
   * Optional session or contextual header prepended above each formatted exchange.
   */
  header?: string;
  /**
   * Optional allowlist of participant names (matched case-insensitively) recognized
   * as inline `"Speaker: ..."` prefixes on turns without an explicit `turn.speaker`.
   */
  knownSpeakers?: readonly string[];
  /**
   * Infer inline human speaker prefixes (such as `"Caroline: ..."` or repeated
   * two-word speaker names like `"Dr. Patel: ..."`) when `turn.speaker` is omitted.
   * Set to `false` to disable heuristic speaker-prefix inference beyond `knownSpeakers`.
   * @default true
   */
  inferInlineSpeakers?: boolean;
  /**
   * Optional session or episode identifier stamped onto each emitted chunk (`chunk.episodeGroupId`)
   * so `CognitiveMemoryManager.encodeBatch` can link `prevTraceId` / `nextTraceId` within the session.
   */
  episodeGroupId?: string;
  /**
   * Optional session anchor date (`Date`, Unix ms timestamp, ISO string, or English date string)
   * used to compute deterministic `temporalAnnotations` and `temporalHeader` via `resolveRelativeDates`.
   */
  anchorDate?: Date | number | string;
  /**
   * When `true` and `anchorDate` resolves at least one relative date in the chunk's dialogue,
   * appends the resolved dates note onto the bracketed session header line
   * (e.g. `[9 August 2023 | Referenced dates: last weekend = 5–6 August 2023]`) without mutating
   * speaker dialogue lines.
   * @default false
   */
  appendTemporalHeader?: boolean;
  /** Optional explicit IANA time zone forwarded to `resolveRelativeDates` for instant `anchorDate` inputs. */
  timeZone?: string;
  /** Optional first day of week (`0` = Sunday, `1` = Monday) forwarded to `resolveRelativeDates`. @default 1 */
  weekStartsOn?: 0 | 1;
}

/** One formatted conversational exchange chunk ready for `encodeBatch` / `storeBatch`. */
export interface ConversationExchangeChunk {
  /** Formatted exchange lines (with optional `header` above them). */
  text: string;
  /** Zero-based index of this chunk within the emitted exchange list. */
  chunkIndex: number;
  /** Optional session / episode group identifier when `options.episodeGroupId` was provided. */
  episodeGroupId?: string;
  /** Inclusive `[firstTurnIndex, lastTurnIndex]` into the input `turns` array. */
  turnRange: [number, number];
  /** Distinct speaker labels participating in this exchange, in order of appearance. */
  speakers: string[];
  /** Latest finite turn timestamp in this exchange (`endTimestamp ?? startTimestamp`). */
  timestamp?: number;
  /** Earliest finite turn timestamp in this exchange. */
  startTimestamp?: number;
  /** Latest finite turn timestamp in this exchange. */
  endTimestamp?: number;
  /** Non-empty `turn.id` values included in this exchange. */
  turnIds: string[];
  /** Structured relative-date annotations resolved against `options.anchorDate` when provided. */
  temporalAnnotations?: RelativeDateAnnotation[];
  /** Concise header note (`"Referenced dates: ..."`) when at least one relative date was resolved. */
  temporalHeader?: string;
}

interface NormalizedTurn {
  origIndex: number;
  speaker: string;
  line: string;
  timestamp?: number;
  id?: string;
}

interface SpeakerResolutionContext {
  readonly knownSpeakers: ReadonlyMap<string, string>;
  readonly inferInlineSpeakers: boolean;
  readonly repeatedTwoWordLabels: ReadonlyMap<string, number>;
}

function isAsciiWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isAsciiUpper(code: number): boolean {
  return code >= 65 && code <= 90;
}

function isAsciiLower(code: number): boolean {
  return code >= 97 && code <= 122;
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

/**
 * Bounded `O(1)` scan for a leading `"Label: rest"` prefix without regular expressions.
 * Inspects at most `maxLabelChars + 2` characters before the first colon.
 */
function splitLeadingLabel(
  trimmed: string,
  maxLabelChars = 36,
): { label: string; rest: string } | null {
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0 || colonIdx > maxLabelChars || colonIdx + 1 >= trimmed.length) {
    return null;
  }
  if (!isAsciiWhitespaceCode(trimmed.charCodeAt(colonIdx + 1))) {
    return null;
  }
  const label = trimmed.slice(0, colonIdx).trim();
  const rest = trimmed.slice(colonIdx + 1).trim();
  if (label.length === 0 || rest.length === 0) {
    return null;
  }
  return { label, rest };
}

/** Split a short label on ASCII whitespace into non-empty tokens without regexes. */
function splitAsciiWords(text: string): string[] {
  const words: string[] = [];
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    if (isAsciiWhitespaceCode(text.charCodeAt(i))) {
      if (start !== -1) {
        words.push(text.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) {
    words.push(text.slice(start));
  }
  return words;
}

/**
 * True when `token` is a single TitleCase person-name token (e.g. `"Caroline"`, `"O'Brien"`, `"Mary-Jane"`)
 * and not in {@link NON_SPEAKER_COLON_LABELS}. Rejects all-caps acronyms (`"HTTP"`, `"TODO"`).
 */
function isSingleWordPersonName(token: string): boolean {
  if (token.length < 2 || token.length > 25) return false;
  if (!isAsciiUpper(token.charCodeAt(0))) return false;
  if (NON_SPEAKER_COLON_LABELS.has(token.toLowerCase())) return false;

  let hasLower = false;
  let prevWasPunct = false;
  for (let i = 1; i < token.length; i++) {
    const code = token.charCodeAt(i);
    if (isAsciiLower(code)) {
      hasLower = true;
      prevWasPunct = false;
      continue;
    }
    if (prevWasPunct && isAsciiUpper(code)) {
      prevWasPunct = false;
      continue;
    }
    if ((code === 39 || code === 45) && !prevWasPunct && i + 1 < token.length) {
      // Apostrophe (') or hyphen (-) inside compound names
      prevWasPunct = true;
      continue;
    }
    return false;
  }
  return hasLower && !prevWasPunct;
}

function isPositiveDigits(token: string): boolean {
  if (token.length === 0 || token.length > 3) return false;
  for (let i = 0; i < token.length; i++) {
    if (!isAsciiDigit(token.charCodeAt(i))) return false;
  }
  return true;
}

/**
 * True when `label` is a plausible two-word speaker label (e.g. `"Dr. Patel"`, `"Sarah Chen"`, `"Speaker 1"`),
 * requiring neither word to be a prose heading label in {@link NON_SPEAKER_COLON_LABELS}.
 */
function isTwoWordSpeakerCandidate(label: string): boolean {
  const lowerFull = label.toLowerCase();
  if (NON_SPEAKER_COLON_LABELS.has(lowerFull)) return false;
  const words = splitAsciiWords(label);
  if (words.length !== 2) return false;
  const [first, second] = words;
  const firstLower = first.toLowerCase();
  const secondLower = second.toLowerCase();
  if (firstLower === 'speaker' && isPositiveDigits(second)) {
    return true;
  }
  if (NON_SPEAKER_COLON_LABELS.has(firstLower) || NON_SPEAKER_COLON_LABELS.has(secondLower)) {
    return false;
  }
  const validFirst = HONORIFIC_PREFIXES.has(firstLower) || isSingleWordPersonName(first);
  return validFirst && isSingleWordPersonName(second);
}

function canInferInlineSpeaker(
  candidate: string,
  ctx: SpeakerResolutionContext,
): string | null {
  const lower = candidate.toLowerCase();
  const known = ctx.knownSpeakers.get(lower);
  if (known !== undefined) {
    return known;
  }
  if (!ctx.inferInlineSpeakers) {
    return null;
  }
  if (isSingleWordPersonName(candidate)) {
    return candidate;
  }
  if (isTwoWordSpeakerCandidate(candidate) && (ctx.repeatedTwoWordLabels.get(lower) ?? 0) >= 2) {
    return candidate;
  }
  return null;
}

function formatTurnLine(
  turn: ConversationExchangeTurn,
  ctx: SpeakerResolutionContext,
): { speaker: string; line: string } | null {
  if (typeof turn.content !== 'string') return null;
  const trimmed = turn.content.trim();
  if (trimmed.length === 0) return null;

  const explicitSpeaker = typeof turn.speaker === 'string' ? turn.speaker.trim() : '';
  const roleLabel = typeof turn.role === 'string' ? turn.role.trim() : '';

  if (explicitSpeaker.length > 0) {
    const split = splitLeadingLabel(trimmed, Math.max(36, explicitSpeaker.length + 4));
    if (split && split.label.toLowerCase() === explicitSpeaker.toLowerCase()) {
      return { speaker: explicitSpeaker, line: `${explicitSpeaker}: ${split.rest}` };
    }
    return { speaker: explicitSpeaker, line: `${explicitSpeaker}: ${trimmed}` };
  }

  const maxRoleScan = roleLabel.length > 0 ? Math.max(36, roleLabel.length + 4) : 36;
  const split = splitLeadingLabel(trimmed, maxRoleScan);

  if (roleLabel.length > 0) {
    const lowerRole = roleLabel.toLowerCase();
    if (split) {
      const lowerPrefix = split.label.toLowerCase();
      // Deduplicate only when the inline prefix matches `turn.role` itself.
      if (lowerPrefix === lowerRole) {
        return { speaker: roleLabel, line: `${roleLabel}: ${split.rest}` };
      }
      // Never let a conflicting inline canonical role (e.g. "user: ..." inside an assistant turn)
      // override an explicit `turn.role`.
      if (CANONICAL_ROLES.has(lowerPrefix)) {
        return { speaker: roleLabel, line: `${roleLabel}: ${trimmed}` };
      }
      // Multi-human-speaker transcripts frequently pass dialogue lines under `role: 'user'`.
      if (lowerRole === 'user') {
        const inferred = canInferInlineSpeaker(split.label, ctx);
        if (inferred !== null) {
          return { speaker: inferred, line: `${inferred}: ${split.rest}` };
        }
      }
    }
    return { speaker: roleLabel, line: `${roleLabel}: ${trimmed}` };
  }

  // Both `turn.speaker` and `turn.role` are omitted.
  if (split) {
    const lowerPrefix = split.label.toLowerCase();
    const known = ctx.knownSpeakers.get(lowerPrefix);
    if (known !== undefined) {
      return { speaker: known, line: `${known}: ${split.rest}` };
    }
    if (CANONICAL_ROLES.has(lowerPrefix)) {
      return { speaker: lowerPrefix, line: `${lowerPrefix}: ${split.rest}` };
    }
    const inferred = canInferInlineSpeaker(split.label, ctx);
    if (inferred !== null) {
      return { speaker: inferred, line: `${inferred}: ${split.rest}` };
    }
  }

  return { speaker: 'speaker', line: trimmed };
}

/**
 * Group conversational turns into multi-turn speaker-exchange chunks with sliding overlap.
 */
export function chunkConversationExchanges(
  turns: readonly ConversationExchangeTurn[],
  options: ChunkConversationExchangesOptions = {},
): ConversationExchangeChunk[] {
  if (!Array.isArray(turns) || turns.length === 0) return [];

  const rawWindow = options.windowSize;
  const windowSize =
    typeof rawWindow === 'number' && Number.isFinite(rawWindow) && rawWindow >= 1
      ? Math.floor(rawWindow)
      : 3;

  const rawOverlap = options.overlapTurns;
  const requestedOverlap =
    typeof rawOverlap === 'number' && Number.isFinite(rawOverlap)
      ? Math.max(0, Math.floor(rawOverlap))
      : windowSize > 1
        ? 1
        : 0;
  const overlapTurns = Math.min(requestedOverlap, Math.max(0, windowSize - 1));
  const step = Math.max(1, windowSize - overlapTurns);
  const header =
    typeof options.header === 'string' && options.header.trim().length > 0
      ? options.header.trim()
      : undefined;
  const episodeGroupId =
    typeof options.episodeGroupId === 'string' && options.episodeGroupId.trim().length > 0
      ? options.episodeGroupId.trim()
      : undefined;
  const hasAnchorDate = options.anchorDate !== undefined;
  const appendTemporalHeader = options.appendTemporalHeader === true;
  const dateResolverOpts =
    options.timeZone !== undefined || options.weekStartsOn !== undefined
      ? {
          ...(options.timeZone !== undefined ? { timeZone: options.timeZone } : {}),
          ...(options.weekStartsOn !== undefined ? { weekStartsOn: options.weekStartsOn } : {}),
        }
      : undefined;

  const knownSpeakers = new Map<string, string>();
  if (Array.isArray(options.knownSpeakers)) {
    for (const rawName of options.knownSpeakers) {
      if (typeof rawName !== 'string') continue;
      const cleaned = rawName.trim();
      if (cleaned.length > 0) {
        knownSpeakers.set(cleaned.toLowerCase(), cleaned);
      }
    }
  }
  const inferInlineSpeakers = options.inferInlineSpeakers !== false;

  // Count two-word candidate speaker prefixes across turns so one-off prose headings
  // (e.g. "Dinner Plans: 7pm", "Budget Breakdown: $500") never hijack `role: 'user'`,
  // while multi-turn two-word speaker names ("Dr. Patel: ...", "Speaker 1: ...") infer cleanly.
  const repeatedTwoWordLabels = new Map<string, number>();
  if (inferInlineSpeakers) {
    for (const turn of turns) {
      if (!turn || typeof turn.content !== 'string') continue;
      const explicitSpeaker = typeof turn.speaker === 'string' ? turn.speaker.trim() : '';
      if (explicitSpeaker.length > 0) continue;
      const roleLabel = typeof turn.role === 'string' ? turn.role.trim().toLowerCase() : '';
      if (roleLabel.length > 0 && roleLabel !== 'user') continue;
      const split = splitLeadingLabel(turn.content.trim());
      if (split && isTwoWordSpeakerCandidate(split.label)) {
        const key = split.label.toLowerCase();
        repeatedTwoWordLabels.set(key, (repeatedTwoWordLabels.get(key) ?? 0) + 1);
      }
    }
  }

  const speakerCtx: SpeakerResolutionContext = {
    knownSpeakers,
    inferInlineSpeakers,
    repeatedTwoWordLabels,
  };

  const normalized: NormalizedTurn[] = [];
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    if (!turn) continue;
    const formatted = formatTurnLine(turn, speakerCtx);
    if (!formatted) continue;
    const ts =
      typeof turn.timestamp === 'number' && Number.isFinite(turn.timestamp)
        ? turn.timestamp
        : undefined;
    const id =
      typeof turn.id === 'string' && turn.id.trim().length > 0 ? turn.id.trim() : undefined;
    normalized.push({
      origIndex: i,
      speaker: formatted.speaker,
      line: formatted.line,
      timestamp: ts,
      id,
    });
  }

  if (normalized.length === 0) return [];

  const chunks: ConversationExchangeChunk[] = [];
  for (let start = 0; start < normalized.length; start += step) {
    const slice = normalized.slice(start, start + windowSize);
    const speakers: string[] = [];
    const seenSpeakers = new Set<string>();
    const turnIds: string[] = [];
    let startTimestamp: number | undefined;
    let endTimestamp: number | undefined;

    for (const entry of slice) {
      if (!seenSpeakers.has(entry.speaker)) {
        seenSpeakers.add(entry.speaker);
        speakers.push(entry.speaker);
      }
      if (entry.id !== undefined) {
        turnIds.push(entry.id);
      }
      if (entry.timestamp !== undefined) {
        startTimestamp =
          startTimestamp === undefined
            ? entry.timestamp
            : Math.min(startTimestamp, entry.timestamp);
        endTimestamp =
          endTimestamp === undefined
            ? entry.timestamp
            : Math.max(endTimestamp, entry.timestamp);
      }
    }

    const body = slice.map((entry) => entry.line).join('\n');
    let rawAnnotations: RelativeDateAnnotation[] | undefined;
    let temporalHeader: string | undefined;
    if (hasAnchorDate) {
      const resolved = resolveRelativeDates(body, options.anchorDate!, dateResolverOpts);
      rawAnnotations = resolved.annotations;
      if (resolved.annotations.length > 0) {
        const seen = new Set<string>();
        const parts: string[] = [];
        for (const ann of resolved.annotations) {
          const key = `${ann.phrase.toLowerCase()}=>${ann.resolvedText}`;
          if (seen.has(key)) continue;
          seen.add(key);
          parts.push(`${ann.phrase} = ${ann.resolvedText}`);
        }
        temporalHeader = `Referenced dates: ${parts.join('; ')}`;
      }
    }

    let effectiveHeader = header;
    if (appendTemporalHeader && temporalHeader) {
      if (header) {
        effectiveHeader =
          header.startsWith('[') && header.endsWith(']')
            ? `${header.slice(0, -1)} | ${temporalHeader}]`
            : `[${header} | ${temporalHeader}]`;
      } else {
        const anchorLabel = formatAnchorCalendarDate(options.anchorDate!, dateResolverOpts);
        effectiveHeader = anchorLabel
          ? `[${anchorLabel} | ${temporalHeader}]`
          : `[${temporalHeader}]`;
      }
    }

    const text = effectiveHeader ? `${effectiveHeader}\n${body}` : body;
    const offsetShift = effectiveHeader ? effectiveHeader.length + 1 : 0;
    const temporalAnnotations =
      rawAnnotations !== undefined
        ? rawAnnotations.map((ann) => ({
            ...ann,
            startOffset: ann.startOffset + offsetShift,
            endOffset: ann.endOffset + offsetShift,
          }))
        : undefined;
    const timestamp = endTimestamp ?? startTimestamp;
    const chunkIndex = chunks.length;

    chunks.push({
      text,
      chunkIndex,
      ...(episodeGroupId !== undefined ? { episodeGroupId } : {}),
      turnRange: [slice[0].origIndex, slice[slice.length - 1].origIndex],
      speakers,
      ...(timestamp !== undefined ? { timestamp } : {}),
      ...(startTimestamp !== undefined ? { startTimestamp } : {}),
      ...(endTimestamp !== undefined ? { endTimestamp } : {}),
      turnIds,
      ...(temporalAnnotations !== undefined ? { temporalAnnotations } : {}),
      ...(temporalHeader !== undefined ? { temporalHeader } : {}),
    });

    if (start + windowSize >= normalized.length) {
      break;
    }
  }

  return chunks;
}
