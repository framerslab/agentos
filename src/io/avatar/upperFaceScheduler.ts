/**
 * @module io/avatar/upperFaceScheduler
 *
 * Pure, DOM-free seeded event scheduler for a 2D/WebGL landmark avatar's upper
 * face (eyes, lids, blinks, saccades, conversational gaze, smirk side-glance,
 * and waiting look). A renderer steps it once per frame and draws the returned
 * targets without per-step allocation.
 *
 * Three clocks, each for its own job:
 * - the narration's media time places the speech shapes and the phrase ends
 *   (this module reads how much of the clip is left and when the clip passes
 *   a phrase end);
 * - the face's own visible clock places blinks, gaze holds and the waiting
 *   look. It advances with the frames, and a gap between two frames (a hidden
 *   tab, a pause under an HD picture) counts as at most
 *   {@link UPPER_FACE_MAX_GAP_MS}, so a face resumes where it was and never
 *   replays what it missed;
 * - the chat's activity (a reply pending, speech starting and ending) starts
 *   and ends the waiting look and sets the conversation's gaze.
 *
 * Decisions run on a fixed {@link UPPER_FACE_STEP_MS} grid of the face clock
 * with the inputs the frame before saw, and each event keeps the exact time it
 * was scheduled for, so the same seed and inputs give the same events at 30,
 * 60 and 120 Hz.
 *
 * Randomness comes from three independent streams (blink, gaze, activity),
 * seeded from a hash of the portrait, the stage instance and a session seed
 * drawn when the face is made ({@link upperFaceSeed},
 * {@link newUpperFaceSessionSeed}), never from a person's identity or what
 * anyone wrote. A value is drawn when an event is scheduled, never per frame.
 */

/** High-level conversation activity state for a live avatar face. */
export type AvatarFaceActivity = 'idle' | 'listening' | 'thinking' | 'speaking';

/** Alias kept for drop-in compatibility with existing live-face consumers. */
export type LiveFaceActivity = AvatarFaceActivity;

/** Horizontal eye-gaze travel as a fraction of eye width. */
export const MAX_EYE_GAZE_X_RATIO = 0.13;
/** Vertical eye-gaze travel as a fraction of eye height. */
export const MAX_EYE_GAZE_Y_RATIO = 0.11;
/** Maximum brow lift displacement as a fraction of face height. */
export const MAX_BROW_LIFT_FACE_RATIO = 0.032;

// ---------------------------------------------------------------------------
// Clock

/** The decision grid of the face clock (ms). */
export const UPPER_FACE_STEP_MS = 5;
/** The most face time one frame can add (ms): a longer gap between frames counts as this. */
export const UPPER_FACE_MAX_GAP_MS = 100;
/** A gap between frames this long (ms) is a break between turns: the face was hidden or paused. */
const TURN_BREAK_GAP_MS = 1000;
/** Allow for a media clock that reports its position in tenths of a second. */
const MEDIA_CLOCK_TOLERANCE_MS = 100;

// ---------------------------------------------------------------------------
// The blink curve (perception-based timing defaults; anatomical timing defaults)

/**
 * The shape of every blink, from perception-based timing defaults
 * 20 ms closed and 160 ms open with a slower tail: the share of a blink's
 * length each part takes. The length itself is the mood's
 * ({@link UpperFaceMoodSpec.blinkMs}).
 */
export const BLINK_CLOSE_SHARE = 80 / 260;
/** Share of a blink spent fully closed. */
export const BLINK_CLOSED_SHARE = 20 / 260;
/** Share of a blink spent reopening with a slower tail. */
export const BLINK_OPEN_SHARE = 160 / 260;

// ---------------------------------------------------------------------------
// Blink timing (perception-based timing defaults; )

/** What the face is doing, as the scheduler reads it. */
export type UpperFacePhase = 'idle' | 'listening' | 'pending' | 'speaking';

/** Ordinary intervals between blinks are skewed, from 1 s up to 7 s (longer for a mood that blinks rarely). */
export const BLINK_MIN_INTERVAL_MS = 1000;
/** Maximum ordinary inter-blink interval (ms). */
export const BLINK_MAX_INTERVAL_MS = 7000;
/**
 * The mood's mean gap is the gap at rest; listening and speaking blink more
 * often by perception-based timing defaults
 * speaking).
 */
export const BLINK_PHASE_FACTOR: Readonly<Record<UpperFacePhase, number>> = {
  idle: 1,
  listening: 3300 / 3500,
  pending: 1,
  speaking: 3000 / 3500,
};
/**
 * An ordinary blink falls due this long (ms) before its drawn time: the first
 * phrase end, real pause, turn change or large gaze shift after that takes
 * it, and without one it lands on the drawn time.
 */
export const BLINK_EVENT_WINDOW_MS = 700;
/** A blink that would start on a loud open syllable waits up to this long (ms) for it to pass. */
export const BLINK_STRESS_WAIT_MS = 150;
/** The mouth's jaw target at or above which a syllable counts as loud and open. */
export const UPPER_FACE_STRESS_JAW = 0.6;
/** A second closure comes this long (ms) after the first has reopened. */
export const DOUBLE_BLINK_GAP_MS = 180;
/** A gaze shift at least this long (normalized distance) can carry a blink. */
const LARGE_GAZE_SHIFT = 0.2;

// ---------------------------------------------------------------------------
// Eye movements (perception-based timing defaults; eye-movement timing)

/** A jump of the eyes lasts 25 ms plus 36 ms per unit of normalized distance, from 33 to 67 ms. */
export const SACCADE_MIN_MS = 33;
/** Maximum saccade duration (ms). */
export const SACCADE_MAX_MS = 67;
const SACCADE_BASE_MS = 25;
const SACCADE_MS_PER_UNIT = 36;
/** Two jumps start at least this far apart (ms): a later target waits, and the latest one wins. */
export const SACCADE_SPACING_MS = 150;
/** The eye's vertical range is the narrower one: a look up or down uses this share of the amplitude. */
const VERTICAL_AWAY_SHARE = 0.8;
/** A look to the side drifts up or down by at most this much. */
const LATERAL_JITTER = 0.06;
/** A change of the mood's gaze tendency this large moves the eyes by a jump of its own. */
const REST_MOVE_MIN = 0.04;

// ---------------------------------------------------------------------------
// Gaze in a conversation (perception-based timing defaults; )

/** While speaking, a look aside stays within 4% of the eye's width. */
export const SPEAKING_AWAY_MAX = 0.04 / MAX_EYE_GAZE_X_RATIO;
/** While speaking, an eligible phrase break takes a look aside this often. */
export const PHRASE_BREAK_AWAY_CHANCE = 0.35;
/** No look aside over the last stretch of a clip the host marks as the turn's last (ms). */
export const FINAL_CONTACT_MS = 2000;
/** No look aside outlasts the clip it starts in: it ends at least this long (ms) before the clip does. */
export const CLIP_TAIL_MS = 200;
/** After a turn change the eyes stay on the viewer at least this long (ms), counting contact already held. */
export const CONTACT_AFTER_TURN_MS = 300;
/** Two resting points this close count as the same place on the viewer. */
const CONTACT_SAME_POINT = 0.08;
/** Phrase breaks closer together than this (ms) count as one. */
const BOUNDARY_DEBOUNCE_MS = 400;

/** How the eyes behave in one phase. */
export interface UpperFaceGazePhase {
  /** A hold on the viewer: its mean, shortest and longest (ms). */
  readonly contactMeanMs: number;
  readonly contactMinMs: number;
  readonly contactMaxMs: number;
  /** A look away: its shortest and longest (ms). */
  readonly awayMinMs: number;
  readonly awayMaxMs: number;
  /** How far a look away goes, in normalized gaze units. */
  readonly ampMin: number;
  readonly ampMax: number;
  /** Looks away go to the side only. */
  readonly lateralOnly: boolean;
  /** Where "on the viewer" is vertically (`> 0` a little below the centre). */
  readonly contactY: number;
  /** The least time (ms) between the starts of two looks away. */
  readonly minGapMs: number;
  /** The share of the mood's gaze tendency the resting point takes. */
  readonly moodShare: number;
}

const LISTENING_GAZE: UpperFaceGazePhase = {
  contactMeanMs: 8000,
  contactMinMs: 6000,
  contactMaxMs: 10_000,
  awayMinMs: 300,
  awayMaxMs: 500,
  ampMin: 0.15,
  ampMax: 0.25,
  lateralOnly: true,
  contactY: 0.05,
  minGapMs: 2500,
  moodShare: 0.12,
};

const SPEAKING_GAZE: UpperFaceGazePhase = {
  contactMeanMs: 3000,
  contactMinMs: 1800,
  contactMaxMs: 5000,
  awayMinMs: 400,
  awayMaxMs: 900,
  ampMin: 0.2,
  ampMax: SPEAKING_AWAY_MAX,
  lateralOnly: true,
  contactY: 0,
  minGapMs: 2500,
  moodShare: 0.2,
};

