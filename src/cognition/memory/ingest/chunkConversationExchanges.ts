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
 * @module agentos/memory/ingest/chunkConversationExchanges
 */

/** Non-speaker label words that commonly precede a colon inside normal prose. */
const NON_SPEAKER_COLON_LABELS = new Set([
  'answer',
  'caution',
  'context',
  'date',
  'detail',
  'details',
  'error',
  'example',
  'fact',
  'hint',
  'http',
  'https',
  'important',
  'info',
  'issue',
  'location',
  'mailto',
  'note',
  'notes',
  'ps',
  'question',
  'reason',
  'reminder',
  'result',
  'status',
  'step',
  'subject',
  'summary',
  'time',
  'tip',
  'tl;dr',
  'tldr',
  'todo',
  'update',
  'warning',
]);

const INLINE_ROLE_PREFIX_RE = /^(user|assistant|system):\s+([\s\S]+)$/i;
const INLINE_SPEAKER_PREFIX_RE =
  /^([A-Z][A-Za-z0-9_.'-]*(?:\s+[A-Z0-9][A-Za-z0-9_.'-]*){0,2}):\s+([\s\S]+)$/;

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
   * clamped to `[0, windowSize - 1]`. With defaults (`windowSize: 3, overlapTurns: 1`),
   * stride is `2` turns — preserving cross-turn coreference across every boundary at
   * `~N / 2` chunks total.
   * @default 1
   */
  overlapTurns?: number;
  /**
   * Optional session or contextual header prepended above each formatted exchange.
   */
  header?: string;
}

/** One formatted conversational exchange chunk ready for `encodeBatch` / `storeBatch`. */
export interface ConversationExchangeChunk {
  /** Formatted exchange lines (with optional `header` above them). */
  text: string;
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
}

interface NormalizedTurn {
  origIndex: number;
  speaker: string;
  line: string;
  timestamp?: number;
  id?: string;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatTurnLine(turn: ConversationExchangeTurn): { speaker: string; line: string } | null {
  if (typeof turn.content !== 'string') return null;
  const trimmed = turn.content.trim();
  if (trimmed.length === 0) return null;

  const explicitSpeaker = typeof turn.speaker === 'string' ? turn.speaker.trim() : '';
  const roleLabel = typeof turn.role === 'string' ? turn.role.trim() : '';

  if (explicitSpeaker.length > 0) {
    const sameSpeakerRe = new RegExp(`^${escapeRegExp(explicitSpeaker)}:\\s+([\\s\\S]+)$`, 'i');
    const match = sameSpeakerRe.exec(trimmed);
    if (match) {
      return { speaker: explicitSpeaker, line: `${explicitSpeaker}: ${match[1].trim()}` };
    }
    return { speaker: explicitSpeaker, line: `${explicitSpeaker}: ${trimmed}` };
  }

  const roleMatch = INLINE_ROLE_PREFIX_RE.exec(trimmed);
  if (roleMatch) {
    const canonicalRole = roleMatch[1].toLowerCase();
    return { speaker: canonicalRole, line: `${canonicalRole}: ${roleMatch[2].trim()}` };
  }

  // Detect multi-human-speaker prefixes (e.g. "Caroline: ...", "Melanie: ...") when role is 'user' or unset
  // so callers that pass dialogue lines under `role: 'user'` never produce "user: Caroline: ...".
  if (roleLabel.length === 0 || roleLabel.toLowerCase() === 'user') {
    const speakerMatch = INLINE_SPEAKER_PREFIX_RE.exec(trimmed);
    if (speakerMatch) {
      const candidate = speakerMatch[1].trim();
      if (!NON_SPEAKER_COLON_LABELS.has(candidate.toLowerCase())) {
        return { speaker: candidate, line: `${candidate}: ${speakerMatch[2].trim()}` };
      }
    }
  }

  if (roleLabel.length > 0) {
    const sameRoleRe = new RegExp(`^${escapeRegExp(roleLabel)}:\\s+([\\s\\S]+)$`, 'i');
    const match = sameRoleRe.exec(trimmed);
    if (match) {
      return { speaker: roleLabel, line: `${roleLabel}: ${match[1].trim()}` };
    }
    return { speaker: roleLabel, line: `${roleLabel}: ${trimmed}` };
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
    typeof rawOverlap === 'number' && Number.isFinite(rawOverlap) && rawOverlap >= 0
      ? Math.floor(rawOverlap)
      : windowSize > 1
        ? 1
        : 0;
  const overlapTurns = Math.min(Math.max(0, requestedOverlap), Math.max(0, windowSize - 1));
  const step = Math.max(1, windowSize - overlapTurns);
  const header = typeof options.header === 'string' && options.header.trim().length > 0
    ? options.header.trim()
    : undefined;

  const normalized: NormalizedTurn[] = [];
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    if (!turn) continue;
    const formatted = formatTurnLine(turn);
    if (!formatted) continue;
    const ts =
      typeof turn.timestamp === 'number' && Number.isFinite(turn.timestamp)
        ? turn.timestamp
        : undefined;
    const id = typeof turn.id === 'string' && turn.id.trim().length > 0 ? turn.id.trim() : undefined;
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
          startTimestamp === undefined ? entry.timestamp : Math.min(startTimestamp, entry.timestamp);
        endTimestamp =
          endTimestamp === undefined ? entry.timestamp : Math.max(endTimestamp, entry.timestamp);
      }
    }

    const body = slice.map((entry) => entry.line).join('\n');
    const text = header ? `${header}\n${body}` : body;
    const timestamp = endTimestamp ?? startTimestamp;

    chunks.push({
      text,
      turnRange: [slice[0].origIndex, slice[slice.length - 1].origIndex],
      speakers,
      ...(timestamp !== undefined ? { timestamp } : {}),
      ...(startTimestamp !== undefined ? { startTimestamp } : {}),
      ...(endTimestamp !== undefined ? { endTimestamp } : {}),
      turnIds,
    });

    if (start + windowSize >= normalized.length) {
      break;
    }
  }

  return chunks;
}
