/**
 * @module io/avatar/expressionTrack
 *
 * Phrase-by-phrase facial expression track builder for live speech avatars.
 * Splits a spoken reply (and any `*stage direction*` cues) into timed phrases,
 * aligns phrase boundaries to viseme timelines when available, infers each
 * phrase's mood and intensity, and merges adjacent or sub-threshold cues while
 * preserving elapsed boundaries across playback-rate changes.
 *
 * Framework-agnostic and DOM-free: callers may inject custom segment
 * extraction, mood inference, and speech-sound counting callbacks, or rely on
 * the built-in defaults.
 */

/** Minimal viseme cue shape required for phrase-boundary alignment. */
export interface ExpressionVisemeCue {
  /** Normalized time in `[0, 1]` across the spoken span. */
  readonly t: number;
  /** Viseme code (`'S'` marks silence or word breaks). */
  readonly code: string;
}

/** A single parsed segment of a reply (spoken prose or `*action*` stage direction). */
export interface ExpressionReplySegment {
  /** Segment text (without surrounding asterisks for actions). */
  readonly text: string;
  /** True when the segment is a stage direction rather than spoken dialogue. */
  readonly isAction: boolean;
}

/** A timed facial expression cue along an {@link ExpressionTrack}. */
export interface ExpressionCue {
  /** Media timestamp in seconds when the cue takes effect. */
  readonly atSec: number;
  /** Mood identifier (e.g. `'thoughtful'`, `'amused'`, `'neutral'`). */
  readonly mood: string;
  /** Normalized expression intensity in `[0, 1]`. */
  readonly strength: number;
}

/** Phrase-aligned facial expression timeline for a spoken clip. */
export interface ExpressionTrack {
  /** Merged, hold-enforced expression cues in chronological order. */
  readonly cues: readonly ExpressionCue[];
  /** Start timestamp in seconds of each parsed phrase. */
  readonly phraseStartsSec: readonly number[];
  /** End timestamp in seconds of each parsed phrase. */
  readonly phraseEndsSec: readonly number[];
  /** Effective clip duration in seconds. */
  readonly durationSec: number;
  /** Playback rate used when computing cue hold windows. */
  readonly playbackRate: number;
  /** Active hold window carried across a playback-rate change, if any. */
  readonly hold?: { atSec: number; untilSec: number };
}

/** Voice playback metadata paired with an {@link ExpressionTrack}. */
export interface ExpressionVoice {
  /** Wall-clock timestamp (ms) when speech playback started. */
  readonly startedAtMs: number;
  /** Output volume in `[0, 1]`. */
  readonly volume: number;
  /** Speech playback rate multiplier. */
  readonly rate: number;
}

/** Input options for {@link buildExpressionTrack}. */
export interface ExpressionTrackClip {
  /** Full reply text, optionally containing `*stage directions*`. */
  readonly text?: string | null;
  /** Normalized viseme timeline for snapping phrase starts to pauses. */
  readonly visemes?: readonly ExpressionVisemeCue[] | null;
  /** Known audio duration in seconds (estimated from text length when omitted). */
  readonly durationSec?: number;
  /** Media playback rate multiplier (defaults to `1`). */
  readonly playbackRate?: number;
  /** Spoken voice speed multiplier used for duration estimation (defaults to `1`). */
  readonly voiceRate?: number;
  /** Current media playback position in seconds when rebuilding mid-clip. */
  readonly currentTimeSec?: number;
  /** Previous track for the same clip, used to preserve elapsed cue boundaries. */
  readonly previous?: ExpressionTrack;
  /** Fallback mood for the reply when a phrase carries no explicit cue. */
  readonly mood?: string | null;
  /** Whether romantic/intimate mood cues are permitted on this surface. */
  readonly allowRomanticCues: boolean;
  /** Optional allowlist restricting emitted moods (e.g. public-safe surfaces). */
  readonly allowedMoods?: readonly string[];
  /** Optional custom splitter returning spoken and `*action*` segments. */
  readonly extractSegments?: (text: string) => { segments: readonly ExpressionReplySegment[] };
  /** Optional mood resolver for a phrase or fallback mood. */
  readonly inferMood?: (
    text: string,
    fallbackMood: string | null | undefined,
    options: { readonly allowRomanticCues: boolean },
  ) => string;
  /** Optional speech-sound counter for a phrase when aligning against `visemes`. */
  readonly countSpeechSounds?: (phrase: { readonly words: string; readonly direction: string }) => number;
}