/** Default conversational gaze timings per activity phase. */
export const UPPER_FACE_GAZE_PHASES: Readonly<Record<UpperFacePhase, UpperFaceGazePhase>> = {
  idle: {
    contactMeanMs: 3200,
    contactMinMs: 1200,
    contactMaxMs: 5000,
    awayMinMs: 500,
    awayMaxMs: 1400,
    ampMin: 0.3,
    ampMax: 0.6,
    lateralOnly: false,
    contactY: 0,
    minGapMs: 1500,
    moodShare: 1,
  },
  listening: LISTENING_GAZE,
  // Waiting with no look showing: small side glances, as when about to speak.
  pending: { ...SPEAKING_GAZE },
  speaking: SPEAKING_GAZE,
};

/** A nervous face darts: short holds and small, quick looks aside, each one a held jump. */
function dartingPhase(phase: UpperFaceGazePhase): UpperFaceGazePhase {
  return {
    ...phase,
    contactMeanMs: Math.max(700, phase.contactMeanMs * 0.3),
    contactMinMs: 400,
    contactMaxMs: Math.max(1500, phase.contactMaxMs * 0.35),
    awayMinMs: 120,
    awayMaxMs: 320,
    ampMin: 0.08,
    ampMax: 0.18,
    lateralOnly: true,
    minGapMs: 400,
  };
}

/** Faster darting gaze timings per activity phase for anxious/alert moods. */
export const UPPER_FACE_DARTING_PHASES: Readonly<Record<UpperFacePhase, UpperFaceGazePhase>> = {
  idle: dartingPhase(UPPER_FACE_GAZE_PHASES.idle),
  listening: dartingPhase(UPPER_FACE_GAZE_PHASES.listening),
  pending: dartingPhase(UPPER_FACE_GAZE_PHASES.pending),
  speaking: dartingPhase(UPPER_FACE_GAZE_PHASES.speaking),
};

// ---------------------------------------------------------------------------
// The waiting look (perception-based timing defaults; )

/** A wait shorter than this (ms) shows nothing... */
export const WAIT_LOOK_DELAY_MS = 300;
/** ...and the look starts within this much more (ms), drawn per face, so two faces never move together. */
export const WAIT_LOOK_DELAY_SPREAD_MS = 150;
/** Up by 3% of the eye's height. */
export const WAIT_LOOK_UP = 0.03 / MAX_EYE_GAZE_Y_RATIO;
/** Aside by up to 5% of the eye's width. */
export const WAIT_LOOK_ASIDE = 0.05 / MAX_EYE_GAZE_X_RATIO;
/** A brow lift of 0.48% of the face's height (at most 0.5%). */
export const WAIT_LOOK_BROW_LIFT = 0.0048 / MAX_BROW_LIFT_FACE_RATIO;
/** The look enters over this long (ms). */
export const WAIT_LOOK_ENTER_MS = 180;
/** After 4 s (and up to this much more, drawn per face) the look relaxes once toward rest... */
export const WAIT_LOOK_RELAX_AFTER_MS = 4000;
/** Random spread added to the waiting-look relax hold (ms). */
export const WAIT_LOOK_RELAX_SPREAD_MS = 600;
/** ...over this long (ms)... */
export const WAIT_LOOK_RELAX_MS = 250;
/** ...keeping this share of it. */
export const WAIT_LOOK_RELAX_SHARE = 0.45;
/** A look that has begun shows at least this long (ms) before the eyes jump back... */
export const WAIT_LOOK_MIN_MS = 450;
/** ...unless the wait ends this soon (ms) after it begins: then it turns back the way it came, unseen. */
export const WAIT_LOOK_CANCEL_MS = 40;
/** The brow lift leaves over this long (ms) when the look ends or speech takes it. */
const WAIT_BROW_RELEASE_MS = 100;
/** A long reply keeps the look this long (ms) into its speech, then the eyes come to the viewer. */
export const WAIT_CARRY_INTO_SPEECH_MS = 700;
/** A reply at least this long (ms) is a long reply. */
export const LONG_REPLY_MS = 2500;
/**
 * Without the host's pending flag, a second wait this soon (ms) after a look
 * ended, with no turn break between (the person typing or speaking, the
 * character's voice heard, or the face hidden), is the same turn: the voice
 * being prepared after the first text. It shows no second look.
 */
const WAIT_REENTRY_QUIET_MS = 15_000;

// ---------------------------------------------------------------------------
// Types

/** Reason a scheduled or requested blink fired. */
export type UpperFaceBlinkReason = 'ordinary' | 'boundary' | 'turn' | 'gaze' | 'switch' | 'double';
/** What a host may ask a blink for: a layer switch, or an event the scheduler cannot see. */
export type UpperFaceBlinkRequestReason = 'switch' | 'boundary' | 'gaze';
/**
 * A positive delay estimates when to ask again. Only 0 means the last frame
 * drew closed lids. On `null` the host dissolves instead.
 */
export type UpperFaceBlinkRequest = (reason: UpperFaceBlinkRequestReason) => number | null;

/**
 * The waiting look: `armed` (pending, before the look), `look`, `relaxed`,
 * `carried` (into a long reply's speech), `suppressed` (no look in this
 * wait), `spent` (pending on after the look), `none`.
 */
export type UpperFaceWait = 'none' | 'armed' | 'look' | 'relaxed' | 'carried' | 'suppressed' | 'spent';

/** Active gaze mode of the upper-face scheduler. */
export type UpperFaceGazeMode = 'contact' | 'away' | 'wait' | 'glance';

/** Mood gaze cadence style (steady or darting). */
export type UpperFaceGazeStyle = 'steady' | 'darting';

/** Told of every event as it is scheduled (tests and tools; the renderer sets none). */
export interface UpperFaceObserver {
  blink(atMs: number, reason: UpperFaceBlinkReason): void;
  shift(
    atMs: number,
    durationMs: number,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    eased: boolean,
  ): void;
  wait(stage: UpperFaceWait, atMs: number): void;
}

/** A skewed duration: `minMs` plus a Gamma(2) variable kept below `capMs`. */
export interface UpperFaceSkewedRange {
  readonly minMs: number;
  readonly capMs: number;
  readonly scaleMs: number;
}

/** How a mood paces the eyes (the tone table of `the mood profile table`). */
export interface UpperFaceMoodSpec {
  /** The mean gap between ordinary blinks at rest (ms). */
  readonly blinkMeanMs: number;
  /** One blink's length, from the first movement to fully open again (ms). */
  readonly blinkMs: number;
  /** The share of blinks a second closure follows. */
  readonly doubleChance: number;
  /** When the mood begins, the eyes stay open this long (ms). */
  readonly holdOpenMs: number;
  /** How the eyes move between holds. */
  readonly gazeStyle: UpperFaceGazeStyle;
}

/** Resolved mood timing profile consumed by the upper-face scheduler. */
export interface UpperFaceMoodProfile extends UpperFaceMoodSpec {
  /** Each phase's ordinary blink intervals, solved once when the profile is made. */
  readonly blinkRanges: Readonly<Record<UpperFacePhase, UpperFaceSkewedRange>>;
}

/** What the renderer tells the scheduler each frame. */
export interface UpperFaceInput {
  /** The face's activity this frame (a muted face never reads as speaking). */
  activity: LiveFaceActivity;
  /** The face speaks this frame (audible narration or mouthed text, never under mute). */
  speaking: boolean;
  /** The speech is heard: a voice is playing, not text being mouthed. */
  audible: boolean;
  /**
   * A reply is pending, when the host knows it: from Send until audible
   * speech, a failure, a cancel or the end of an unvoiced reply. While it is
   * true only the voice ends the waiting look. Without it the scheduler reads
   * `activity === 'thinking'`, and any speech ends the look.
   */
  replyPending?: boolean;
  /** Visible milliseconds of the playing clip still to come, or `NaN` when unknown. */
  speechRemainingMs: number;
  /**
   * The playing clip is the last of the reply, when the host knows it: the
   * eyes stay with the viewer over its final {@link FINAL_CONTACT_MS}. Without
   * it a clip's end is not taken as the turn's end.
   */
  speechEndsTurn?: boolean;
  /** A real pause in the speech this frame (a pause cue or confirmed silence). */
  speechPause: boolean;
  /** Where the playing clip's phrases end, in chronological ascending seconds of the clip. */
  phraseEndsSec?: readonly number[];
  /** The playing clip's position (s), or `NaN` when no clip is playing. */
  clipSec: number;
  /** Playback speed of the clock that supplies the phrase positions. */
  clipPlaybackRate?: number;
  /** The mouth is on a loud open syllable this frame. */
  stressed: boolean;
  /** How the mood paces the eyes ({@link UPPER_FACE_MOOD_PROFILES}). */
  profile: UpperFaceMoodProfile;
  /** The mood's gaze tendency in `[-1, 1]`, as the mood sets it (no easing: the eyes jump to it). */
  moodGazeX: number;
  moodGazeY: number;
  /** A smirk's side glance: where it looks while it shows, `0` when it does not. */
  glanceX: number;
  /** The allowed expressions changed. Discard the old pose and any queued gaze. */
  resetGaze?: boolean;
}

