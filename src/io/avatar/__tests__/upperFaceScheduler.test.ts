import { describe, expect, it } from 'vitest';
import {
  acquireUpperFaceStage,
  BLINK_CLOSE_SHARE,
  BLINK_CLOSED_SHARE,
  BLINK_MAX_INTERVAL_MS,
  BLINK_MIN_INTERVAL_MS,
  BLINK_OPEN_SHARE,
  BLINK_PHASE_FACTOR,
  blinkClosureAt,
  CLIP_TAIL_MS,
  CONTACT_AFTER_TURN_MS,
  createUpperFaceFrame,
  createUpperFaceInput,
  createUpperFaceState,
  DOUBLE_BLINK_GAP_MS,
  FINAL_CONTACT_MS,
  mediaSpeechRemainingMs,
  newUpperFaceSessionSeed,
  releaseUpperFaceStage,
  requestUpperFaceBlink,
  SACCADE_MAX_MS,
  SACCADE_MIN_MS,
  SACCADE_SPACING_MS,
  saccadeDurationMs,
  SPEAKING_AWAY_MAX,
  stepUpperFace,
  UPPER_FACE_DARTING_PHASES,
  UPPER_FACE_GAZE_PHASES,
  UPPER_FACE_MAX_GAP_MS,
  UPPER_FACE_MOOD_PROFILES,
  UPPER_FACE_STEP_MS,
  upperFaceSeed,
  WAIT_CARRY_INTO_SPEECH_MS,
  WAIT_LOOK_ASIDE,
  WAIT_LOOK_BROW_LIFT,
  WAIT_LOOK_CANCEL_MS,
  WAIT_LOOK_DELAY_MS,
  WAIT_LOOK_DELAY_SPREAD_MS,
  WAIT_LOOK_ENTER_MS,
  WAIT_LOOK_MIN_MS,
  WAIT_LOOK_RELAX_AFTER_MS,
  WAIT_LOOK_RELAX_MS,
  WAIT_LOOK_RELAX_SPREAD_MS,
  WAIT_LOOK_UP,
  MAX_BROW_LIFT_FACE_RATIO,
  MAX_EYE_GAZE_X_RATIO,
  MAX_EYE_GAZE_Y_RATIO,
  type UpperFaceInput,
  type UpperFaceMoodProfile,
  type UpperFaceObserver,
  type UpperFaceState,
} from '../upperFaceScheduler.js';

/**
 * Pure seeded upper-face scheduler unit tests covering clock clamping, blink
 * curves, saccades, gaze phases, smirk side-glance, and waiting look rules.
 */

const PORTRAIT = '/api/v1/companions/c-1/portrait.png';
const SEED = upperFaceSeed(PORTRAIT, 0, 7660);
const SECOND_SEED = upperFaceSeed(PORTRAIT, 0, 7661);
const PROFILES = UPPER_FACE_MOOD_PROFILES;
const NEUTRAL_BLINK_MS = PROFILES.neutral.blinkMs;

const BASE: Readonly<UpperFaceInput> = createUpperFaceInput();

type Timeline = (t: number) => Partial<UpperFaceInput>;

interface BlinkEvent {
  readonly at: number;
  readonly reason: string;
}

interface ShiftEvent {
  readonly at: number;
  readonly ms: number;
  readonly fromX: number;
  readonly fromY: number;
  readonly x: number;
  readonly y: number;
  readonly eased: boolean;
}

interface Sample {
  readonly blink: number;
  readonly gazeX: number;
  readonly gazeY: number;
  readonly browLift: number;
  readonly glance: number;
}

interface Recorded {
  readonly blinks: BlinkEvent[];
  readonly shifts: ShiftEvent[];
  readonly waits: string[];
  /** Outputs at every frame time that is a whole multiple of 100 ms. */
  readonly samples: Map<number, Sample>;
  /** Every frame's output, when asked for. */
  readonly frames: Array<{ t: number } & Sample>;
  readonly state: UpperFaceState;
}

/** An observer that keeps every event the scheduler reports, with the exact time it was scheduled for. */
function observe(): { observer: UpperFaceObserver; blinks: BlinkEvent[]; shifts: ShiftEvent[]; waits: string[] } {
  const blinks: BlinkEvent[] = [];
  const shifts: ShiftEvent[] = [];
  const waits: string[] = [];
  return {
    blinks,
    shifts,
    waits,
    observer: {
      blink: (at, reason) => blinks.push({ at, reason }),
      shift: (at, ms, fromX, fromY, x, y, eased) => shifts.push({ at, ms, fromX, fromY, x, y, eased }),
      wait: (stage) => waits.push(stage),
    },
  };
}

interface RecordOptions {
  keepFrames?: boolean;
  fromMs?: number;
  state?: UpperFaceState;
  onFrame?: (t: number, state: UpperFaceState) => void;
}

/** Steps one face at `hz` up to `untilMs` (frame times `k * 1000 / hz`) and records what it scheduled. */
function record(seed: number, hz: number, untilMs: number, timeline: Timeline, opts: RecordOptions = {}): Recorded {
  const log = observe();
  const state = opts.state ?? createUpperFaceState(seed);
  state.observer = log.observer;
  const input = createUpperFaceInput();
  const out = createUpperFaceFrame();
  const samples = new Map<number, Sample>();
  const frames: Array<{ t: number } & Sample> = [];
  const first = Math.round(((opts.fromMs ?? 0) * hz) / 1000);
  const last = Math.round((untilMs * hz) / 1000);
  for (let k = first; k <= last; k += 1) {
    const t = (k * 1000) / hz;
    Object.assign(input, BASE, timeline(t));
    stepUpperFace(state, input, t, out);
    const sample = { blink: out.blink, gazeX: out.gazeX, gazeY: out.gazeY, browLift: out.browLift, glance: out.glance };
    if (Number.isInteger(t) && t % 100 === 0) samples.set(t, sample);
    if (opts.keepFrames) frames.push({ t, ...sample });
    opts.onFrame?.(t, state);
  }
  state.observer = null;
  return { blinks: log.blinks, shifts: log.shifts, waits: log.waits, samples, frames, state };
}

const idle: Timeline = () => ({ activity: 'idle' });
const thinking: Timeline = () => ({ activity: 'thinking' });