interface Phrase {
  words: string;
  direction: string;
}

const MIN_HOLD_SEC = 0.9;
const MAX_ADVANCE_SEC = 0.5;

/** Default `*action*` vs spoken-text segment splitter (ignores `**bold**` markdown). */
export function defaultExtractReplySegments(text: string): { segments: ExpressionReplySegment[] } {
  const segments: ExpressionReplySegment[] = [];
  const re = /(?<!\*)\*(?!\*)([^*\n]+)(?<!\*)\*(?!\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      const spoken = text.slice(lastIndex, match.index).trim();
      if (spoken) segments.push({ text: spoken, isAction: false });
    }
    const action = (match[1] ?? '').trim();
    if (action) segments.push({ text: action, isAction: true });
    lastIndex = re.lastIndex;
  }
  if (lastIndex < text.length) {
    const tail = text.slice(lastIndex).trim();
    if (tail) segments.push({ text: tail, isAction: false });
  }
  return { segments };
}

const DEFAULT_ROMANTIC_MOODS: ReadonlySet<string> = new Set([
  'devilish',
  'flirty',
  'breathless',
  'seductive',
  'sultry',
  'wicked',
  'tantalizing',
  'moaning',
  'yearning',
]);

function defaultInferMood(
  _text: string,
  fallbackMood: string | null | undefined,
  options: { readonly allowRomanticCues: boolean },
): string {
  const trimmed = fallbackMood?.trim().toLowerCase();
  if (!trimmed) return 'neutral';
  if (!options.allowRomanticCues && DEFAULT_ROMANTIC_MOODS.has(trimmed)) return 'neutral';
  return trimmed;
}

function defaultCountSpeechSounds(phrase: { readonly words: string; readonly direction: string }): number {
  const text = phrase.words || phrase.direction;
  const groups = text.match(/[\p{L}\p{N}]+/gu);
  if (!groups) return 1;
  return Math.max(
    1,
    groups.reduce((sum, word) => sum + Math.max(1, Math.ceil(word.length / 2.5)), 0),
  );
}

// Directions set the tone of the line they introduce without taking a share
// of its spoken characters. A trailing direction belongs to the last line.
function splitPhrases(
  text: string,
  extractSegments: (value: string) => { segments: readonly ExpressionReplySegment[] },
): Phrase[] {
  const { segments } = extractSegments(text);
  const phrases: Phrase[] = [];
  let direction = '';
  for (const segment of segments) {
    if (segment.isAction) {
      direction += ` *${segment.text}*`;
      continue;
    }
    for (const part of segment.text.split(/(?<=[,;:!?…。！？、，；.—–])(?![,;:!?…。！？、，；.—–])/u)) {
      const words = part.trim();
      if (!words || !/[\p{L}\p{N}]/u.test(words)) continue;
      phrases.push({ words, direction });
      direction = '';
    }
  }
  if (direction && phrases.length) phrases[phrases.length - 1]!.direction += direction;
  if (!phrases.length) {
    for (const segment of segments) {
      if (segment.isAction) phrases.push({ words: '', direction: `*${segment.text}*` });
    }
  }
  return phrases;
}