/** What the scheduler hands the renderer each frame. */
export interface UpperFaceFrame {
  /** Lid closure in `[0, 1]`, one value for both eyes. */
  blink: number;
  /** Where the eyes look, normalized `[-1, 1]` (`> 0` viewer-right; `> 0` down). */
  gazeX: number;
  gazeY: number;
  /** The waiting look's brow lift. */
  browLift: number;
  /** The smirk's side glance while it shows (the head tilts a little with it), else `0`. */
  glance: number;
}

/** The scheduler's whole state: plain fields, made once per stage. */
export interface UpperFaceState {
  observer: UpperFaceObserver | null;
  // The face clock
  started: boolean;
  offsetMs: number;
  lastNowMs: number;
  clockMs: number;
  gridMs: number;
  // Random streams (mulberry32 states)
  blinkRng: number;
  gazeRng: number;
  activityRng: number;
  // The inputs as the last frame saw them
  phase: UpperFacePhase;
  phaseSinceMs: number;
  phaseSeen: boolean;
  turnAtMs: number;
  activity: LiveFaceActivity;
  speaking: boolean;
  audible: boolean;
  pending: boolean;
  pendingKnown: boolean;
  pause: boolean;
  stressed: boolean;
  speechStartMs: number;
  speechRunStartMs: number;
  speechOnsetSeen: boolean;
  speechStopMs: number;
  audibleStartMs: number;
  audibleOnsetSeen: boolean;
  speechEndMs: number;
  endsTurn: boolean;
  boundaryAtMs: number;
  boundarySeenMs: number;
  phraseEnds: readonly number[] | undefined;
  phraseIndex: number;
  clipSec: number;
  turnBreak: boolean;
  heardSinceLook: boolean;
  profile: UpperFaceMoodProfile;
  holdOpenUntilMs: number;
  moodX: number;
  moodY: number;
  moodAppliedX: number;
  moodAppliedY: number;
  glanceX: number;
  glanceAtMs: number;
  glanceSeenMs: number;
  // Blinks
  blinkStartMs: number;
  blinkMs: number;
  blinkReason: UpperFaceBlinkReason;
  blinkCount: number;
  blinkDueMs: number;
  windowStartMs: number;
  planFromMs: number;
  doubleAtMs: number;
  stressHoldAtMs: number;
  stressHoldReason: UpperFaceBlinkReason;
  peakShownAtMs: number;
  lidsClosed: boolean;
  // The eyes
  mode: UpperFaceGazeMode;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  shiftStartMs: number;
  shiftMs: number;
  shiftSize: number;
  shiftCount: number;
  queuedAtMs: number;
  queuedX: number;
  queuedY: number;
  holdEndMs: number;
  awayStartMs: number;
  contactSinceMs: number;
  browFrom: number;
  browTo: number;
  browStartMs: number;
  browMs: number;
  // The waiting look
  wait: UpperFaceWait;
  waitCount: number;
  pendingSinceMs: number;
  pendingEndMs: number;
  waitDelayMs: number;
  waitStartMs: number;
  relaxAtMs: number;
  waitEndMs: number;
  carryEndMs: number;
  waitX: number;
  waitY: number;
}

// ---------------------------------------------------------------------------
// Seeds and random streams

function hashText(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function mix32(value: number): number {
  let z = (value + 0x9e3779b9) | 0;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
  return (z ^ (z >>> 16)) >>> 0;
}

/**
 * The seed of one stage's face: a hash of the portrait's address, the stage's
 * index among the live stages showing that portrait
 * ({@link acquireUpperFaceStage}) and a session seed
 * ({@link newUpperFaceSessionSeed}; tests pass a fixed one). Never a person's
 * identity or anything anyone wrote.
 */
export function upperFaceSeed(portraitKey: string, stageIndex: number, sessionSeed = 0): number {
  const stage = Number.isFinite(stageIndex) ? Math.trunc(stageIndex) : 0;
  const session = Number.isFinite(sessionSeed) ? Math.trunc(sessionSeed) : 0;
  let h = mix32(hashText(String(portraitKey)));
  h = mix32((h ^ Math.imul(stage + 1, 0x9e3779b1)) >>> 0);
  return mix32((h ^ (session | 0)) >>> 0);
}

/**
 * A fresh random session seed, drawn once for each face the renderer makes:
 * the same character opened again blinks and looks at other moments. It
 * carries nothing about the person or the conversation.
 */
export function newUpperFaceSessionSeed(): number {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    const value = new Uint32Array(1);
    crypto.getRandomValues(value);
    return value[0]! >>> 0;
  }
  return Math.floor(Math.random() * 4294967296) >>> 0;
}

const liveStages = new Map<string, Set<number>>();

/**
 * The stage instance: the lowest index no live stage of this portrait holds.
 * Two faces of one portrait on one page get 0 and 1, so they never move
 * together even under one session seed.
 */
export function acquireUpperFaceStage(portraitKey: string): number {
  let used = liveStages.get(portraitKey);
  if (!used) {
    used = new Set<number>();
    liveStages.set(portraitKey, used);
  }
  let index = 0;
  while (used.has(index)) index += 1;
  used.add(index);
  return index;
}

/** Gives a stage index back when its face unmounts. */
export function releaseUpperFaceStage(portraitKey: string, stageIndex: number): void {
  const used = liveStages.get(portraitKey);
  if (!used) return;
  used.delete(stageIndex);
  if (used.size === 0) liveStages.delete(portraitKey);
}

const BLINK_STREAM = 0;
const GAZE_STREAM = 1;
const ACTIVITY_STREAM = 2;
type Stream = typeof BLINK_STREAM | typeof GAZE_STREAM | typeof ACTIVITY_STREAM;

function mulberry32Out(a: number): number {
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** The next value in `[0, 1)` of one stream. */
function draw(state: UpperFaceState, stream: Stream): number {
  if (stream === BLINK_STREAM) {
    state.blinkRng = (state.blinkRng + 0x6d2b79f5) | 0;
    return mulberry32Out(state.blinkRng);
  }
  if (stream === GAZE_STREAM) {
    state.gazeRng = (state.gazeRng + 0x6d2b79f5) | 0;
    return mulberry32Out(state.gazeRng);
  }
  state.activityRng = (state.activityRng + 0x6d2b79f5) | 0;
  return mulberry32Out(state.activityRng);
}

/** The mean of a Gamma(2, scale) variable kept below `cap`. */
function truncatedGamma2Mean(scale: number, cap: number): number {
  const a = cap / scale;
  const e = Math.exp(-a);
  const kept = 1 - (1 + a) * e;
  if (kept <= 1e-12) return 0;
  return (2 * scale - scale * (a * a + 2 * a + 2) * e) / kept;
}

/** A skewed range from `minMs` to `maxMs` whose mean is `meanMs` (solved once, when made). */
function skewedRange(minMs: number, maxMs: number, meanMs: number): UpperFaceSkewedRange {
  const cap = maxMs - minMs;
  // A Gamma(2) kept below the cap has a mean below two thirds of it.
  const target = Math.min(meanMs - minMs, cap * 0.6);
  let lo = cap * 1e-4;
  let hi = cap * 100;
  for (let i = 0; i < 80; i += 1) {
    const mid = (lo + hi) / 2;
    if (truncatedGamma2Mean(mid, cap) < target) lo = mid;
    else hi = mid;
  }
  return { minMs, capMs: cap, scaleMs: (lo + hi) / 2 };
}

function drawSkewedMs(state: UpperFaceState, stream: Stream, range: UpperFaceSkewedRange): number {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const g = -range.scaleMs * (Math.log(1 - draw(state, stream)) + Math.log(1 - draw(state, stream)));
    if (g <= range.capMs) return range.minMs + g;
  }
  return range.minMs + range.capMs * draw(state, stream);
}

function rangesBy(pick: (phase: UpperFacePhase) => UpperFaceSkewedRange): Readonly<Record<UpperFacePhase, UpperFaceSkewedRange>> {
  return { idle: pick('idle'), listening: pick('listening'), pending: pick('pending'), speaking: pick('speaking') };
}

const CONTACT_RANGES = rangesBy((phase) => {
  const gaze = UPPER_FACE_GAZE_PHASES[phase];
  return skewedRange(gaze.contactMinMs, gaze.contactMaxMs, gaze.contactMeanMs);
});
const DARTING_CONTACT_RANGES = rangesBy((phase) => {
  const gaze = UPPER_FACE_DARTING_PHASES[phase];
  return skewedRange(gaze.contactMinMs, gaze.contactMaxMs, gaze.contactMeanMs);
});