function mean(values: readonly number[]): number {
  return values.reduce((s, v) => s + v, 0) / values.length;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function sd(values: readonly number[]): number {
  const m = mean(values);
  return Math.sqrt(values.reduce((s, v) => s + (v - m) * (v - m), 0) / values.length);
}

function gaps(times: readonly number[]): number[] {
  return times.slice(1).map((t, i) => t - times[i]!);
}

interface SpeechOptions {
  /** A real pause of 200 ms every this long (0: none). */
  readonly pauseEveryMs?: number;
  /** The clip is the turn's last (the host knows it). */
  readonly endsTurn?: boolean;
  /** The voice is heard (false: text mouthed while it streams). */
  readonly audible?: boolean;
}

/**
 * Speech from `startMs` to `endMs` (whole multiples of 100 ms, so every frame rate sees the
 * switch at the same time). The clip reports its end 3 ms after the switch, off the scheduler's
 * 5 ms grid, so no decision sits on a tie.
 */
function speech(startMs: number, endMs: number, opts: SpeechOptions = {}): Timeline {
  const pauseEvery = opts.pauseEveryMs ?? 2000;
  return (t) => {
    if (t < startMs || t >= endMs) return { activity: 'idle' };
    const into = t - startMs;
    const inPause = pauseEvery > 0 && into >= 600 && into % pauseEvery >= pauseEvery - 200;
    return {
      activity: 'speaking',
      speaking: true,
      audible: opts.audible ?? true,
      speechRemainingMs: endMs + 3 - t,
      speechEndsTurn: opts.endsTurn ?? true,
      speechPause: inPause,
    };
  };
}

/** Idle, then a reply pending from 1 s for `waitMs` (the chat's thinking), then `after`. */
function pendingFor(waitMs: number, after: Timeline = idle): Timeline {
  return (t) => (t < 1000 ? { activity: 'idle' } : t < 1000 + waitMs ? { activity: 'thinking' } : after(t));
}

/** Check every hold, including the opening pose and the last jump's target. */
function expectHeldBetweenMoves(r: Recorded): number {
  const first = r.shifts[0];
  if (!first) return 0;
  let held = 0;
  let next = 0;
  for (const f of r.frames) {
    while (next < r.shifts.length && r.shifts[next]!.at <= f.t) next += 1;
    const last = r.shifts[next - 1];
    if (last && f.t <= last.at + last.ms) continue;
    expect(f.gazeX).toBe(last?.x ?? first.fromX);
    expect(f.gazeY).toBe(last?.y ?? first.fromY);
    held += 1;
  }
  return held;
}

describe('the blink curve (build note 2)', () => {
  it('closes over the first 31% of a blink, accelerating, holds it shut for 8% and opens over the rest with a slower tail', () => {
    expect(BLINK_CLOSE_SHARE + BLINK_CLOSED_SHARE + BLINK_OPEN_SHARE).toBeCloseTo(1, 12);
    // Build note 2's own numbers at its 260 ms length.
    expect(260 * BLINK_CLOSE_SHARE).toBeCloseTo(80, 9);
    expect(260 * BLINK_CLOSED_SHARE).toBeCloseTo(20, 9);
    expect(260 * BLINK_OPEN_SHARE).toBeCloseTo(160, 9);
    for (const ms of [130, 160, 260, 320, 380]) {
      const close = ms * BLINK_CLOSE_SHARE;
      const closedEnd = close + ms * BLINK_CLOSED_SHARE;
      for (const outside of [-1, 0, Number.NaN, ms, ms + 1, Number.POSITIVE_INFINITY]) {
        expect(blinkClosureAt(outside, ms)).toBe(0);
      }
      // Accelerating: less than half closed at half the closing time, and faster at its end.
      expect(blinkClosureAt(close / 2, ms)).toBeLessThan(0.5);
      expect(blinkClosureAt(close, ms)).toBe(1);
      expect(blinkClosureAt((close + closedEnd) / 2, ms)).toBe(1);
      // Integer ticks include the exact end even when ms / 520 is a repeating fraction.
      const samples = Array.from({ length: 521 }, (_, i) => {
        const t = (i * ms) / 520;
        return { t, closure: blinkClosureAt(t, ms) };
      });
      for (let i = 1; i < samples.length; i += 1) {
        const { t, closure } = samples[i]!;
        expect(Number.isFinite(closure)).toBe(true);
        if (t < close) expect(closure).toBeGreaterThanOrEqual(samples[i - 1]!.closure);
        else if (t <= closedEnd) expect(closure).toBe(1);
        else expect(closure).toBeLessThanOrEqual(samples[i - 1]!.closure);
      }
      const firstAt = (from: number, to: number, pass: (v: number) => boolean) => {
        const match = samples.find(({ t, closure }) => t >= from && t <= to && pass(closure));
        if (!match) throw new Error(`Blink of ${ms} ms missed the threshold between ${from} and ${to} ms`);
        return match.t;
      };
      // The open takes longer than the close: 10% to 90% closed against 90% back to 10%.
      const closing = firstAt(0, closedEnd, (v) => v >= 0.9) - firstAt(0, closedEnd, (v) => v >= 0.1);
      const opening = firstAt(closedEnd, ms, (v) => v <= 0.1) - firstAt(closedEnd, ms, (v) => v <= 0.9);
      expect(opening).toBeGreaterThan(closing * 1.5);
      // A slow tail: the last tenth of the opening takes longer than the first tenth.
      expect(firstAt(closedEnd, ms, (v) => v <= 1e-6) - firstAt(closedEnd, ms, (v) => v <= 0.1)).toBeGreaterThan(
        firstAt(closedEnd, ms, (v) => v <= 0.9) - closedEnd,
      );
    }
  });

  it('writes the curve straight to the lids: no smoothing lag in a 60 Hz run', () => {
    const r = record(SEED, 60, 30_000, idle, { keepFrames: true });
    expect(r.blinks.length).toBeGreaterThan(4);
    for (const blink of r.blinks.filter((b) => b.at + NEUTRAL_BLINK_MS <= 30_000)) {
      const during = r.frames.filter((f) => f.t >= blink.at && f.t < blink.at + NEUTRAL_BLINK_MS);
      for (const f of during) {
        const curve = blinkClosureAt(f.t - blink.at, NEUTRAL_BLINK_MS);
        // A frame within one 5 ms decision step of the start may show the lids a moment late
        // (closure under 0.011); the old 18 ms smoothing lagged by up to 0.25. A frame that
        // steps over the closed moment draws it closed.
        if (f.t - blink.at < UPPER_FACE_STEP_MS) expect(Math.abs(f.blink - curve)).toBeLessThan(0.011);
        else expect(f.blink === curve || f.blink === 1).toBe(true);
      }
    }
  });

  it('draws every blink fully closed at least once, at 30, 60 and 120 Hz', () => {
    // Failing input (the cold review): a 20 ms closed moment and a 33 ms frame step missed it two blinks in five.
    for (const profile of [PROFILES.neutral, PROFILES.nervous] as const) {
      for (const hz of [30, 60, 120]) {
        const r = record(SEED, hz, 5 * 60_000, () => ({ activity: 'idle', profile }), { keepFrames: true });
        const whole = r.blinks.filter((b) => b.at + profile.blinkMs <= 5 * 60_000);
        expect(whole.length).toBeGreaterThan(20);
        for (const blink of whole) {
          const during = r.frames.filter((f) => f.t >= blink.at && f.t < blink.at + profile.blinkMs);
          expect(Math.max(...during.map((f) => f.blink)), `${hz} Hz blink at ${blink.at}`).toBe(1);
        }
      }
    }
  });
});

describe('blink timing (build note 3 on the tone table)', () => {
  /** The table's mean gap between closures at rest; the nervous mood's counts its doubles. */
  function tableGap(profile: UpperFaceMoodProfile): number {
    return profile === PROFILES.nervous ? 1600 : profile.blinkMeanMs;
  }

  it('paces blinks by the mood, a little faster while speaking, on a skewed and irregular spread', () => {
    expect(PROFILES.neutral.blinkMeanMs).toBe(3800);
    expect(PROFILES.languid.blinkMeanMs).toBe(4500);
    expect(PROFILES.heavy.blinkMeanMs).toBe(3500);
    expect(PROFILES.intense.blinkMeanMs).toBe(7000);
    expect(BLINK_PHASE_FACTOR.speaking).toBeCloseTo(3000 / 3500, 12);
    expect(BLINK_PHASE_FACTOR.listening).toBeCloseTo(3300 / 3500, 12);
    const profiles = [PROFILES.neutral, PROFILES.languid, PROFILES.heavy, PROFILES.nervous, PROFILES.intense];
    for (const profile of profiles) {
      for (const phase of ['idle', 'speaking'] as const) {
        const timeline: Timeline =
          phase === 'idle'
            ? () => ({ activity: 'idle', profile })
            : (t) => ({ ...speech(0, 40 * 60_000, { pauseEveryMs: 0 })(t), profile });
        const r = record(SEED, 60, 20 * 60_000, timeline);
        const label = `${profile.blinkMeanMs} ms ${phase}`;
        const all = gaps(r.blinks.map((b) => b.at));
        const target = tableGap(profile) * BLINK_PHASE_FACTOR[phase];
        expect(all.length, label).toBeGreaterThan(100);
        expect(Math.abs(mean(all) - target) / target, label).toBeLessThan(0.12);
        // Ordinary gaps (the planned second closures left out): from 1 s, skewed, irregular.
        const ordinary = r.blinks
          .map((b, i) => (i > 0 && b.reason !== 'double' && r.blinks[i - 1]!.reason !== 'double' ? b.at - r.blinks[i - 1]!.at : Number.NaN))
          .filter((g) => Number.isFinite(g));
        expect(Math.min(...ordinary), label).toBeGreaterThanOrEqual(BLINK_MIN_INTERVAL_MS - 1e-9);
        const longest = Math.max(BLINK_MAX_INTERVAL_MS, profile.blinkMeanMs * BLINK_PHASE_FACTOR[phase] * 1.6);
        expect(Math.max(...ordinary), label).toBeLessThanOrEqual(longest + 1e-9);
        expect(median(ordinary), label).toBeLessThan(mean(ordinary));
        expect(sd(ordinary), label).toBeGreaterThan(0.2 * mean(ordinary));
      }
    }
  });

  it("gives each blink its mood's length", () => {
    for (const profile of [PROFILES.neutral, PROFILES.languid, PROFILES.heavy, PROFILES.nervous, PROFILES.intense]) {
      const r = record(SEED, 120, 3 * 60_000, () => ({ activity: 'idle', profile }), { keepFrames: true });
      const alone = r.blinks.filter((b, i) => {
        const next = r.blinks[i + 1];
        return b.at + profile.blinkMs + 40 <= 3 * 60_000 && (!next || next.at > b.at + profile.blinkMs + 40);
      });
      expect(alone.length).toBeGreaterThan(5);
      for (const b of alone) {
        const inside = r.frames.filter((f) => f.t >= b.at + UPPER_FACE_STEP_MS && f.t < b.at + profile.blinkMs - 1);
        const after = r.frames.filter((f) => f.t >= b.at + profile.blinkMs && f.t < b.at + profile.blinkMs + 40);
        expect(inside.every((f) => f.blink > 0)).toBe(true);
        expect(after.every((f) => f.blink === 0)).toBe(true);
      }
    }
  });

  it('doubles only the nervous mood, the second closure 180 ms after the first reopens', () => {
    const calm = record(SEED, 60, 30 * 60_000, () => ({ activity: 'idle', profile: PROFILES.neutral }));
    expect(calm.blinks.filter((b) => b.reason === 'double')).toHaveLength(0);
    const nervous = record(SEED, 60, 30 * 60_000, () => ({ activity: 'idle', profile: PROFILES.nervous }));
    const doubles = nervous.blinks.filter((b) => b.reason === 'double');
    // One blink in six is doubled: a seventh of the closures.
    expect(doubles.length / nervous.blinks.length).toBeGreaterThan(0.09);
    expect(doubles.length / nervous.blinks.length).toBeLessThan(0.2);
    for (let i = 1; i < nervous.blinks.length; i += 1) {
      if (nervous.blinks[i]!.reason !== 'double') continue;
      expect(nervous.blinks[i]!.at - nervous.blinks[i - 1]!.at).toBeCloseTo(
        PROFILES.nervous.blinkMs + DOUBLE_BLINK_GAP_MS,
        9,
      );
      // Never a third closure in a row.
      const next = nervous.blinks[i + 1];
      expect(next === undefined || next.at - nervous.blinks[i]!.at >= BLINK_MIN_INTERVAL_MS - 1e-9).toBe(true);
    }
  });

  it('holds the eyes open for the first 1.2 s of surprise', () => {
    for (const seed of [SEED, SECOND_SEED, upperFaceSeed(PORTRAIT, 1, 7660)]) {
      const r = record(seed, 60, 40_000, (t) => ({
        activity: 'idle',
        profile: t >= 10_000 ? PROFILES.surprised : PROFILES.neutral,
      }));
      expect(r.blinks.filter((b) => b.at >= 10_000 && b.at < 11_200)).toHaveLength(0);
      // Then the eyes blink at the ordinary pace again.
      expect(r.blinks.filter((b) => b.at >= 11_200).length).toBeGreaterThan(4);
    }
  });

  it('cancels a second nervous closure or a blink waiting for a loud syllable when surprise starts', () => {
    const nervous = record(0, 60, 1800, () => ({ profile: PROFILES.nervous }));
    expect(nervous.state.doubleAtMs).toBeGreaterThan(1800);
    expect(nervous.state.doubleAtMs).toBeLessThan(3000);
    const line = speech(0, 10_000, { pauseEveryMs: 0 });
    const first = record(0, 60, 7000, line).blinks[0]!.at;
    const change = Math.ceil(first / 100) * 100;
    const loud = record(0, 60, change, (t) => ({ ...line(t), stressed: true }));
    expect(loud.state.stressHoldAtMs).toBeCloseTo(first, 8);
    for (const { state } of [nervous, loud]) {
      const fromMs = state.clockMs;
      const activity = state.speaking ? line : idle;
      const after = record(0, 60, fromMs + 10_000, (t) => ({
        ...activity(t),
        profile: PROFILES.surprised,
      }), { state, fromMs });
      expect(after.blinks.length).toBeGreaterThan(0);
      expect(after.blinks[0]!.at).toBeGreaterThanOrEqual(fromMs + PROFILES.surprised.holdOpenMs);
    }
  });

  it('never repeats the old fixed 16.2 s cycle', () => {
    const r = record(SEED, 60, 10 * 60_000, idle);
    const OLD_PHASES_MS = [3200, 7900, 11300, 11590, 15600];
    const onOldPhase = r.blinks.filter((b) => {
      const phase = ((b.at % 16200) + 16200) % 16200;
      return OLD_PHASES_MS.some((c) => Math.abs(phase - c) < 120);
    }).length;
    // By chance about 7% land within 120 ms of an old phase; the old loop put every blink there.
    expect(onOldPhase / r.blinks.length).toBeLessThan(0.2);
    const intervals = gaps(r.blinks.map((b) => b.at));
    let samePlaceInCycle = 0;
    for (let i = 0; i + 5 < intervals.length; i += 1) {
      if (Math.abs(intervals[i]! - intervals[i + 5]!) < 25) samePlaceInCycle += 1;
    }
    expect(samePlaceInCycle / (intervals.length - 5)).toBeLessThan(0.1);
  });

  it('lands blinks on real pauses while speaking far more often than chance', () => {
    // 200 ms of pause in every 2 s: one blink in ten would start in one by chance.
    const r = record(SEED, 60, 20 * 60_000, speech(0, 20 * 60_000 + 100));
    const inPause = r.blinks.filter((b) => b.at >= 600 && b.at % 2000 >= 1800).length;
    expect(inPause / r.blinks.length).toBeGreaterThan(0.2);
    expect(r.blinks.some((b) => b.reason === 'boundary')).toBe(true);
    // Without pauses the same speech has no boundary blinks.
    const steady = record(SEED, 60, 5 * 60_000, speech(0, 5 * 60_000 + 100, { pauseEveryMs: 0 }));
    expect(steady.blinks.filter((b) => b.reason === 'boundary')).toHaveLength(0);
  });

  it('lands blinks on the phrase ends of the clip being heard', () => {
    // A clip whose phrases end every 1.3 s (multiples of 0.1 s, so each end falls on a frame).
    const ends = Array.from({ length: 900 }, (_, i) => Math.round((i + 1) * 13) / 10);
    const endTimes = new Set(ends.map((s) => Math.round(s * 1000)));
    const r = record(SEED, 60, 15 * 60_000, (t) => ({
      ...speech(0, 20 * 60_000, { pauseEveryMs: 0 })(t),
      phraseEndsSec: ends,
      clipSec: t / 1000,
    }));
    const onEnds = r.blinks.filter((b) => b.reason === 'boundary');
    expect(onEnds.length / r.blinks.length).toBeGreaterThan(0.2);
    for (const b of onEnds) expect(endTimes.has(Math.round(b.at))).toBe(true);
    // A seek back is no phrase end: nothing it passes again counts twice.
    const seek = record(SEED, 60, 60_000, (t) => ({
      ...speech(0, 120_000, { pauseEveryMs: 0 })(t),
      phraseEndsSec: ends,
      clipSec: t < 30_000 ? t / 1000 : (t - 20_000) / 1000,
    }));
    const boundaryAts = seek.blinks.filter((b) => b.reason === 'boundary').map((b) => b.at);
    for (const at of boundaryAts) {
      const clip = at < 30_000 ? at : at - 20_000;
      expect(endTimes.has(Math.round(clip))).toBe(true);
    }
  });

  it.each([30, 60, 120])('skips unheard phrases on a forward seek and hears the next one at %i Hz', (hz) => {
    const line = speech(0, 12_000, { pauseEveryMs: 0 });
    const ends = [3, 5, 6.5];
    const boundaries: number[] = [];
    const seek = record(0, hz, 2800, (t) => ({
      ...line(t),
      phraseEndsSec: ends,
      clipSec: t < 2200 ? t / 1000 : 6 + (t - 2200) / 1000,
    }), {
      onFrame: (t, state) => {
        if (state.boundaryAtMs === t) boundaries.push(t);
      },
    });
    expect(boundaries).toEqual([2700]);
    expect(seek.blinks.filter((b) => b.reason === 'boundary' && b.at < 2700)).toHaveLength(0);
    expect(seek.state.phraseIndex).toBe(3);
  });

  it('keeps a blink off a loud open syllable for up to 150 ms', () => {
    // A face held on a loud syllable for the whole run: each blink that falls due
    // on it waits 150 ms, so no ordinary blink starts at its drawn time.
    const loud = record(SEED, 60, 60_000, (t) => ({ ...speech(0, 70_000, { pauseEveryMs: 0 })(t), stressed: true }));
    const quiet = record(SEED, 60, 60_000, speech(0, 70_000, { pauseEveryMs: 0 }));
    expect(loud.blinks[0]!.at - quiet.blinks[0]!.at).toBeGreaterThanOrEqual(149);
    expect(loud.blinks[0]!.at - quiet.blinks[0]!.at).toBeLessThanOrEqual(160);
  });
});

describe('a blink a host asks for (build note 3: one request entry point)', () => {
  it('shows an unseen peak even when a permitted frame step passes the entire reopening', () => {
    const state = createUpperFaceState(0);
    const input = { ...BASE, profile: PROFILES.nervous };
    const out = createUpperFaceFrame();
    stepUpperFace(state, input, 0, out);
    expect(requestUpperFaceBlink(state, 'switch', 0)).toBeCloseTo(40);
    expect(stepUpperFace(state, input, 35, out).blink).toBeCloseTo(0.765625);
    expect(stepUpperFace(state, input, 135, out).blink).toBe(1);
    expect(requestUpperFaceBlink(state, 'switch', 135)).toBe(0);
    expect(stepUpperFace(state, input, 150, out).blink).toBe(0);
    expect(requestUpperFaceBlink(state, 'switch', 150)).toBeNull();
  });

  it('answers with the time the lids are fully closed, joins overlapping requests and refuses what no blink can cover', () => {
    const state = createUpperFaceState(SEED);
    const input = createUpperFaceInput();
    const out = createUpperFaceFrame();
    let now = 0;
    const step = (ms: number) => {
      const end = now + ms;
      for (; now < end; now += 1000 / 60) stepUpperFace(state, input, now, out);
      now = end;
      stepUpperFace(state, input, now, out);
    };
    step(500);
    // A moment a second clear of the last closure (the neutral mood plans no second closures).
    while (!(state.clockMs - state.blinkStartMs >= BLINK_MIN_INTERVAL_MS)) step(1000 / 60);
    const before = state.blinkCount;
    const close = NEUTRAL_BLINK_MS * BLINK_CLOSE_SHARE;
    // A layer switch: a full blink at once, and the answer is when the lids are shut.
    expect(requestUpperFaceBlink(state, 'switch', now)).toBeCloseTo(close, 9);
    expect(state.blinkCount).toBe(before + 1);
    expect(state.blinkReason).toBe('switch');
    expect(blinkClosureAt(close, NEUTRAL_BLINK_MS)).toBe(1);
    // A phrase break 10 ms later joins that blink and answers the time still to go.
    expect(requestUpperFaceBlink(state, 'boundary', now + 10)).toBeCloseTo(close - 10, 9);
    // At 49.5 ms the calculated close time has passed, but the screen still shows frame two.
    const start = now;
    step(2000 / 60);
    expect(out.blink).toBeCloseTo(0.46);
    expect(requestUpperFaceBlink(state, 'switch', start + 49.5)).toBeNull();
    step(1000 / 60);
    expect(out.blink).toBe(1);
    expect(requestUpperFaceBlink(state, 'gaze', start + close + 5)).toBe(0);
    expect(state.blinkCount).toBe(before + 1);
    // Reopening: too late to hide a switch, so the host dissolves instead.
    step(40);
    expect(out.blink).toBeLessThan(1);
    expect(requestUpperFaceBlink(state, 'switch', now)).toBeNull();
    // Within a second of the last closure: refused too.
    step(400);
    expect(requestUpperFaceBlink(state, 'switch', now)).toBeNull();
    // A face that draws no frames (paused or hidden) cannot cover a moment.
    expect(requestUpperFaceBlink(state, 'switch', now + 5000)).toBeNull();
    expect(state.blinkCount).toBe(before + 1);

    // A flood of requests every frame for a minute: never two closures within a second.
    const flood = createUpperFaceState(SECOND_SEED);
    const calm = createUpperFaceInput();
    const starts: number[] = [];
    for (let k = 0; k <= 3600; k += 1) {
      const t = (k * 1000) / 60;
      const count = flood.blinkCount;
      stepUpperFace(flood, calm, t, out);
      requestUpperFaceBlink(flood, 'boundary', t);
      requestUpperFaceBlink(flood, 'gaze', t);
      requestUpperFaceBlink(flood, 'switch', t);
      expect(flood.blinkCount - count).toBeLessThanOrEqual(1);
      if (flood.blinkCount !== count) starts.push(flood.blinkStartMs);
    }
    expect(starts.length).toBeGreaterThan(40);
    for (const gap of gaps(starts)) expect(gap).toBeGreaterThanOrEqual(BLINK_MIN_INTERVAL_MS - 1e-9);
  });
});

describe('fast held eye movements (build note 5)', () => {
  it('jumps in 33 to 67 ms, longer for a longer jump, and holds dead still between jumps', () => {
    expect(saccadeDurationMs(0.05)).toBe(SACCADE_MIN_MS);
    expect(saccadeDurationMs(3)).toBe(SACCADE_MAX_MS);
    expect(saccadeDurationMs(0.8)).toBeGreaterThan(saccadeDurationMs(0.4));
    const r = record(SEED, 120, 5 * 60_000, idle, { keepFrames: true });
    expect(r.shifts.length).toBeGreaterThan(80);
    for (const s of r.shifts) {
      expect(s.eased).toBe(false);
      expect(s.ms).toBeGreaterThanOrEqual(SACCADE_MIN_MS);
      expect(s.ms).toBeLessThanOrEqual(SACCADE_MAX_MS);
    }
    expect(expectHeldBetweenMoves(r)).toBeGreaterThan(10_000);
  });

  it('starts two jumps at least 150 ms apart, whatever comes together', () => {
    // Failing inputs (the cold review): the first token 20 ms into the look, a pause 50 ms after
    // a carried look ends, a draft typed during a look away; each made an out-and-back twitch.
    const busy: Timeline = (t) => {
      const cycle = t % 9000;
      if (cycle < 1000) return { activity: Math.floor(t / 700) % 2 === 1 ? 'listening' : 'idle' };
      if (cycle < 1470) return { activity: 'thinking' };
      if (cycle < 3000) return { ...speech(0, 1e9, { pauseEveryMs: 500 })(t), speechRemainingMs: 3003 - cycle };
      if (cycle < 3400) return { activity: 'thinking' };
      if (cycle < 8000) return { ...speech(0, 1e9, { pauseEveryMs: 500 })(t), speechRemainingMs: 8003 - cycle };
      return { activity: Math.floor(t / 300) % 2 === 1 ? 'listening' : 'idle' };
    };
    for (const seed of [SEED, SECOND_SEED, upperFaceSeed(PORTRAIT, 2, 7660)]) {
      const r = record(seed, 60, 3 * 60_000, busy);
      expect(r.shifts.length).toBeGreaterThan(40);
      for (let i = 1; i < r.shifts.length; i += 1) {
        if (r.shifts[i]!.eased) continue;
        expect(r.shifts[i]!.at - r.shifts[i - 1]!.at, `shift ${i}`).toBeGreaterThanOrEqual(SACCADE_SPACING_MS - 1e-9);
      }
    }
  });

  it('chooses horizontal and vertical looks about twice as often as each diagonal', () => {
    const r = record(SEED, 60, 60 * 60_000, idle);
    const away = r.shifts.filter((s) => Math.hypot(s.x, s.y - UPPER_FACE_GAZE_PHASES.idle.contactY) > 0.2);
    let axis = 0;
    let diagonal = 0;
    for (const s of away) {
      if (Math.abs(s.x) > 0.1 && Math.abs(s.y) > 0.1) diagonal += 1;
      else axis += 1;
    }
    expect(away.length).toBeGreaterThan(400);
    // Four axis directions at weight 2 against four diagonals at weight 1.
    expect(axis / diagonal).toBeGreaterThan(1.5);
    expect(axis / diagonal).toBeLessThan(2.7);
    for (const s of r.shifts) {
      expect(Math.abs(s.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(s.y)).toBeLessThanOrEqual(1);
    }
  });

  it("moves to a mood's gaze tendency by a jump, never a glide", () => {
    // Failing input (the cold review): 'thoughtful' at rest, then speech; the eyes glided 0.35
    // over 450 ms, and a mood change glided over 800 ms.
    const thoughtful = { moodGazeX: 0.32, moodGazeY: -0.3 };
    const r = record(
      SEED,
      120,
      14_000,
      (t) => ({ ...thoughtful, ...speech(5000, 11_000, { pauseEveryMs: 0 })(t) }),
      { keepFrames: true },
    );
    // The face opens resting on the tendency, with no move.
    expect(r.frames[0]!.gazeX).toBeCloseTo(0.32, 12);
    expect(r.frames[0]!.gazeY).toBeCloseTo(-0.3, 12);
    // Speech takes a fifth of it: one jump within the spacing of the switch.
    const toSpeaking = r.shifts.find(
      (s) => s.at >= 5000 && Math.abs(s.x - 0.32 * 0.2) < 1e-9 && Math.abs(s.y + 0.3 * 0.2) < 1e-9,
    );
    expect(toSpeaking).toBeDefined();
    expect(toSpeaking!.at).toBeLessThanOrEqual(5000 + SACCADE_SPACING_MS);
    expect(toSpeaking!.eased).toBe(false);
    for (const s of r.shifts) expect(s.ms).toBeLessThanOrEqual(SACCADE_MAX_MS);
    expect(expectHeldBetweenMoves(r)).toBeGreaterThan(1000);

    // A mood change at rest: a jump to the new resting point, then stillness.
    const change = record(
      SEED,
      120,
      12_000,
      (t) => ({ activity: 'idle', ...(t >= 5000 ? thoughtful : {}) }),
      { keepFrames: true },
    );
    const toMood = change.shifts.find((s) => s.at >= 5000 && Math.abs(s.x - 0.32) < 1e-9 && Math.abs(s.y + 0.3) < 1e-9);
    expect(toMood).toBeDefined();
    expect(toMood!.at).toBeLessThanOrEqual(5000 + UPPER_FACE_GAZE_PHASES.idle.awayMaxMs + SACCADE_SPACING_MS);
    expect(toMood!.eased).toBe(false);
    expect(toMood!.ms).toBeLessThanOrEqual(SACCADE_MAX_MS);
    expect(expectHeldBetweenMoves(change)).toBeGreaterThan(1000);
  });

  it('discards the current pose and a queued mood target when the allowed expressions change', () => {
    const before = record(0, 100, 190, (t) => ({
      moodGazeX: t < 100 ? 0 : t < 150 ? 0.22 : 0.03,
    }));
    expect(before.state.queuedAtMs).toBeGreaterThan(200);
    expect(before.state.queuedX).toBe(0.03);
    const after = record(0, 100, 500, (t) => ({ resetGaze: t === 200 }), {
      state: before.state, fromMs: 200, keepFrames: true,
    });
    expect(after.shifts).toHaveLength(0);
    expect(after.frames.every((f) => f.gazeX === 0 && f.gazeY === 0)).toBe(true);
  });

  it('darts in the nervous mood: short holds and small quick looks, still between them', () => {
    // Failing input (the cold review): the nervous darts were page-clock sine waves on the gaze.
    const r = record(SEED, 60, 5 * 60_000, () => ({ activity: 'idle', profile: PROFILES.nervous }), {
      keepFrames: true,
    });
    const darting = UPPER_FACE_DARTING_PHASES.idle;
    const aways = r.shifts.filter((s) => Math.hypot(s.x, s.y) > 0.07);
    expect(aways.length).toBeGreaterThan(100);
    const holds: number[] = [];
    for (const a of aways) {
      expect(Math.abs(a.x)).toBeLessThanOrEqual(darting.ampMax + 1e-9);
      expect(Math.abs(a.y)).toBeLessThanOrEqual(0.06 + 1e-9);
      const back = r.shifts.find((s) => s.at > a.at && s.x === 0 && s.y === 0);
      if (!back) continue;
      // Back after 120 to 320 ms (a jump waits at least 150 ms for the last one).
      expect(back.at - a.at).toBeGreaterThanOrEqual(SACCADE_SPACING_MS - 1e-9);
      expect(back.at - a.at).toBeLessThanOrEqual(darting.awayMaxMs + 1e-9);
      const next = aways.find((s) => s.at > back.at);
      if (next) holds.push(next.at - back.at);
    }
    expect(mean(holds)).toBeLessThan(1500);
    expect(Math.min(...holds)).toBeGreaterThanOrEqual(darting.contactMinMs - 1e-9);
    expect(expectHeldBetweenMoves(r)).toBeGreaterThan(5000);
  });
});

describe('gaze that follows a conversation (build note 6)', () => {
  it('while speaking holds the viewer about 3 s, looks aside 0.4 to 0.9 s, at least 2.5 s apart, and holds the last 2 s of the turn', () => {
    const end = 10 * 60_000;
    const r = record(SEED, 60, end, speech(0, end), {
      onFrame: (_, state) => expect(Number.isFinite(state.holdEndMs)).toBe(true),
    });
    const contactY = UPPER_FACE_GAZE_PHASES.speaking.contactY;
    const aways = r.shifts.filter((s) => Math.abs(s.x) > 0.1);
    expect(aways.length).toBeGreaterThan(20);
    for (let i = 0; i < aways.length; i += 1) {
      const a = aways[i]!;
      expect(Math.abs(a.x)).toBeLessThanOrEqual(SPEAKING_AWAY_MAX + 1e-9);
      // Within 4% of the eye's width.
      expect(Math.abs(a.x) * MAX_EYE_GAZE_X_RATIO).toBeLessThanOrEqual(0.04 + 1e-9);
      const back = r.shifts.find((s) => s.at > a.at && Math.abs(s.x) < 1e-9 && s.y === contactY);
      expect(back).toBeDefined();
      expect(back!.at - a.at).toBeGreaterThanOrEqual(400);
      expect(back!.at - a.at).toBeLessThanOrEqual(900);
      if (i > 0) expect(a.at - aways[i - 1]!.at).toBeGreaterThanOrEqual(2500);
      expect(end + 3 - back!.at).toBeGreaterThanOrEqual(FINAL_CONTACT_MS);
    }
    // Contact spells average about three seconds.
    const contacts: number[] = [];
    for (let i = 1; i < aways.length; i += 1) {
      const back = r.shifts.find((s) => s.at > aways[i - 1]!.at && Math.abs(s.x) < 1e-9)!;
      contacts.push(aways[i]!.at - back.at);
    }
    expect(mean(contacts)).toBeGreaterThan(2000);
    expect(mean(contacts)).toBeLessThan(4500);
    // A good share of the looks aside start on the first moment of a phrase break, where a
    // look that ignored the pauses would land only by chance (never on the exact moment).
    const atBreakStart = aways.filter((a) => a.at >= 600 && a.at % 2000 === 1800).length;
    expect(atBreakStart / aways.length).toBeGreaterThan(0.1);
  });

  it('keeps looking aside through a reply narrated as several clips', () => {
    // Failing input (the cold review): clips of 3 s, 3 s and 12 s, audible throughout. The rule for
    // a turn's last two seconds fired at every clip's end and held the viewer for the rest of the reply.
    const clip = (t: number, endMs: number, last: boolean): Partial<UpperFaceInput> => ({
      activity: 'speaking',
      speaking: true,
      audible: true,
      speechRemainingMs: endMs + 3 - t,
      speechEndsTurn: last,
    });
    const reply: Timeline = (t) =>
      t < 3000 ? clip(t, 3000, false) : t < 6000 ? clip(t, 6000, false) : t < 18_000 ? clip(t, 18_000, true) : idle(t);
    for (const seed of [SEED, SECOND_SEED, upperFaceSeed(PORTRAIT, 1, 7660)]) {
      const r = record(seed, 60, 22_000, reply, {
        onFrame: (_, state) => expect(Number.isFinite(state.holdEndMs)).toBe(true),
      });
      const aways = r.shifts.filter((s) => Math.abs(s.x) > 0.1 && s.at < 18_000);
      expect(aways.some((a) => a.at >= 6000 && a.at <= 18_003 - FINAL_CONTACT_MS - 900)).toBe(true);
      // The last clip's final stretch stays with the viewer.
      expect(aways.filter((a) => a.at > 18_003 - FINAL_CONTACT_MS - 900)).toHaveLength(0);
      // No look aside outlasts the clip it starts in.
      for (const a of aways) {
        const clipEnd = a.at < 3000 ? 3003 : a.at < 6000 ? 6003 : 18_003;
        const back = r.shifts.find((s) => s.at > a.at && Math.abs(s.x) < 1e-9);
        expect(back!.at).toBeLessThanOrEqual(clipEnd);
      }
    }
  });

  it.each([30, 60, 120])('never holds one point for over five visible seconds across short clips at %i Hz', (hz) => {
    // A one-second clip can fit a short glance. A quarter-second clip cannot fit even the shortest one.
    const end = 20_000;
    for (const clipMs of [1000, 250]) {
      for (const offset of [0, 3]) {
        const clipEnd = (t: number) => t - (t % clipMs) + clipMs + offset;
        const reply: Timeline = (t) =>
          t < end
            ? {
                activity: 'speaking',
                speaking: true,
                audible: true,
                speechRemainingMs: clipEnd(t) - t,
                speechEndsTurn: t >= end - clipMs,
              }
            : idle(t);
        for (const seed of [SEED, SECOND_SEED]) {
          const r = record(seed, hz, end, reply);
          // Include the opening hold, every return to the viewer and the tail of the reply.
          const jumps = r.shifts.map((s) => s.at);
          expect(Math.max(...gaps([0, ...jumps, end]))).toBeLessThanOrEqual(5000);
          expect(Math.min(...gaps(jumps))).toBeGreaterThanOrEqual(SACCADE_SPACING_MS);
          const aways = r.shifts.filter((s) => Math.abs(s.x) > 0.1);
          if (clipMs === 1000) {
            expect(aways.length).toBeGreaterThan(2);
          } else {
            expect(aways).toHaveLength(0);
            for (const s of r.shifts) {
              expect(Math.abs(s.x - s.fromX)).toBeGreaterThanOrEqual(0.04);
              expect(Math.abs(s.x)).toBeLessThan(0.08);
            }
          }
          for (const gap of gaps(aways.map((s) => s.at))) expect(gap).toBeGreaterThanOrEqual(2500);
          for (const away of aways) {
            const back = r.shifts.find((s) => s.at > away.at);
            expect(back?.x).toBe(0);
            expect(back!.at - away.at).toBeGreaterThanOrEqual(400);
            expect(back!.at).toBeLessThanOrEqual(clipEnd(away.at) - 200);
            expect(away.at).toBeLessThan(end - clipMs);
          }
        }
      }
    }
  });

  it('counts fixation across twenty one-second clips at 2.5× with 100 ms idle gaps', () => {
    const reply: Timeline = (t) => {
      const into = t % 500;
      if (into >= 400 || t >= 10_000) return idle(t);
      return { activity: 'speaking', speaking: true, audible: true, speechRemainingMs: 400 - into };
    };
    const runs = [30, 60, 120].map((hz) => record(0, hz, 10_000, reply));
    for (const r of runs) {
      expect(r.shifts).toEqual(runs[0]!.shifts);
      const times = r.shifts.map((s) => s.at);
      expect(Math.max(...gaps([0, ...times, 10_000]))).toBeLessThanOrEqual(5000);
      for (const gap of gaps(times)) expect(gap).toBeGreaterThanOrEqual(SACCADE_SPACING_MS);
      for (const move of r.shifts) {
        expect(Math.abs(move.x - move.fromX)).toBeGreaterThanOrEqual(0.04);
        expect(Math.abs(move.x)).toBeLessThan(0.08);
      }
    }
  });

  it.each([30, 60, 120])('brings an active glance back before the shortened clip tail at %i Hz', (hz) => {
    const r = record(0, hz, 3000, (t) => ({
      activity: 'speaking',
      speaking: true,
      audible: true,
      speechRemainingMs: (t < 2600 ? 3600 : 3000) - t,
    }));
    expect(r.shifts).toHaveLength(2);
    const [out, back] = r.shifts as [ShiftEvent, ShiftEvent];
    expect(out.at).toBeLessThan(2600);
    expect(Math.abs(out.x)).toBeGreaterThanOrEqual(0.2);
    expect(back.at - out.at).toBeGreaterThanOrEqual(SACCADE_SPACING_MS);
    expect(back.at + back.ms).toBeLessThanOrEqual(3000 - CLIP_TAIL_MS);
    expect(back.x).toBe(0);
    expect(r.samples.get(2800)!.gazeX).toBe(0);
  });

  it('drops a smirk still waiting for its spacing if faster playback leaves no room for it', () => {
    const r = record(0, 100, 500, (t) => ({
      activity: 'speaking',
      speaking: true,
      audible: true,
      moodGazeX: t >= 100 ? 0.3 : 0,
      glanceX: t >= 150 ? 0.35 : 0,
      speechRemainingMs: (t < 200 ? 1200 : 600) - t,
    }));
    expect(r.shifts.map((s) => s.x)).toEqual([0.3 * UPPER_FACE_GAZE_PHASES.speaking.moodShare]);
    expect(r.samples.get(400)!.glance).toBe(0);
  });

  it('counts the contact already held when speech ends, so a reply never ends in a long stare', () => {
    // Failing input (the cold review): a fresh idle hold of up to 5 s began when speech stopped,
    // on top of the contact held through the reply's last stretch.
    // Listening from the start (holds of 6 s or more), a reply of 2.8 s marked as the turn's last
    // (too short for a look aside), then idle.
    const turn: Timeline = (t) =>
      t < 5000
        ? { activity: 'listening' }
        : t < 7800
          ? { activity: 'speaking', speaking: true, audible: true, speechRemainingMs: 7803 - t, speechEndsTurn: true }
          : { activity: 'idle' };
    for (const seed of [SEED, SECOND_SEED, upperFaceSeed(PORTRAIT, 1, 7660)]) {
      const r = record(seed, 60, 12_000, turn);
      const aways = r.shifts.filter((s) => Math.hypot(s.x, s.y) > 0.2);
      expect(aways.filter((a) => a.at < 7800)).toHaveLength(0);
      // 7.8 s of contact: the first look aside comes 300 ms after the speech ends.
      expect(aways[0]!.at).toBeCloseTo(7800 + CONTACT_AFTER_TURN_MS, 9);
    }
  });

  it('keeps the hold it was in when the person starts typing', () => {
    // Failing input (the cold review): the first typed letter drew a fresh 6 to 10 s listening hold.
    for (const seed of [SEED, SECOND_SEED, upperFaceSeed(PORTRAIT, 1, 7660)]) {
      const alone = record(seed, 60, 8000, idle);
      const typing = record(seed, 60, 8000, (t) => ({ activity: t >= 600 ? 'listening' : 'idle' }));
      expect(typing.shifts[0]!.at).toBe(alone.shifts[0]!.at);
      expect(typing.blinks.filter((b) => b.reason === 'turn')).toHaveLength(0);
    }
  });

  it('takes no turn from a draft: no blink and no jump to the viewer as it fills or clears', () => {
    // Failing input (the cold review): typing the first letter blinked and snapped a look away back.
    const toggles = Array.from({ length: 92 }, (_, i) => (i + 1) * 1300);
    const typing: Timeline = (t) => ({ activity: Math.floor(t / 1300) % 2 === 1 ? 'listening' : 'idle' });
    const r = record(SEED, 60, 120_000, typing);
    expect(r.blinks.filter((b) => b.reason === 'turn')).toHaveLength(0);
    expect(r.shifts.filter((s) => toggles.includes(s.at))).toHaveLength(0);
  });

  it('while listening holds about 8 s and glances away for 0.3 to 0.5 s, a little below the centre', () => {
    const r = record(SEED, 60, 5 * 60_000, () => ({ activity: 'listening' }));
    const listening = UPPER_FACE_GAZE_PHASES.listening;
    expect(listening.contactY).toBeGreaterThan(0);
    const aways = r.shifts.filter((s) => Math.abs(s.x) > 0.05);
    expect(aways.length).toBeGreaterThan(20);
    const spacing: number[] = [];
    for (let i = 0; i < aways.length; i += 1) {
      const back = r.shifts.find((s) => s.at > aways[i]!.at && s.x === 0)!;
      expect(back.y).toBe(listening.contactY);
      expect(back.at - aways[i]!.at).toBeGreaterThanOrEqual(300);
      expect(back.at - aways[i]!.at).toBeLessThanOrEqual(500);
      if (i > 0) spacing.push(aways[i]!.at - aways[i - 1]!.at);
    }
    expect(mean(spacing)).toBeGreaterThan(6000);
    expect(mean(spacing)).toBeLessThan(11_000);
  });

  it('a one-word reply does not flick away and back', () => {
    for (const endsTurn of [true, false]) {
      for (const seed of [SEED, SECOND_SEED, upperFaceSeed(PORTRAIT, 1, 7660)]) {
        // Contact held since the face opened, then a 0.8 s reply.
        const r = record(seed, 60, 6000, (t) => (t < 1100 ? idle(t) : speech(1100, 1900, { endsTurn })(t)));
        expect(r.shifts.filter((s) => s.at >= 1100 && s.at < 1900 && Math.abs(s.x) > 0.05)).toHaveLength(0);
      }
    }
  });

  it('keeps final contact when a smirk starts late or runs into the last two seconds', () => {
    const cue = (end: number): Timeline => (t) => ({
      activity: 'speaking', speaking: true, audible: true, speechEndsTurn: true,
      speechRemainingMs: end - t, glanceX: t >= 500 && t < end - 500 ? 0.35 : 0,
    });
    const short = record(0, 60, 2000, cue(2000));
    expect(short.shifts).toHaveLength(0);
    expect([...short.samples.values()].every((f) => f.glance === 0 && f.gazeX === 0)).toBe(true);
    const long = record(0, 60, 4000, cue(4000));
    expect(long.shifts[0]!.x).toBe(0.35);
    expect(long.shifts[1]!.x).toBe(0);
    expect(long.shifts[1]!.at + long.shifts[1]!.ms).toBeLessThanOrEqual(4000 - FINAL_CONTACT_MS);
    expect(long.samples.get(2000)!).toMatchObject({ glance: 0, gazeX: 0 });
  });

  it('returns from a long spoken smirk within five seconds, once per cue', () => {
    const line = speech(0, 16_000, { pauseEveryMs: 0 });
    const r = record(SEED, 60, 16_000, (t) => ({
      ...line(t),
      glanceX: t >= 4000 && t < 12_000 ? 0.35 : 0,
    }));
    const glances = r.shifts.filter((s) => s.x === 0.35);
    expect(glances).toHaveLength(1);
    const out = glances[0]!;
    const back = r.shifts.find((s) => s.at > out.at);
    expect(back?.x).toBe(0);
    expect(back!.at - out.at).toBeLessThanOrEqual(5000);
  });

  it("turns the eyes once to a smirk's side and back, as two held jumps", () => {
    // Failing input (the cold review merge): the smirk's glance was a sine added to the gaze.
    const r = record(
      SEED,
      120,
      6000,
      (t) => ({
        ...speech(0, 10_000, { pauseEveryMs: 0 })(t),
        glanceX: t >= 2000 && t < 3000 ? 0.35 : 0,
      }),
      { keepFrames: true },
    );
    const out = r.shifts.find((s) => s.at >= 2000 && s.x === 0.35);
    expect(out).toBeDefined();
    expect(out!.at).toBeLessThanOrEqual(2000 + SACCADE_SPACING_MS);
    const back = r.shifts.find((s) => s.at > out!.at && s.x === 0 && s.y === 0);
    expect(back).toBeDefined();
    expect(back!.at).toBeGreaterThanOrEqual(3000);
    expect(back!.at).toBeLessThanOrEqual(3000 + SACCADE_SPACING_MS);
    expect(r.shifts.filter((s) => s.at > out!.at && s.at < back!.at)).toHaveLength(0);
    const held = r.frames.filter((f) => f.t > out!.at + out!.ms && f.t < back!.at);
    expect(held.length).toBeGreaterThan(50);
    expect(held.every((f) => f.gazeX === 0.35 && f.glance === 0.35)).toBe(true);
    expect(r.frames.filter((f) => f.t > back!.at).every((f) => f.glance === 0)).toBe(true);
  });
});

describe('one waiting look (build note 4)', () => {
  it('draws a fresh delay on mount, even when the first frame already has a pending reply', () => {
    const entries = [0, 1].map((seed) => {
      const brief = record(seed, 120, 1000, (t) => ({ replyPending: t < 150 }));
      expect(brief.state.waitCount).toBe(0);
      expect(brief.shifts).toHaveLength(0);
      const waiting = record(seed, 120, 1000, () => ({ replyPending: true }));
      const entry = waiting.shifts[0]!.at;
      expect(entry).toBeGreaterThanOrEqual(WAIT_LOOK_DELAY_MS);
      expect(entry).toBeLessThan(WAIT_LOOK_DELAY_MS + WAIT_LOOK_DELAY_SPREAD_MS);
      return entry;
    });
    expect(entries[0]).not.toBe(entries[1]);
    const { state } = record(0, 60, 1000, idle);
    const resumed = record(0, 60, 5000, thinking, { state, fromMs: 5000 });
    expect(resumed.shifts[0]!.at).toBe(1000);
  });

  it.each([30, 60, 120])('makes no spontaneous glance just before the eased waiting look at %i Hz', (hz) => {
    const r = record(0, hz, 6000, (t) => ({ activity: t < 5000 ? 'listening' : 'thinking' }));
    expect(r.shifts.at(-1)!.eased).toBe(true);
    expect(r.shifts.at(-1)!.at).toBeGreaterThanOrEqual(5000 + WAIT_LOOK_DELAY_MS);
    expect(r.shifts.filter((s) => !s.eased && s.at > 5000)).toHaveLength(0);
    for (const gap of gaps(r.shifts.map((s) => s.at))) expect(gap).toBeGreaterThanOrEqual(SACCADE_SPACING_MS);
  });

  it('shows nothing for a wait under 300 ms', () => {
    const r = record(SEED, 60, 6000, pendingFor(150, speech(1150, 4000)));
    expect(r.state.waitCount).toBe(0);
    expect([...r.samples.values()].every((s) => s.browLift === 0)).toBe(true);
    expect(r.shifts.filter((s) => s.y < -0.15)).toHaveLength(0);
  });

  it('looks up and aside once, entering over 180 ms, holds still, relaxes once over 250 ms and never repeats', () => {
    for (const waitMs of [6000, 12_000]) {
      const r = record(SEED, 60, 1000 + waitMs, pendingFor(waitMs, thinking), { keepFrames: true });
      expect(r.state.waitCount).toBe(1);
      const inWait = r.shifts.filter((s) => s.at > 1000);
      // The entry, then one relaxation: two movements in all.
      expect(inWait).toHaveLength(2);
      const [enter, relax] = inWait as [ShiftEvent, ShiftEvent];
      expect(enter.at - 1000).toBeGreaterThanOrEqual(WAIT_LOOK_DELAY_MS);
      expect(enter.at - 1000).toBeLessThan(WAIT_LOOK_DELAY_MS + WAIT_LOOK_DELAY_SPREAD_MS);
      expect([enter.ms, enter.eased]).toEqual([WAIT_LOOK_ENTER_MS, true]);
      // Up by about 3% of the eye's height, aside by about 5% of its width.
      expect(-enter.y * MAX_EYE_GAZE_Y_RATIO).toBeGreaterThan(0.025);
      expect(-enter.y * MAX_EYE_GAZE_Y_RATIO).toBeLessThanOrEqual(0.03 + 1e-9);
      expect(Math.abs(enter.x)).toBeGreaterThan(0.8 * WAIT_LOOK_ASIDE);
      expect(Math.abs(enter.x)).toBeLessThanOrEqual(WAIT_LOOK_ASIDE + 1e-9);
      expect(relax.at - enter.at).toBeGreaterThanOrEqual(WAIT_LOOK_RELAX_AFTER_MS);
      expect(relax.at - enter.at).toBeLessThan(WAIT_LOOK_RELAX_AFTER_MS + WAIT_LOOK_RELAX_SPREAD_MS);
      expect([relax.ms, relax.eased]).toEqual([WAIT_LOOK_RELAX_MS, true]);
      expect(Math.sign(relax.x)).toBe(Math.sign(enter.x));
      expect(Math.abs(relax.x)).toBeLessThan(Math.abs(enter.x));
      // A brow lift of at most 0.5% of the face's height while it shows, and the eyes dead still.
      const during = r.frames.filter((f) => f.t > enter.at + enter.ms && f.t < relax.at);
      expect(during.every((f) => f.browLift === WAIT_LOOK_BROW_LIFT)).toBe(true);
      expect(WAIT_LOOK_BROW_LIFT * MAX_BROW_LIFT_FACE_RATIO).toBeLessThanOrEqual(0.005);
      expect(new Set(during.map((f) => `${f.gazeX},${f.gazeY}`)).size).toBe(1);
      expect(r.waits).toEqual(['armed', 'look', 'relaxed']);
    }
    expect(WAIT_LOOK_UP * MAX_EYE_GAZE_Y_RATIO).toBeCloseTo(0.03, 9);
  });

  it('ends at once on a failure or a cancel, back to a truthful rest', () => {
    const r = record(SEED, 60, 9000, pendingFor(4000), { keepFrames: true });
    const end = 5000;
    const back = r.shifts.find((s) => s.at >= end);
    expect(back?.at).toBe(end);
    expect(back!.eased).toBe(false);
    expect(back!.y).toBe(UPPER_FACE_GAZE_PHASES.idle.contactY);
    expect(r.frames.filter((f) => f.t >= end + 100).every((f) => f.browLift === 0)).toBe(true);
    expect(r.state.wait).toBe('none');
  });

  it('carries the look 700 ms into a long reply and returns at once for a short one', () => {
    const long = record(SEED, 60, 12_000, pendingFor(3000, speech(4000, 10_000)));
    const longBack = long.shifts.find((s) => s.at >= 4000);
    expect(longBack!.at).toBe(4000 + WAIT_CARRY_INTO_SPEECH_MS);
    expect(longBack!.x).toBe(0);
    const short = record(SEED, 60, 8000, pendingFor(3000, speech(4000, 5200)));
    const shortBack = short.shifts.find((s) => s.at >= 4000);
    expect(shortBack!.at).toBe(4000);
    // The speech takes the brow lift as it starts, in both.
    expect(long.samples.get(4100)!.browLift).toBe(0);
    expect(short.samples.get(4100)!.browLift).toBe(0);
    expect(long.waits).toContain('carried');
  });

  it('turns a look barely begun back unseen, and otherwise shows it at least 450 ms', () => {
    // Failing input (the cold review): pending from 1000 to 1320 ms, then speech; the eyes jumped up
    // and back within 100 ms.
    for (const seed of [SEED, SECOND_SEED, upperFaceSeed(PORTRAIT, 1, 7660), upperFaceSeed(PORTRAIT, 2, 7660)]) {
      const probe = record(seed, 1000, 2000, pendingFor(10_000, thinking));
      const start = probe.shifts.find((s) => s.at > 1000)!.at;
      const cutAfter = (ms: number): Timeline => {
        const cut = start + ms;
        return (t) => (t < 1000 ? idle(t) : t < cut ? thinking(t) : speech(cut, cut + 1500, { endsTurn: false })(t));
      };
      // Cut 20 ms in: an eased return from where it got to, a few thousandths of a unit away.
      const early = record(seed, 1000, 3000, cutAfter(20), { keepFrames: true });
      const moves = early.shifts.filter((s) => s.at > 1000);
      expect(moves).toHaveLength(2);
      expect(moves[1]!.eased).toBe(true);
      expect(moves[1]!.at - start).toBeLessThan(WAIT_LOOK_CANCEL_MS);
      const furthest = Math.max(...early.frames.map((f) => Math.hypot(f.gazeX, f.gazeY)));
      expect(furthest).toBeLessThan(0.02);
      // Cut 100 ms in: the look shows 450 ms, then the eyes jump back.
      const late = record(seed, 1000, 3000, cutAfter(100));
      const lateMoves = late.shifts.filter((s) => s.at > 1000);
      expect(lateMoves[1]!.eased).toBe(false);
      expect(lateMoves[1]!.at).toBeCloseTo(start + WAIT_LOOK_MIN_MS, 9);
    }
  });

  it('keeps one look per turn without the host flag: the voice being prepared after the first text starts no other', () => {
    // Thinking from Send, the first words mouthed, thinking again while the voice is prepared,
    // then the voice; the person types; a second Send.
    const turn: Timeline = (t) => {
      if (t < 1000) return { activity: 'idle' };
      if (t < 3000) return { activity: 'thinking' };
      if (t < 4500) return { activity: 'speaking', speaking: true, audible: false };
      if (t < 6000) return { activity: 'thinking' };
      if (t < 9000) return { activity: 'speaking', speaking: true, audible: true, speechRemainingMs: 9003 - t };
      if (t < 11_000) return { activity: 'idle' };
      if (t < 14_000) return { activity: 'listening' };
      if (t < 18_000) return { activity: 'thinking' };
      return { activity: 'idle' };
    };
    const r = record(SEED, 60, 20_000, turn);
    expect(r.state.waitCount).toBe(2);
    expect(r.waits.filter((w) => w === 'look')).toHaveLength(2);
    expect(r.waits).toContain('suppressed');
  });

  it("gives a Send after the character's voice its own look, though no typing was seen", () => {
    // Failing input (the cold review): the person typed during the voice and sent at 8 s; speaking
    // hid the draft from the face, so the second wait counted as the same turn and showed no look.
    const turn: Timeline = (t) => {
      if (t < 1000) return { activity: 'idle' };
      if (t < 2500) return { activity: 'thinking' };
      if (t < 4000) return { activity: 'speaking', speaking: true, audible: false };
      if (t < 8000) return { activity: 'speaking', speaking: true, audible: true, speechRemainingMs: 10_003 - t };
      if (t < 12_000) return { activity: 'thinking' };
      return { activity: 'idle' };
    };
    const r = record(SEED, 60, 14_000, turn);
    expect(r.state.waitCount).toBe(2);
    expect(r.waits).not.toContain('suppressed');
  });

  it('with the host flag, holds one look from Send to the voice: mouthed text does not end it', () => {
    // Failing input (the cold review): the first streamed words ended the look at once, so the voice
    // preparation after them showed a stare and the carry into a long reply never happened.
    const turn: Timeline = (t) => {
      if (t < 1000) return { activity: 'idle', replyPending: false };
      if (t < 3000) return { activity: 'thinking', replyPending: true };
      if (t < 4500) return { activity: 'speaking', speaking: true, audible: false, replyPending: true };
      if (t < 7000) return { activity: 'thinking', replyPending: true };
      return { activity: 'speaking', speaking: true, audible: true, speechRemainingMs: 9003 - t, replyPending: false };
    };
    const r = record(SEED, 60, 9000, turn);
    expect(r.state.waitCount).toBe(1);
    const moves = r.shifts.filter((s) => s.at > 1000);
    // The entry, one relaxation, and the return when the voice starts.
    expect(moves).toHaveLength(3);
    expect(moves[0]!.at).toBeLessThan(1000 + WAIT_LOOK_DELAY_MS + WAIT_LOOK_DELAY_SPREAD_MS);
    expect(moves[1]!.at - moves[0]!.at).toBeGreaterThanOrEqual(WAIT_LOOK_RELAX_AFTER_MS);
    expect(moves[2]!.at).toBe(7000);
    // And a long voiced reply carries the look 700 ms.
    const long = record(SEED, 60, 9000, (t) => (t < 7000 ? turn(t) : { ...turn(t), speechRemainingMs: 12_003 - t }));
    expect(long.shifts.filter((s) => s.at > 1000).at(-1)!.at).toBe(7000 + WAIT_CARRY_INTO_SPEECH_MS);
  });

  it('resumes after a hidden stretch at the reply, with no waiting look replayed', () => {
    // Failing input (the cold review): back after 60 s with a clip 5 s from its end, the face took
    // the speech for a fresh onset and held the up-and-aside look 700 ms into the sentence.
    const state = createUpperFaceState(SEED);
    record(SEED, 60, 3000, pendingFor(10_000, thinking), { state });
    expect(state.wait).toBe('look');
    const log = observe();
    state.observer = log.observer;
    const input = createUpperFaceInput();
    Object.assign(input, { activity: 'speaking', speaking: true, audible: true, speechRemainingMs: 5000 });
    const out = createUpperFaceFrame();
    stepUpperFace(state, input, 63_000, out);
    expect(log.waits).not.toContain('carried');
    expect(['none', 'spent']).toContain(state.wait);
    expect(out.gazeX).toBeCloseTo(0, 9);
    expect(out.gazeY).toBeCloseTo(0, 9);
    expect(out.browLift).toBe(0);
  });

  it('ends a carried look when playback has passed it during a frame gap', () => {
    const reply = pendingFor(3000, speech(4000, 10_000));
    const paused = record(0, 60, 4100, reply);
    record(0, 60, 9600, () => reply(4100), { state: paused.state, fromMs: 9600 });
    expect(paused.state.wait).toBe('carried');
    const { state } = record(0, 60, 4100, reply);
    expect(state.wait).toBe('carried');
    const resumed = record(0, 60, 9600, reply, { state, fromMs: 9600 });
    expect(state.clockMs).toBe(4200);
    expect(state.wait).toBe('none');
    expect(resumed.samples.get(9600)).toMatchObject({ gazeX: 0, gazeY: 0, browLift: 0 });
  });

  it('starts and relaxes the look at other moments on two faces', () => {
    for (const session of [7660, 7661, 7662]) {
      const a = record(upperFaceSeed(PORTRAIT, 0, session), 60, 8000, pendingFor(10_000, thinking));
      const b = record(upperFaceSeed(PORTRAIT, 1, session), 60, 8000, pendingFor(10_000, thinking));
      const [aEnter, aRelax] = a.shifts.filter((s) => s.at > 1000);
      const [bEnter, bRelax] = b.shifts.filter((s) => s.at > 1000);
      expect(aEnter!.at).not.toBe(bEnter!.at);
      expect(aRelax!.at).not.toBe(bRelax!.at);
    }
  });
});

describe('one scheduler, three clocks', () => {
  const ends = [1.0, 2.3, 3.6, 5.0, 6.4, 7.7, 9.0, 10.4];
  /** Idle, listening, a reply pending, speech with phrase ends, a mood and a smirk, and back. */
  const conversation: Timeline = (t) => {
    if (t < 8000) return { activity: 'idle' };
    if (t < 12_000) return { activity: 'listening' };
    if (t < 17_500) return { activity: 'thinking' };
    if (t < 29_000) {
      return {
        ...speech(17_500, 29_000, { pauseEveryMs: 0 })(t),
        phraseEndsSec: ends,
        clipSec: (t - 17_500) / 1000,
        profile: t >= 21_000 && t < 24_000 ? PROFILES.languid : PROFILES.neutral,
        moodGazeX: t >= 21_000 && t < 24_000 ? 0.4 : 0,
        moodGazeY: t >= 21_000 && t < 24_000 ? -0.3 : 0,
        glanceX: t >= 25_000 && t < 26_500 ? 0.3 : 0,
      };
    }
    if (t < 40_000) return { activity: 'idle', profile: t >= 33_000 ? PROFILES.nervous : PROFILES.neutral };
    if (t < 44_000) return { activity: 'listening' };
    if (t < 44_200) return { activity: 'thinking' };
    if (t < 52_000) return speech(44_200, 52_000)(t);
    return { activity: 'idle' };
  };

  it('gives the same events at 30, 60 and 120 Hz for the same seed and inputs', () => {
    const runs = [30, 60, 120].map((hz) => record(SEED, hz, 60_000, conversation));
    const [r30, r60, r120] = runs as [Recorded, Recorded, Recorded];
    expect(r30.blinks.length).toBeGreaterThan(10);
    expect(r30.shifts.length).toBeGreaterThan(10);
    expect(r30.state.waitCount).toBe(1);
    for (const other of [r60, r120]) {
      expect(other.blinks).toEqual(r30.blinks);
      expect(other.shifts).toEqual(r30.shifts);
      expect(other.waits).toEqual(r30.waits);
      // Where the eyes are is the same at every shared moment (the lids may show their closed
      // moment one frame apart, which is the point of drawing it at every rate).
      for (const [t, sample] of r30.samples) {
        const seen = other.samples.get(t)!;
        expect([seen.gazeX, seen.gazeY, seen.browLift, seen.glance]).toEqual([
          sample.gazeX,
          sample.gazeY,
          sample.browLift,
          sample.glance,
        ]);
      }
    }
  });

  it('draws different events from another seed', () => {
    const a = record(SEED, 60, 60_000, conversation);
    const b = record(SECOND_SEED, 60, 60_000, conversation);
    expect(b.blinks.map((x) => x.at)).not.toEqual(a.blinks.map((x) => x.at));
    expect(b.shifts.map((x) => x.at)).not.toEqual(a.shifts.map((x) => x.at));
  });

  it('gives two faces on one page their own rhythm', () => {
    const first = acquireUpperFaceStage(PORTRAIT);
    const second = acquireUpperFaceStage(PORTRAIT);
    expect([first, second]).toEqual([0, 1]);
    releaseUpperFaceStage(PORTRAIT, first);
    expect(acquireUpperFaceStage(PORTRAIT)).toBe(0);
    releaseUpperFaceStage(PORTRAIT, 0);
    releaseUpperFaceStage(PORTRAIT, second);

    const a = record(upperFaceSeed(PORTRAIT, 0, 7660), 60, 5 * 60_000, idle);
    for (const seed of [upperFaceSeed(PORTRAIT, 1, 7660), upperFaceSeed('/api/v1/companions/c-2/portrait.png', 0, 7660)]) {
      const b = record(seed, 60, 5 * 60_000, idle);
      const together = a.blinks.filter((x) => b.blinks.some((y) => Math.abs(x.at - y.at) < 150)).length;
      // By chance about 8% fall within 150 ms of each other; one shared clock made it 100%.
      expect(together / a.blinks.length).toBeLessThan(0.25);
      const glancesTogether = a.shifts.filter((x) => b.shifts.some((y) => Math.abs(x.at - y.at) < 100)).length;
      expect(glancesTogether / a.shifts.length).toBeLessThan(0.25);
    }
  });

  it('takes a fresh session seed for every face, and nothing about the person', () => {
    // Failing input (the cold review): the seed was the portrait and the stage alone, so the same
    // character opened again repeated its blinks and glances.
    const sessions = new Set(Array.from({ length: 8 }, () => newUpperFaceSessionSeed()));
    expect(sessions.size).toBe(8);
    for (const session of sessions) {
      expect(Number.isInteger(session)).toBe(true);
      expect(session).toBeGreaterThanOrEqual(0);
      expect(session).toBeLessThan(2 ** 32);
    }
    const seeds = new Set([...sessions].map((session) => upperFaceSeed(PORTRAIT, 0, session)));
    expect(seeds.size).toBe(8);
    expect(upperFaceSeed('/p/a.png', 0, 5)).toBe(upperFaceSeed('/p/a.png', 0, 5));
    expect(upperFaceSeed('/p/a.png', 0, 5)).not.toBe(upperFaceSeed('/p/a.png', 1, 5));
    expect(upperFaceSeed('/p/a.png', 0, 5)).not.toBe(upperFaceSeed('/p/b.png', 0, 5));
  });

  it('counts a hidden tab or a pause under an HD picture as one short step and replays nothing it missed', () => {
    const state = createUpperFaceState(SEED);
    const before = record(SEED, 60, 10_000, idle, { state });
    const clockBefore = state.clockMs;
    const blinksBefore = state.blinkCount;
    const shiftsBefore = state.shiftCount;
    const out = createUpperFaceFrame();
    const input = createUpperFaceInput();
    // Sixty seconds without a frame.
    stepUpperFace(state, input, 70_000, out);
    expect(state.clockMs - clockBefore).toBeLessThanOrEqual(UPPER_FACE_MAX_GAP_MS);
    expect(state.blinkCount - blinksBefore).toBeLessThanOrEqual(1);
    expect(state.shiftCount - shiftsBefore).toBeLessThanOrEqual(1);
    // The next second plays like any other second.
    const after = record(SEED, 60, 71_000, idle, { state, fromMs: 70_000 + 1000 / 60 });
    expect(after.blinks.length).toBeLessThanOrEqual(2);
    expect(before.blinks.length).toBeGreaterThan(0);
  });

  it('reads the clip a voice is playing for the speech left, in visible time', () => {
    expect(mediaSpeechRemainingMs({ duration: 4, currentTime: 1, playbackRate: 1 })).toBe(3000);
    expect(mediaSpeechRemainingMs({ duration: 4, currentTime: 1, playbackRate: 2 })).toBe(1500);
    expect(mediaSpeechRemainingMs({ duration: Number.NaN, currentTime: 1, playbackRate: 1 })).toBeNaN();
    expect(mediaSpeechRemainingMs({ duration: Number.POSITIVE_INFINITY, currentTime: 1, playbackRate: 1 })).toBeNaN();
    expect(mediaSpeechRemainingMs(null)).toBeNaN();
    expect(mediaSpeechRemainingMs({ duration: 4, currentTime: 5, playbackRate: 1 })).toBe(0);
  });
});