// Normalized visemes span the spoken window with brief lead-in and tail margins.
// Count speech sounds rather than spaces (an S can also be a word break).
function timePhrases(phrases: Phrase[], duration: number, clip: ExpressionTrackClip) {
  const starts = [0];
  const ends: number[] = [];
  const { visemes } = clip;
  const countSpeechSounds = clip.countSpeechSounds ?? defaultCountSpeechSounds;
  const voiced: number[] = [];
  for (let i = 0; visemes && i < visemes.length; i++) {
    if (visemes[i]!.code === 'S') continue;
    voiced.push(i);
  }
  if (visemes && voiced.length >= phrases.length && duration > 0.2) {
    const lead = Math.min(0.05, duration * 0.1);
    const span = duration - lead - Math.min(0.15, duration * 0.25);
    const sounds = phrases.map((phrase) => {
      const raw = countSpeechSounds(phrase);
      return Number.isFinite(raw) ? Math.max(1, raw) : 1;
    });
    const total = sounds.reduce((sum, n) => sum + n, 0);
    let offset = 0;
    let prevSound = 0;
    for (let i = 1; i < phrases.length; i++) {
      offset += sounds[i - 1]!;
      const remainingPhrases = phrases.length - i;
      const maxSound = Math.min(voiced.length - 1, Math.max(prevSound + 1, voiced.length - remainingPhrases));
      const rawSound = Math.round((offset / total) * voiced.length);
      let chosenSound = Math.min(maxSound, Math.max(prevSound + 1, Math.min(voiced.length - 1, rawSound)));
      let index = voiced[chosenSound]!;
      // A word space is also a silence. Snap only within one sound and 120 ms,
      // staying strictly after prevSound and within maxSound so later phrases remain in bounds.
      if (visemes[index - 1]?.code !== 'S') {
        for (const delta of [-1, 1] as const) {
          const candidateSound = chosenSound + delta;
          if (candidateSound <= prevSound || candidateSound > maxSound) continue;
          const nearby = voiced[candidateSound];
          if (nearby === undefined || visemes[nearby - 1]?.code !== 'S') continue;
          if (Math.abs(visemes[nearby]!.t - visemes[index]!.t) * span <= 0.12) {
            chosenSound = candidateSound;
            index = nearby;
            break;
          }
        }
      }
      const prevStart = starts[i - 1]!;
      const start = Math.max(prevStart, lead + visemes[index]!.t * span);
      const pause = visemes[index - 1];
      const rawEnd = pause?.code === 'S' ? lead + pause.t * span : start;
      ends.push(Math.max(prevStart, Math.min(start, rawEnd)));
      starts.push(start);
      prevSound = chosenSound;
    }
    ends.push(Math.max(starts[starts.length - 1]!, lead + span));
  } else {
    const lengths = phrases.map(({ words, direction }) => words.length || direction.length);
    const total = lengths.reduce((sum, n) => sum + n, 0);
    let chars = 0;
    for (const length of lengths) {
      chars += length;
      const end = (duration * chars) / total;
      ends.push(end);
      if (chars < total) starts.push(end);
    }
  }
  return { starts, ends };
}

function collapseAdjacentMoods(cues: ExpressionCue[], heard: number): void {
  for (let i = Math.max(1, heard); i < cues.length; ) {
    const prev = cues[i - 1]!;
    const cue = cues[i]!;
    if (cue.mood !== prev.mood) {
      i++;
      continue;
    }
    if (i > heard) cues[i - 1] = { ...prev, strength: Math.max(prev.strength, cue.strength) };
    cues.splice(i, 1);
  }
}

function mergeCues(cues: ExpressionCue[], duration: number, rate: number, heard: number): ExpressionCue[] {
  collapseAdjacentMoods(cues, heard);
  for (let i = heard; i < cues.length && cues.length > 1; ) {
    const prev = cues[i - 1];
    const cue = cues[i]!;
    const next = cues[i + 1];
    const interval = (next?.atSec ?? duration) - cue.atSec;
    if (interval / rate >= MIN_HOLD_SEC) {
      i++;
      continue;
    }
    const canAdvance = interval <= MAX_ADVANCE_SEC && interval / rate <= MAX_ADVANCE_SEC;
    if (prev && next && prev.mood === next.mood) {
      if (i > heard) cues[i - 1] = { ...prev, strength: Math.max(prev.strength, next.strength) };
      cues.splice(i, 2);
    } else if (!prev && next && !canAdvance) {
      cues.splice(i + 1, 1);
      collapseAdjacentMoods(cues, heard);
    } else {
      if (next && canAdvance && (!prev || next.strength > prev.strength)) {
        cues[i + 1] = { ...next, atSec: cue.atSec };
      }
      cues.splice(i, 1);
      collapseAdjacentMoods(cues, heard);
    }
  }
  return cues;
}

/**
 * Build a phrase-aligned facial expression track for a spoken reply.
 * Reuse elapsed boundaries via `clip.previous` only for the same clip and
 * romantic-cue permission.
 */