// ---------------------------------------------------------------------------
// The moods' pace (the tone table)

/** A mood's pacing, with its blink intervals solved for every phase. */
export function createUpperFaceMoodProfile(spec: UpperFaceMoodSpec): UpperFaceMoodProfile {
  const blinkRanges = rangesBy((phase) => {
    const mean = spec.blinkMeanMs * BLINK_PHASE_FACTOR[phase];
    return skewedRange(BLINK_MIN_INTERVAL_MS, Math.max(BLINK_MAX_INTERVAL_MS, mean * 1.6), mean);
  });
  return Object.freeze({
    blinkMeanMs: spec.blinkMeanMs,
    blinkMs: spec.blinkMs,
    doubleChance: spec.doubleChance,
    holdOpenMs: spec.holdOpenMs,
    gazeStyle: spec.gazeStyle,
    blinkRanges: Object.freeze(blinkRanges),
  });
}

/**
 * The tone table: each mood family's mean blink gap at rest, blink length,
 * doubles, opening hold and gaze style. The renderer picks the family
 * (`UPPER_FACE_MOOD_PROFILES lookup`).
 */
export const UPPER_FACE_MOOD_PROFILES = Object.freeze({
  neutral: createUpperFaceMoodProfile({ blinkMeanMs: 3800, blinkMs: 160, doubleChance: 0, holdOpenMs: 0, gazeStyle: 'steady' }),
  /** Flirty or tender: slow, soft blinks. */
  languid: createUpperFaceMoodProfile({ blinkMeanMs: 4500, blinkMs: 320, doubleChance: 0, holdOpenMs: 0, gazeStyle: 'steady' }),
  /** Breathless or tired: heavy blinks. */
  heavy: createUpperFaceMoodProfile({ blinkMeanMs: 3500, blinkMs: 380, doubleChance: 0, holdOpenMs: 0, gazeStyle: 'steady' }),
  /** Nervous: quick blinks, one in six doubled (a gap of about 1.6 s counting the doubles), darting eyes. */
  nervous: createUpperFaceMoodProfile({
    blinkMeanMs: (1600 * 7) / 6,
    blinkMs: 130,
    doubleChance: 1 / 6,
    holdOpenMs: 0,
    gazeStyle: 'darting',
  }),
  /** Angry, devilish or commanding: a rare blink. */
  intense: createUpperFaceMoodProfile({ blinkMeanMs: 7000, blinkMs: 170, doubleChance: 0, holdOpenMs: 0, gazeStyle: 'steady' }),
  /** Surprised: the eyes stay open for the first 1.2 s. */
  surprised: createUpperFaceMoodProfile({ blinkMeanMs: 3800, blinkMs: 160, doubleChance: 0, holdOpenMs: 1200, gazeStyle: 'steady' }),
});

// ---------------------------------------------------------------------------
// Curves

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < -1 ? -1 : value > 1 ? 1 : value;
}

/** A blink's closure `elapsedMs` after it started: `0` open, `1` closed. */
export function blinkClosureAt(elapsedMs: number, blinkMs: number): number {
  const total = Number.isFinite(blinkMs) && blinkMs > 0 ? blinkMs : UPPER_FACE_MOOD_PROFILES.neutral.blinkMs;
  if (!(elapsedMs > 0) || elapsedMs >= total) return 0;
  const close = total * BLINK_CLOSE_SHARE;
  if (elapsedMs < close) {
    const u = elapsedMs / close;
    return u * u;
  }
  const closedEnd = close + total * BLINK_CLOSED_SHARE;
  if (elapsedMs < closedEnd) return 1;
  const w = 1 - (elapsedMs - closedEnd) / (total - closedEnd);
  return w * w;
}

/** How long a jump of the eyes over `distance` (normalized) lasts, in ms. */
export function saccadeDurationMs(distance: number): number {
  const ms = SACCADE_BASE_MS + SACCADE_MS_PER_UNIT * (Number.isFinite(distance) ? Math.abs(distance) : 0);
  return ms < SACCADE_MIN_MS ? SACCADE_MIN_MS : ms > SACCADE_MAX_MS ? SACCADE_MAX_MS : ms;
}

/** How far through a move it is (a minimum-jerk profile: fast in the middle, settled at the end). */
function moveProgress(elapsedMs: number, durationMs: number): number {
  if (elapsedMs >= durationMs || Number.isNaN(elapsedMs)) return 1;
  if (elapsedMs <= 0) return 0;
  const u = elapsedMs / durationMs;
  return u * u * u * (10 - 15 * u + 6 * u * u);
}

/** The clock a media element plays a clip on. */
export interface MediaClock {
  readonly duration: number;
  readonly currentTime: number;
  readonly playbackRate: number;
}

/** Visible milliseconds of the clip still to play, or `NaN` when its length is unknown. */
export function mediaSpeechRemainingMs(media: MediaClock | null | undefined): number {
  if (!media) return Number.NaN;
  const duration = media.duration;
  const current = media.currentTime;
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(current)) return Number.NaN;
  const rate = Number.isFinite(media.playbackRate) && media.playbackRate > 0 ? media.playbackRate : 1;
  return (Math.max(0, duration - current) * 1000) / rate;
}

// ---------------------------------------------------------------------------
// Construction

/** Allocate a fresh seeded {@link UpperFaceState} for a face instance. */
export function createUpperFaceState(seed: number, observer: UpperFaceObserver | null = null): UpperFaceState {
  const base = (Number.isFinite(seed) ? Math.trunc(seed) : 0) >>> 0;
  return {
    observer,
    started: false,
    offsetMs: 0,
    lastNowMs: 0,
    clockMs: 0,
    gridMs: 0,
    blinkRng: mix32(base ^ 0x0b1c4e) | 0,
    gazeRng: mix32(base ^ 0x6a2e51) | 0,
    activityRng: mix32(base ^ 0xac7193) | 0,
    phase: 'idle',
    phaseSinceMs: Number.NEGATIVE_INFINITY,
    phaseSeen: true,
    turnAtMs: Number.NEGATIVE_INFINITY,
    activity: 'idle',
    speaking: false,
    audible: false,
    pending: false,
    pendingKnown: false,
    pause: false,
    stressed: false,
    speechStartMs: Number.NEGATIVE_INFINITY,
    speechRunStartMs: Number.NEGATIVE_INFINITY,
    speechOnsetSeen: false,
    speechStopMs: Number.NEGATIVE_INFINITY,
    audibleStartMs: Number.NEGATIVE_INFINITY,
    audibleOnsetSeen: false,
    speechEndMs: Number.NaN,
    endsTurn: false,
    boundaryAtMs: Number.NEGATIVE_INFINITY,
    boundarySeenMs: Number.NEGATIVE_INFINITY,
    phraseEnds: undefined,
    phraseIndex: 0,
    clipSec: Number.NaN,
    turnBreak: true,
    heardSinceLook: false,
    profile: UPPER_FACE_MOOD_PROFILES.neutral,
    holdOpenUntilMs: Number.NEGATIVE_INFINITY,
    moodX: 0,
    moodY: 0,
    moodAppliedX: 0,
    moodAppliedY: 0,
    glanceX: 0,
    glanceAtMs: Number.NEGATIVE_INFINITY,
    glanceSeenMs: Number.NEGATIVE_INFINITY,
    blinkStartMs: Number.NEGATIVE_INFINITY,
    blinkMs: UPPER_FACE_MOOD_PROFILES.neutral.blinkMs,
    blinkReason: 'ordinary',
    blinkCount: 0,
    blinkDueMs: Number.POSITIVE_INFINITY,
    windowStartMs: Number.POSITIVE_INFINITY,
    planFromMs: 0,
    doubleAtMs: Number.NaN,
    stressHoldAtMs: Number.NaN,
    stressHoldReason: 'ordinary',
    peakShownAtMs: Number.NaN,
    lidsClosed: false,
    mode: 'contact',
    fromX: 0,
    fromY: 0,
    toX: 0,
    toY: 0,
    shiftStartMs: Number.NEGATIVE_INFINITY,
    shiftMs: SACCADE_MIN_MS,
    shiftSize: 0,
    shiftCount: 0,
    queuedAtMs: Number.NaN,
    queuedX: 0,
    queuedY: 0,
    holdEndMs: Number.POSITIVE_INFINITY,
    awayStartMs: Number.NEGATIVE_INFINITY,
    contactSinceMs: 0,
    browFrom: 0,
    browTo: 0,
    browStartMs: Number.NEGATIVE_INFINITY,
    browMs: WAIT_BROW_RELEASE_MS,
    wait: 'none',
    waitCount: 0,
    pendingSinceMs: Number.NaN,
    pendingEndMs: Number.NaN,
    waitDelayMs: WAIT_LOOK_DELAY_MS,
    waitStartMs: Number.NaN,
    relaxAtMs: Number.POSITIVE_INFINITY,
    waitEndMs: Number.NaN,
    carryEndMs: Number.NaN,
    waitX: 0,
    waitY: 0,
  };
}

/** Allocate a reusable zero-allocation {@link UpperFaceInput} struct. */
export function createUpperFaceInput(): UpperFaceInput {
  return {
    activity: 'idle',
    speaking: false,
    audible: false,
    replyPending: undefined,
    speechRemainingMs: Number.NaN,
    speechEndsTurn: undefined,
    speechPause: false,
    phraseEndsSec: undefined,
    clipSec: Number.NaN,
    clipPlaybackRate: 1,
    stressed: false,
    profile: UPPER_FACE_MOOD_PROFILES.neutral,
    moodGazeX: 0,
    moodGazeY: 0,
    glanceX: 0,
    resetGaze: false,
  };
}

/** Allocate a reusable zero-allocation {@link UpperFaceFrame} output struct. */
export function createUpperFaceFrame(): UpperFaceFrame {
  return { blink: 0, gazeX: 0, gazeY: 0, browLift: 0, glance: 0 };
}

// ---------------------------------------------------------------------------
// The step

/**
 * Advance one face to the frame at `nowMs` (the animation frame's
 * timestamp) and write its eyes and lids into `out`.
 */
export function stepUpperFace(
  state: UpperFaceState,
  input: UpperFaceInput,
  nowMs: number,
  out: UpperFaceFrame,
): UpperFaceFrame {
  const now = Number.isFinite(nowMs) ? nowMs : state.lastNowMs;
  let resumed = false;
  if (!state.started) {
    start(state, input, now);
  } else {
    const gap = now - state.lastNowMs;
    if (gap < 0) {
      // A clock that went back: hold the face where it is.
      state.offsetMs += gap;
    } else if (gap > UPPER_FACE_MAX_GAP_MS) {
      // A hidden tab or a pause under an HD picture: count it as one short step.
      state.offsetMs += gap - UPPER_FACE_MAX_GAP_MS;
      if (gap >= TURN_BREAK_GAP_MS) state.turnBreak = true;
      resumed = true;
    }
  }
  state.lastNowMs = now;
  const t = now - state.offsetMs;
  // After a gap, what changed while nothing was drawn is already under way.
  if (resumed) latch(state, input, state.clockMs, 'resume');
  // Decisions on the grid, with the inputs the frame before saw.
  while (state.gridMs + UPPER_FACE_STEP_MS <= t) {
    state.gridMs += UPPER_FACE_STEP_MS;
    const s = state.gridMs;
    stepWait(state, s);
    stepGaze(state, s);
    stepBlink(state, s);
  }
  // This frame's inputs take effect from now on.
  latch(state, input, t, 'frame');
  if (input.resetGaze) resetGaze(state, t);
  writeFrame(state, t, out);
  return out;
}

/**
 * Ask for a blink at `nowMs` (the page clock): `switch` to hide a layer
 * switch, `boundary` or `gaze` for an event the scheduler cannot see. Answers
 * how many milliseconds until the first frame that can show closure. Ask
 * again then. Only a closed frame returns 0. Returns `null` when no blink
 * can cover this moment (a blink already reopening, a second closure
 * planned, a closure under a second ago for a
 * switch, the window not open for the others, or a mood holding the eyes
 * open). Requests that overlap join one blink, and three closures in a row
 * never happen.
 */
export function requestUpperFaceBlink(
  state: UpperFaceState,
  reason: UpperFaceBlinkRequestReason,
  nowMs: number,
): number | null {
  if (!state.started) return null;
  const now = Number.isFinite(nowMs) ? nowMs : state.lastNowMs;
  // A face that draws no frames (paused or hidden) cannot cover a moment.
  if (now - state.lastNowMs > UPPER_FACE_MAX_GAP_MS) return null;
  if (state.lidsClosed) return 0;
  const at = Math.max(now - state.offsetMs, state.clockMs);
  const elapsed = at - state.blinkStartMs;
  if (elapsed >= 0 && elapsed < state.blinkMs) {
    // The page clock can pass the peak before the frame that draws it.
    const left = state.blinkMs * BLINK_CLOSE_SHARE - elapsed;
    return left > 0 ? left : null;
  }
  if (Number.isFinite(state.doubleAtMs)) return null;
  if (at < state.holdOpenUntilMs) return null;
  if (reason === 'switch') {
    if (elapsed < BLINK_MIN_INTERVAL_MS) return null;
  } else if (at < state.windowStartMs) {
    return null;
  }
  startBlink(state, at, reason);
  return state.blinkMs * BLINK_CLOSE_SHARE;
}

function start(state: UpperFaceState, input: UpperFaceInput, now: number): void {
  state.started = true;
  state.offsetMs = now;
  state.lastNowMs = now;
  state.clockMs = 0;
  state.gridMs = 0;
  // The face opens on its present state: nothing it sees at mount is an event.
  latch(state, input, 0, 'mount');
  resetGaze(state, 0);
  planBlink(state, 0, 0);
}

/** Put the eyes directly on the allowed pose, keeping a waiting look and its clock. */
function resetGaze(state: UpperFaceState, t: number): void {
  state.phaseSeen = true;
  state.queuedAtMs = Number.NaN;
  state.queuedX = 0;
  state.queuedY = 0;
  state.shiftStartMs = t === 0 ? Number.NEGATIVE_INFINITY : t;
  state.shiftSize = 0;
  let x = restX(state);
  let y = restY(state);
  if (state.mode === 'wait') {
    const share = state.wait === 'relaxed' ? WAIT_LOOK_RELAX_SHARE : 1;
    x += (state.waitX - x) * share;
    y += (state.waitY - y) * share;
  } else {
    state.mode = 'contact';
    state.contactSinceMs = t;
    state.holdEndMs = t + drawSkewedMs(state, GAZE_STREAM, contactRange(state));
  }
  state.fromX = x;
  state.toX = x;
  state.fromY = y;
  state.toY = y;
  state.moodAppliedX = state.moodX;
  state.moodAppliedY = state.moodY;
}

function latch(state: UpperFaceState, input: UpperFaceInput, t: number, source: 'mount' | 'resume' | 'frame'): void {
  const live = source === 'frame';
  const speaking = input.speaking === true;
  const audible = speaking && input.audible === true;
  const known = typeof input.replyPending === 'boolean';
  const pending = known ? input.replyPending === true : input.activity === 'thinking';
  if (speaking !== state.speaking) {
    if (speaking) {
      if (t - state.speechStopMs >= TURN_BREAK_GAP_MS) state.speechRunStartMs = t;
      state.speechStartMs = t;
      state.speechOnsetSeen = live;
    } else {
      state.speechStopMs = t;
    }
  }
  if (audible && !state.audible) {
    state.audibleStartMs = t;
    state.audibleOnsetSeen = live;
  }
  // The character's voice was heard: the next wait is a new turn.
  if (audible) state.heardSinceLook = true;
  const remaining = input.speechRemainingMs;
  if (source === 'resume' && state.wait === 'carried' && remaining <= state.speechEndMs - state.carryEndMs) {
    // The voice played past the return while the face clock was stopped.
    state.carryEndMs = t;
  }
  state.speechEndMs = speaking && Number.isFinite(remaining) && remaining >= 0 ? t + remaining : Number.NaN;
  state.endsTurn = input.speechEndsTurn === true && Number.isFinite(state.speechEndMs);

  // Phrase ends on the clip's own clock: passing one is a real pause.
  let phraseEnd = false;
  const ends = speaking ? input.phraseEndsSec : undefined;
  const sec = input.clipSec;
  const rate = input.clipPlaybackRate ?? 1;
  const advanceMs = (sec - state.clipSec) * 1000;
  const continuous = advanceMs >= 0 && advanceMs <= (t - state.clockMs) * rate + MEDIA_CLOCK_TOLERANCE_MS;
  if (ends !== state.phraseEnds || !continuous || !live) {
    // A new clip, a seek in either direction or a gap: count from here, with no event.
    state.phraseEnds = ends;
    state.phraseIndex = 0;
    if (ends && Number.isFinite(sec)) {
      while (state.phraseIndex < ends.length && ends[state.phraseIndex]! <= sec) state.phraseIndex += 1;
    }
  } else if (ends && Number.isFinite(sec)) {
    while (state.phraseIndex < ends.length && ends[state.phraseIndex]! <= sec) {
      state.phraseIndex += 1;
      phraseEnd = true;
    }
  }
  state.clipSec = Number.isFinite(sec) ? sec : Number.NaN;
  const pause = speaking && (input.speechPause === true || phraseEnd);
  if (
    live &&
    pause &&
    !state.pause &&
    t - state.speechStartMs >= BOUNDARY_DEBOUNCE_MS &&
    t - state.boundaryAtMs >= BOUNDARY_DEBOUNCE_MS
  ) {
    state.boundaryAtMs = t;
  }
  state.pause = pause;

  if (input.activity === 'listening') state.turnBreak = true;
  if (pending !== state.pending) {
    if (pending) openPending(state, t, known, source === 'resume');
    else state.pendingEndMs = t;
  }
  state.pending = pending;
  state.pendingKnown = known;
  state.speaking = speaking;
  state.audible = audible;
  state.stressed = speaking && input.stressed === true;
  state.activity = input.activity;

  const profile = input.profile ?? UPPER_FACE_MOOD_PROFILES.neutral;
  if (profile !== state.profile) setProfile(state, profile, t, live);
  state.moodX = clampUnit(input.moodGazeX);
  state.moodY = clampUnit(input.moodGazeY);
  const glance = clampUnit(input.glanceX);
  if ((glance !== 0) !== (state.glanceX !== 0)) state.glanceAtMs = t;
  state.glanceX = glance;

  const phase: UpperFacePhase = speaking
    ? 'speaking'
    : pending
      ? 'pending'
      : input.activity === 'listening'
        ? 'listening'
        : 'idle';
  if (phase !== state.phase) {
    // Typing a draft (idle and listening) is no turn: no blink and no jump to
    // the viewer; the next scheduled move uses the new phase.
    const turn =
      phase === 'speaking' || phase === 'pending' || state.phase === 'speaking' || state.phase === 'pending';
    state.phase = phase;
    state.phaseSinceMs = t;
    if (turn) {
      state.phaseSeen = false;
      if (live) state.turnAtMs = t;
    }
  }
}