export function buildExpressionTrack(clip: ExpressionTrackClip): ExpressionTrack {
  const { text, mood, allowRomanticCues, allowedMoods, previous, currentTimeSec = 0 } = clip;
  const extractSegments = clip.extractSegments ?? defaultExtractReplySegments;
  const inferMood = clip.inferMood ?? defaultInferMood;
  const playbackRate =
    clip.playbackRate && Number.isFinite(clip.playbackRate) && clip.playbackRate > 0
      ? clip.playbackRate
      : 1;
  const voiceRate =
    clip.voiceRate && Number.isFinite(clip.voiceRate) && clip.voiceRate > 0
      ? clip.voiceRate
      : 1;
  const empty: ExpressionTrack = {
    cues: [],
    phraseStartsSec: [],
    phraseEndsSec: [],
    durationSec: 0,
    playbackRate,
  };
  const phrases = splitPhrases(text ?? '', extractSegments);
  if (!phrases.length) return empty;
  const durationSec =
    clip.durationSec && Number.isFinite(clip.durationSec) && clip.durationSec > 0
      ? clip.durationSec
      : Math.max(
          MIN_HOLD_SEC,
          phrases.reduce((sum, p) => sum + (p.words || p.direction).length, 0) / (14 * voiceRate),
        );
  const { starts, ends } = timePhrases(phrases, durationSec, clip);
  const options = { allowRomanticCues };
  const permitted = (key: string) => !allowedMoods || allowedMoods.includes(key);
  const reply = inferMood('', mood, options);
  const fallback = permitted(reply)
    ? reply
    : allowedMoods?.find((key) => inferMood('', key, options) === key);
  if (!fallback) return { ...empty, durationSec };

  const cues =
    previous?.cues.filter(
      (cue) =>
        cue.atSec <= currentTimeSec &&
        permitted(cue.mood) &&
        (allowRomanticCues ||
          (!DEFAULT_ROMANTIC_MOODS.has(cue.mood.toLowerCase()) &&
            inferMood('', cue.mood, options) === cue.mood)),
    ) ?? [];
  const rawActive = cues[cues.length - 1];
  if (cues.length > 0 && cues[0]!.atSec > 0) {
    if (cues[0]!.mood === fallback) {
      cues[0] = { ...cues[0]!, atSec: 0 };
    } else {
      cues.unshift({ atSec: 0, mood: fallback, strength: 0.72 });
    }
  }
  const heard = cues.length;
  const active = cues[heard - 1];
  let hold: ExpressionTrack['hold'];
  if (previous && rawActive && active) {
    // Convert just the remaining hold to the new media speed, even across several changes.
    const until =
      previous.hold?.atSec === rawActive.atSec
        ? previous.hold.untilSec
        : rawActive.atSec + MIN_HOLD_SEC * previous.playbackRate;
    const remaining = Math.max(0, (until - currentTimeSec) / previous.playbackRate);
    hold = { atSec: active.atSec, untilSec: currentTimeSec + remaining * playbackRate };
  }
  phrases.forEach(({ words, direction }, i) => {
    if (previous && hold) {
      const oldEnd = previous.phraseEndsSec[i];
      if (oldEnd !== undefined && oldEnd <= currentTimeSec) ends[i] = oldEnd;
      const oldStart = previous.phraseStartsSec[i];
      if (oldStart !== undefined && oldStart <= currentTimeSec) {
        starts[i] = oldStart;
        return;
      }
      starts[i] = Math.min(durationSec, Math.max(starts[i]!, hold.untilSec));
      ends[i] = Math.min(durationSec, Math.max(ends[i]!, starts[i]!));
    }
    const phrase = direction + ' ' + words;
    const inferred = inferMood(phrase, 'neutral', options);
    const explicit = inferred !== 'neutral' && permitted(inferred);
    const emphasis = Math.min(2, phrase.match(/[!?！？]/gu)?.length ?? 0);
    const clarity = explicit ? (direction ? 0.95 : 0.85) : 0.72;
    cues.push({
      atSec: starts[i]!,
      mood: explicit ? inferred : fallback,
      strength: Math.min(1, clarity + emphasis * 0.09),
    });
  });
  return {
    cues: mergeCues(cues, durationSec, playbackRate, heard),
    phraseStartsSec: starts,
    phraseEndsSec: ends,
    durationSec,
    playbackRate,
    hold,
  };
}

/**
 * Returns the index of the latest cue reached at `sec` seconds, or `-1` when
 * `cues` is empty or `sec` precedes the first cue.
 */
export function expressionCueIndex(cues: readonly ExpressionCue[], sec: number): number {
  let lo = 0;
  let hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid]!.atSec <= sec) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}