function setProfile(state: UpperFaceState, profile: UpperFaceMoodProfile, t: number, live: boolean): void {
  state.profile = profile;
  if (live && profile.holdOpenMs > 0) {
    state.holdOpenUntilMs = t + profile.holdOpenMs;
    state.doubleAtMs = Number.NaN;
    state.stressHoldAtMs = Number.NaN;
    planBlink(state, Math.max(state.planFromMs, state.blinkStartMs), state.holdOpenUntilMs);
    return;
  }
  // The next ordinary blink takes the new mood's pace, from the last closure.
  if (Number.isFinite(state.blinkDueMs) && !Number.isFinite(state.doubleAtMs) && !Number.isFinite(state.stressHoldAtMs)) {
    planBlink(state, state.planFromMs, t);
  }
}

function writeFrame(state: UpperFaceState, t: number, out: UpperFaceFrame): void {
  const previous = state.clockMs;
  const elapsed = t - state.blinkStartMs;
  let blink = blinkClosureAt(elapsed, state.blinkMs);
  if (blink < 1 && elapsed >= 0 && state.peakShownAtMs !== state.blinkStartMs) {
    // A frame step that passes over the closed moment draws it closed: every
    // blink shows the lids shut, at any frame rate.
    const closedFrom = state.blinkStartMs + state.blinkMs * BLINK_CLOSE_SHARE;
    const closedTo = closedFrom + state.blinkMs * BLINK_CLOSED_SHARE;
    if (previous < closedTo && t >= closedFrom) blink = 1;
  }
  if (blink === 1) state.peakShownAtMs = state.blinkStartMs;
  state.lidsClosed = blink === 1;
  out.blink = blink;
  // The scheduled position goes in directly: a jump, then dead still.
  const p = moveProgress(t - state.shiftStartMs, state.shiftMs);
  out.gazeX = p >= 1 ? state.toX : state.fromX + (state.toX - state.fromX) * p;
  out.gazeY = p >= 1 ? state.toY : state.fromY + (state.toY - state.fromY) * p;
  out.browLift = browAt(state, t);
  out.glance = state.mode === 'glance' ? state.glanceX : 0;
  state.clockMs = t;
}

// ---------------------------------------------------------------------------
// The waiting look

function setWait(state: UpperFaceState, stage: UpperFaceWait, atMs: number): void {
  if (state.wait === stage) return;
  state.wait = stage;
  state.observer?.wait(stage, atMs);
}

function openPending(state: UpperFaceState, t: number, known: boolean, resumed: boolean): void {
  // A look that is on goes on.
  if (state.wait === 'look' || state.wait === 'relaxed' || state.wait === 'carried') return;
  state.pendingSinceMs = t;
  const sameTurn =
    !known &&
    Number.isFinite(state.waitEndMs) &&
    t - state.waitEndMs < WAIT_REENTRY_QUIET_MS &&
    !state.turnBreak &&
    !state.heardSinceLook;
  if (sameTurn) {
    setWait(state, 'suppressed', t);
    return;
  }
  // A wait found under way after a gap shows its look at once.
  state.waitDelayMs = resumed ? 0 : WAIT_LOOK_DELAY_MS + WAIT_LOOK_DELAY_SPREAD_MS * draw(state, ACTIVITY_STREAM);
  setWait(state, 'armed', t);
}

/** With the host's pending flag only the voice ends the look; without it any speech does. */
function speechEndsWait(state: UpperFaceState): boolean {
  return state.pendingKnown ? state.audible : state.speaking;
}

function speechOnsetMs(state: UpperFaceState): number {
  return state.pendingKnown ? state.audibleStartMs : state.speechStartMs;
}

function speechOnsetSeen(state: UpperFaceState): boolean {
  return state.pendingKnown ? state.audibleOnsetSeen : state.speechOnsetSeen;
}

function stepWait(state: UpperFaceState, s: number): void {
  switch (state.wait) {
    case 'armed': {
      if (speechEndsWait(state) || !state.pending) {
        // Before the look starts: no look in this wait.
        const at = speechEndsWait(state) ? speechOnsetMs(state) : state.pendingEndMs;
        setWait(state, state.pending ? 'spent' : 'none', at);
        return;
      }
      const at = state.pendingSinceMs + state.waitDelayMs;
      if (s >= at) startLook(state, at);
      return;
    }
    case 'look':
    case 'relaxed': {
      if (speechEndsWait(state)) {
        const onset = speechOnsetMs(state);
        if (!speechOnsetSeen(state)) {
          // Speech found already playing after a gap: the reply is under way, so the look simply ends.
          endLook(state, Math.max(onset, state.waitStartMs));
          return;
        }
        if (Number.isFinite(state.speechEndMs) && state.speechEndMs - onset >= LONG_REPLY_MS) {
          // A long reply keeps the look a moment; the speech cue takes the brow at once.
          state.carryEndMs = Math.max(onset + WAIT_CARRY_INTO_SPEECH_MS, state.waitStartMs + WAIT_LOOK_MIN_MS);
          setWait(state, 'carried', onset);
          setBrow(state, onset, 0, WAIT_BROW_RELEASE_MS);
          return;
        }
        finishLook(state, s, onset);
        return;
      }
      // A failure, a cancel or an unvoiced reply's end: back to rest.
      if (!state.pending) {
        finishLook(state, s, state.pendingEndMs);
        return;
      }
      if (state.wait === 'look' && s >= state.relaxAtMs) relaxLook(state, state.relaxAtMs);
      return;
    }
    case 'carried':
      if (!state.speaking) endLook(state, Math.max(state.speechStopMs, state.waitStartMs));
      else if (s >= state.carryEndMs) endLook(state, state.carryEndMs);
      return;
    case 'suppressed':
    case 'spent':
      if (!state.pending) setWait(state, 'none', state.pendingEndMs);
      return;
    default:
      return;
  }
}

/** The wait ended at `at`: a look barely begun turns back unseen; any other shows its minimum first. */
function finishLook(state: UpperFaceState, s: number, at: number): void {
  if (at - state.waitStartMs < WAIT_LOOK_CANCEL_MS) {
    cancelLook(state, at);
    return;
  }
  const endAt = Math.max(at, state.waitStartMs + WAIT_LOOK_MIN_MS);
  if (s >= endAt) endLook(state, endAt);
}

function startLook(state: UpperFaceState, at: number): void {
  // One upward-sideways look: its side, size and timing from the activity stream.
  const side = draw(state, ACTIVITY_STREAM) < 0.5 ? -1 : 1;
  state.waitX = side * WAIT_LOOK_ASIDE * (0.85 + 0.15 * draw(state, ACTIVITY_STREAM));
  state.waitY = -WAIT_LOOK_UP * (0.9 + 0.1 * draw(state, ACTIVITY_STREAM));
  state.waitStartMs = at;
  state.relaxAtMs = at + WAIT_LOOK_RELAX_AFTER_MS + WAIT_LOOK_RELAX_SPREAD_MS * draw(state, ACTIVITY_STREAM);
  state.waitCount += 1;
  state.mode = 'wait';
  setWait(state, 'look', at);
  beginShift(state, at, state.waitX, state.waitY, WAIT_LOOK_ENTER_MS);
  setBrow(state, at, WAIT_LOOK_BROW_LIFT, WAIT_LOOK_ENTER_MS);
}

function relaxLook(state: UpperFaceState, at: number): void {
  const rx = restX(state);
  const ry = restY(state);
  setWait(state, 'relaxed', at);
  beginShift(
    state,
    at,
    rx + (state.waitX - rx) * WAIT_LOOK_RELAX_SHARE,
    ry + (state.waitY - ry) * WAIT_LOOK_RELAX_SHARE,
    WAIT_LOOK_RELAX_MS,
  );
  setBrow(state, at, WAIT_LOOK_BROW_LIFT * WAIT_LOOK_RELAX_SHARE, WAIT_LOOK_RELAX_MS);
}

function closeWait(state: UpperFaceState, at: number): void {
  state.waitEndMs = at;
  state.turnBreak = false;
  state.heardSinceLook = false;
  setWait(state, state.pending ? 'spent' : 'none', at);
  state.phaseSeen = true;
}

function endLook(state: UpperFaceState, at: number): void {
  closeWait(state, at);
  // The conversation's gaze takes the eyes back with a jump.
  contactFrom(state, at, false);
  setBrow(state, at, 0, WAIT_BROW_RELEASE_MS);
}

function cancelLook(state: UpperFaceState, at: number): void {
  closeWait(state, at);
  // Back the way it came, over the time it took to get there: a few hundredths of a unit, unseen.
  const back = Math.max(UPPER_FACE_STEP_MS, at - state.waitStartMs);
  state.mode = 'contact';
  beginShift(state, at, restX(state), restY(state), back);
  setBrow(state, at, 0, back);
  state.moodAppliedX = state.moodX;
  state.moodAppliedY = state.moodY;
  state.contactSinceMs = at;
  state.holdEndMs = at + drawSkewedMs(state, GAZE_STREAM, contactRange(state));
}

function browAt(state: UpperFaceState, t: number): number {
  const p = moveProgress(t - state.browStartMs, state.browMs);
  return p >= 1 ? state.browTo : state.browFrom + (state.browTo - state.browFrom) * p;
}

function setBrow(state: UpperFaceState, at: number, to: number, durationMs: number): void {
  state.browFrom = browAt(state, at);
  state.browTo = to;
  state.browStartMs = at;
  state.browMs = durationMs;
}

// ---------------------------------------------------------------------------
// The eyes

function gazePhase(state: UpperFaceState): UpperFaceGazePhase {
  return state.profile.gazeStyle === 'darting'
    ? UPPER_FACE_DARTING_PHASES[state.phase]
    : UPPER_FACE_GAZE_PHASES[state.phase];
}

function contactRange(state: UpperFaceState): UpperFaceSkewedRange {
  return state.profile.gazeStyle === 'darting' ? DARTING_CONTACT_RANGES[state.phase] : CONTACT_RANGES[state.phase];
}

/** Where the eyes rest on the viewer in this phase, with the phase's share of the mood's gaze tendency. */
function restX(state: UpperFaceState): number {
  return clampUnit(state.moodX * UPPER_FACE_GAZE_PHASES[state.phase].moodShare);
}

function restY(state: UpperFaceState): number {
  const gaze = UPPER_FACE_GAZE_PHASES[state.phase];
  return clampUnit(gaze.contactY + state.moodY * gaze.moodShare);
}

/** Starts a move from wherever the eyes are at `at`: a jump, or an eased move over `easedMs`. */
function beginShift(state: UpperFaceState, at: number, x: number, y: number, easedMs: number): void {
  state.queuedAtMs = Number.NaN;
  const toX = clampUnit(x);
  const toY = clampUnit(y);
  // Already on its way there (or there): the move under way goes on.
  if (Math.abs(toX - state.toX) < 1e-9 && Math.abs(toY - state.toY) < 1e-9) return;
  const p = moveProgress(at - state.shiftStartMs, state.shiftMs);
  const fromX = p >= 1 ? state.toX : state.fromX + (state.toX - state.fromX) * p;
  const fromY = p >= 1 ? state.toY : state.fromY + (state.toY - state.fromY) * p;
  const size = Math.hypot(toX - fromX, toY - fromY);
  const eased = easedMs > 0;
  state.fromX = fromX;
  state.fromY = fromY;
  state.toX = toX;
  state.toY = toY;
  state.shiftStartMs = at;
  state.shiftMs = eased ? easedMs : saccadeDurationMs(size);
  state.shiftSize = size;
  state.shiftCount += 1;
  state.observer?.shift(at, state.shiftMs, fromX, fromY, toX, toY, eased);
}

/**
 * A jump to `(x, y)` from `at`, no sooner than {@link SACCADE_SPACING_MS}
 * after the last move started: an earlier target waits, and a later one
 * replaces it. Returns when the jump starts.
 */
function shiftTo(state: UpperFaceState, at: number, x: number, y: number): number {
  const startAt = Math.max(at, state.shiftStartMs + SACCADE_SPACING_MS);
  if (startAt > at) {
    state.queuedAtMs = startAt;
    state.queuedX = clampUnit(x);
    state.queuedY = clampUnit(y);
    return startAt;
  }
  beginShift(state, at, x, y, 0);
  return at;
}

/**
 * On the viewer for the current phase, from `at`. With `carry`, contact the
 * eyes already hold on the same point counts toward the new hold, so a turn
 * change never stacks a fresh hold on a long one.
 */
function contactFrom(state: UpperFaceState, at: number, carry: boolean): void {
  const rx = restX(state);
  const ry = restY(state);
  const held =
    carry &&
    state.mode === 'contact' &&
    !(state.queuedAtMs >= 0) &&
    Math.hypot(state.toX - rx, state.toY - ry) < CONTACT_SAME_POINT;
  state.mode = 'contact';
  const startAt = shiftTo(state, at, rx, ry);
  state.moodAppliedX = state.moodX;
  state.moodAppliedY = state.moodY;
  if (!held) state.contactSinceMs = startAt;
  const hold = drawSkewedMs(state, GAZE_STREAM, contactRange(state));
  state.holdEndMs = Math.max(startAt + CONTACT_AFTER_TURN_MS, state.contactSinceMs + hold);
}

/** The eyes must be back on the viewer by this time, even after a playback speed change. */
function contactDeadline(state: UpperFaceState): number {
  if (state.phase !== 'speaking' || !Number.isFinite(state.speechEndMs)) return Number.POSITIVE_INFINITY;
  return state.speechEndMs - (state.endsTurn ? FINAL_CONTACT_MS : CLIP_TAIL_MS);
}

/** Both spontaneous and cued glances leave room for the jump back. */
function glanceRoomMs(state: UpperFaceState, at: number): number {
  const start = Math.max(at, state.shiftStartMs + SACCADE_SPACING_MS);
  const room = contactDeadline(state) - start;
  if (state.endsTurn && room < SPEAKING_GAZE.awayMaxMs) return 0;
  return room - SACCADE_MAX_MS;
}

/** The longest glance that fits after the spacing delay, or zero if the eyes must stay on the viewer. */
function awayLimitMs(state: UpperFaceState, at: number, gaze: UpperFaceGazePhase): number {
  if (at - state.awayStartMs < gaze.minGapMs) return 0;
  const room = glanceRoomMs(state, at);
  return room >= Math.max(gaze.awayMinMs, SACCADE_SPACING_MS) ? Math.min(room, gaze.awayMaxMs) : 0;
}

/** A gap between clips in one reply does not move the eyes. */
function speakingFixationEnd(state: UpperFaceState): number {
  return Math.max(state.speechRunStartMs, state.shiftStartMs) + SPEAKING_GAZE.contactMaxMs;
}

function shiftWithinContact(state: UpperFaceState, at: number): void {
  const x = restX(state);
  const side = state.toX > x ? -1 : 1;
  const offset = REST_MOVE_MIN + (CONTACT_SAME_POINT - REST_MOVE_MIN) * draw(state, GAZE_STREAM);
  shiftTo(state, at, x + side * offset, restY(state));
}

/** Retry at the next opportunity without fixing on one point across a run of short clips. */
function retryAway(state: UpperFaceState, at: number, gaze: UpperFaceGazePhase): void {
  if (at - state.awayStartMs < gaze.minGapMs) {
    // A fractional gap can round back to the current time. Always advance the retry.
    const gapOpens = state.awayStartMs + gaze.minGapMs;
    state.holdEndMs = gapOpens > at ? gapOpens : at + UPPER_FACE_STEP_MS;
    return;
  }
  // On a grid-aligned clip boundary the next frame supplies the new clip's length.
  state.holdEndMs = state.speechEndMs > at ? state.speechEndMs : at + UPPER_FACE_STEP_MS;
  if (state.phase === 'speaking' && state.holdEndMs >= speakingFixationEnd(state)) {
    // Even the shortest glance cannot fit. Shift slightly while keeping eye contact.
    shiftWithinContact(state, at);
  }
}

function startAway(state: UpperFaceState, at: number, gaze: UpperFaceGazePhase, limitMs: number): void {
  const durationMs = gaze.awayMinMs + (limitMs - gaze.awayMinMs) * draw(state, GAZE_STREAM);
  const amp = gaze.ampMin + (gaze.ampMax - gaze.ampMin) * draw(state, GAZE_STREAM);
  let dx: number;
  let dy: number;
  if (gaze.lateralOnly) {
    dx = (draw(state, GAZE_STREAM) < 0.5 ? -1 : 1) * amp;
    dy = (draw(state, GAZE_STREAM) * 2 - 1) * LATERAL_JITTER;
  } else {
    // Horizontal and vertical looks twice as often as each diagonal ().
    const pick = draw(state, GAZE_STREAM) * 12;
    const up = amp * VERTICAL_AWAY_SHARE;
    const d = amp * Math.SQRT1_2;
    const dUp = d * VERTICAL_AWAY_SHARE;
    if (pick < 2) {
      dx = amp;
      dy = 0;
    } else if (pick < 4) {
      dx = -amp;
      dy = 0;
    } else if (pick < 6) {
      dx = 0;
      dy = -up;
    } else if (pick < 8) {
      dx = 0;
      dy = up;
    } else if (pick < 9) {
      dx = d;
      dy = -dUp;
    } else if (pick < 10) {
      dx = -d;
      dy = -dUp;
    } else if (pick < 11) {
      dx = d;
      dy = dUp;
    } else {
      dx = -d;
      dy = dUp;
    }
  }
  state.mode = 'away';
  const startAt = shiftTo(state, at, restX(state) + dx, restY(state) + dy);
  state.awayStartMs = startAt;
  state.holdEndMs = startAt + durationMs;
}

function stepGaze(state: UpperFaceState, s: number): void {
  // A queued jump may no longer fit if playback sped up while it waited.
  if (state.queuedAtMs <= s) {
    const aside = state.mode === 'away' || state.mode === 'glance';
    if (aside && glanceRoomMs(state, state.queuedAtMs) < SACCADE_SPACING_MS) {
      contactFrom(state, state.queuedAtMs, false);
    } else {
      beginShift(state, state.queuedAtMs, state.queuedX, state.queuedY, 0);
    }
  }
  const newBoundary = state.boundaryAtMs > state.boundarySeenMs;
  state.boundarySeenMs = state.boundaryAtMs;
  const glanceEdge = state.glanceAtMs > state.glanceSeenMs;
  state.glanceSeenMs = state.glanceAtMs;
  if (state.mode === 'wait') {
    // The waiting look holds the eyes; the conversation takes them when it ends.
    state.phaseSeen = true;
    return;
  }
  if (glanceEdge) {
    if (state.glanceX !== 0 && glanceRoomMs(state, state.glanceAtMs) >= SACCADE_SPACING_MS) {
      // The smirk's one side glance: a jump out, held, and a jump back.
      state.mode = 'glance';
      state.phaseSeen = true;
      shiftTo(state, state.glanceAtMs, state.glanceX, restY(state));
      return;
    }
    if (state.mode === 'glance') {
      state.phaseSeen = true;
      contactFrom(state, state.glanceAtMs, false);
      return;
    }
  }
  if (!state.phaseSeen) {
    state.phaseSeen = true;
    contactFrom(state, state.phaseSinceMs, true);
    return;
  }
  if (state.mode === 'away' || state.mode === 'glance') {
    // A smirk can span a long line. Return once, even if the cue is still showing.
    const hold = state.mode === 'away' ? state.holdEndMs : state.speaking ? speakingFixationEnd(state) : Infinity;
    const end = Math.min(hold, contactDeadline(state) - SACCADE_MAX_MS);
    if (s >= end) contactFrom(state, Math.max(s - UPPER_FACE_STEP_MS, end), false);
    return;
  }
  if (state.wait === 'armed') return;
  const gaze = gazePhase(state);
  // On the viewer. A new mood tendency moves the resting point by a jump of its own.
  const share = UPPER_FACE_GAZE_PHASES[state.phase].moodShare;
  if (Math.hypot((state.moodX - state.moodAppliedX) * share, (state.moodY - state.moodAppliedY) * share) >= REST_MOVE_MIN) {
    state.moodAppliedX = state.moodX;
    state.moodAppliedY = state.moodY;
    shiftTo(state, s, restX(state), restY(state));
  }
  // While speaking, a phrase break may take the look aside early.
  if (newBoundary && state.phase === 'speaking') {
    const limit = awayLimitMs(state, state.boundaryAtMs, gaze);
    if (limit > 0 && draw(state, GAZE_STREAM) < PHRASE_BREAK_AWAY_CHANCE) {
      startAway(state, state.boundaryAtMs, gaze, limit);
      return;
    }
  }
  if (s < state.holdEndMs) {
    // A fresh turn hold can straddle the deadline, including in a brief gap between clips.
    const inReply = state.speaking || (state.phase === 'idle' && s - state.speechStopMs < TURN_BREAK_GAP_MS);
    const deadline = speakingFixationEnd(state);
    if (inReply && s >= deadline) shiftWithinContact(state, deadline);
    return;
  }
  const at = state.holdEndMs;
  const limit = awayLimitMs(state, at, gaze);
  if (limit > 0) startAway(state, at, gaze, limit);
  else retryAway(state, at, gaze);
}

// ---------------------------------------------------------------------------
// Blinks

/** The next ordinary blink, drawn from `from`, never before `floor`. */
function planBlink(state: UpperFaceState, from: number, floor: number): void {
  const range = state.profile.blinkRanges[state.phase];
  const due = Math.max(from + drawSkewedMs(state, BLINK_STREAM, range), floor);
  state.planFromMs = from;
  state.blinkDueMs = due;
  state.windowStartMs = Math.max(from + BLINK_MIN_INTERVAL_MS, due - BLINK_EVENT_WINDOW_MS, floor);
}

function startBlink(state: UpperFaceState, at: number, reason: UpperFaceBlinkReason): void {
  state.blinkStartMs = at;
  state.blinkMs = state.profile.blinkMs;
  state.blinkReason = reason;
  state.blinkCount += 1;
  state.stressHoldAtMs = Number.NaN;
  state.windowStartMs = Number.POSITIVE_INFINITY;
  state.blinkDueMs = Number.POSITIVE_INFINITY;
  state.observer?.blink(at, reason);
  if (
    reason !== 'double' &&
    reason !== 'switch' &&
    state.profile.doubleChance > 0 &&
    draw(state, BLINK_STREAM) < state.profile.doubleChance
  ) {
    // The next ordinary interval starts from the second closure.
    state.doubleAtMs = at + state.blinkMs + DOUBLE_BLINK_GAP_MS;
    return;
  }
  planBlink(state, at, at);
}

function stepBlink(state: UpperFaceState, s: number): void {
  if (Number.isFinite(state.doubleAtMs)) {
    if (s >= state.doubleAtMs) {
      const at = state.doubleAtMs;
      state.doubleAtMs = Number.NaN;
      startBlink(state, at, 'double');
    }
    return;
  }
  if (Number.isFinite(state.stressHoldAtMs)) {
    // Waiting for a loud open syllable to pass, at most BLINK_STRESS_WAIT_MS.
    const until = state.stressHoldAtMs + BLINK_STRESS_WAIT_MS;
    if (!state.stressed) startBlink(state, s, state.stressHoldReason);
    else if (s >= until) startBlink(state, until, state.stressHoldReason);
    return;
  }
  const w0 = Math.max(state.windowStartMs, state.holdOpenUntilMs);
  if (s < w0) return;
  // The first phrase break, large gaze shift or turn change in the window takes the blink.
  let at = Number.NaN;
  let reason: UpperFaceBlinkReason = 'ordinary';
  if (state.boundaryAtMs >= w0 && state.boundaryAtMs <= s) {
    at = state.boundaryAtMs;
    reason = 'boundary';
  }
  if (
    state.shiftSize >= LARGE_GAZE_SHIFT &&
    state.shiftStartMs >= w0 &&
    state.shiftStartMs <= s &&
    !(state.shiftStartMs >= at)
  ) {
    at = state.shiftStartMs;
    reason = 'gaze';
  }
  if (state.turnAtMs >= w0 && state.turnAtMs <= s && !(state.turnAtMs >= at)) {
    at = state.turnAtMs;
    reason = 'turn';
  }
  if (Number.isNaN(at)) {
    const due = Math.max(state.blinkDueMs, state.holdOpenUntilMs);
    if (s < due) return;
    at = due;
  }
  if (state.stressed) {
    state.stressHoldAtMs = at;
    state.stressHoldReason = reason;
    return;
  }
  startBlink(state, at, reason);
}
