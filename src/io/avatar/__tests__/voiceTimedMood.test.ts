import { describe, expect, it } from 'vitest';
import {
  createVoiceTimedMoodController,
  EXPRESSION_HOLD_MS,
  IDLE_SETTLE_MS,
} from '../voiceTimedMood.js';
import * as avatarIndex from '../index.js';
import * as avatarClient from '../client.js';

describe('voiceTimedMood', () => {
  it('re-exports identically from both io/avatar and browser-safe io/avatar/client', () => {
    expect(avatarIndex.createVoiceTimedMoodController).toBe(createVoiceTimedMoodController);
    expect(avatarClient.createVoiceTimedMoodController).toBe(createVoiceTimedMoodController);
    expect(EXPRESSION_HOLD_MS).toBe(800);
    expect(IDLE_SETTLE_MS).toBe(1200);
  });

  it('holds pending decode per pendingKey, unlocks cue 0 when voiceActive begins, and enforces 800ms phrase hold', () => {
    const ctrl = createVoiceTimedMoodController('neutral');
    expect(ctrl.step({ nowMs: 100, postureMood: 'neutral', voiceActive: false })).toBe('neutral');

    // Decode 1 begins at 500ms
    expect(ctrl.step({ nowMs: 500, postureMood: 'angry', pendingKey: 'line.1', voiceActive: false })).toBe('neutral');
    expect(ctrl.step({ nowMs: 1400, postureMood: 'angry', pendingKey: 'line.1', voiceActive: false })).toBe('neutral');

    // Preempted at 1450ms by line.2 -> resets 1200ms pending cap
    expect(ctrl.step({ nowMs: 1450, postureMood: 'angry', pendingKey: 'line.2', voiceActive: false })).toBe('neutral');
    expect(ctrl.step({ nowMs: 2200, postureMood: 'angry', pendingKey: 'line.2', voiceActive: false })).toBe('neutral');

    // Stalls past 1200ms -> commits postureMood at 2700ms
    expect(ctrl.step({ nowMs: 2700, postureMood: 'angry', pendingKey: 'line.2', voiceActive: false })).toBe('angry');

    // 50ms later voiceActive starts with cue-0 'amused' -> unlocks immediately and holds 800ms
    expect(ctrl.step({ nowMs: 2750, postureMood: 'neutral', trackMood: 'amused', voiceActive: true })).toBe('amused');
    expect(ctrl.step({ nowMs: 3200, postureMood: 'neutral', trackMood: 'sad', voiceActive: true })).toBe('amused');
    expect(ctrl.step({ nowMs: 3560, postureMood: 'neutral', trackMood: 'sad', voiceActive: true })).toBe('sad');
  });

  it('pins acuteOverride continuously without wiping pending decode timer and guards NaN or backward clocks', () => {
    const ctrl = createVoiceTimedMoodController('neutral');
    ctrl.step({ nowMs: 1000, postureMood: 'neutral', pendingKey: 'line.a', voiceActive: false });
    expect(
      ctrl.step({ nowMs: 1300, postureMood: 'angry', pendingKey: 'line.a', acuteOverride: 'afraid', voiceActive: false }),
    ).toBe('afraid');
    expect(
      ctrl.step({ nowMs: 1900, postureMood: 'angry', pendingKey: 'line.a', voiceActive: false }),
    ).toBe('neutral');

    expect(ctrl.step({ nowMs: Number.NaN, postureMood: 'excited', voiceActive: false })).toBe('neutral');
    expect(ctrl.step({ nowMs: 100, postureMood: 'curious', voiceActive: false })).toBe('neutral');
    expect(ctrl.step({ nowMs: 950, postureMood: 'curious', voiceActive: false })).toBe('curious');

    type NarrowMood = 'neutral' | 'angry';
    const typed = createVoiceTimedMoodController<NarrowMood>('neutral');
    expect(typed.step({ nowMs: 100, postureMood: 'angry', voiceActive: false, immediate: true })).toBe('angry');
  });

  it('preserves voice-start cue-0 unlock across an active acuteOverride, keeps shown pure under immediate, and returns settled mood on NaN clock', () => {
    const ctrl = createVoiceTimedMoodController('neutral');
    expect(ctrl.step({ nowMs: 0, postureMood: 'neutral', voiceActive: false })).toBe('neutral');
    // Voice starts at 100ms while acuteOverride 'afraid' is active
    expect(
      ctrl.step({
        nowMs: 100,
        postureMood: 'neutral',
        trackMood: 'happy',
        acuteOverride: 'afraid',
        voiceActive: true,
      }),
    ).toBe('afraid');
    // Override expires at 200ms -> cue-0 'happy' unlocks immediately rather than staying stuck on 'neutral'
    expect(
      ctrl.step({
        nowMs: 200,
        postureMood: 'neutral',
        trackMood: 'happy',
        acuteOverride: null,
        voiceActive: true,
      }),
    ).toBe('happy');
    expect(ctrl.current).toBe('happy');
    expect(ctrl.sinceMs).toBe(200);

    // Non-finite clock ignores acuteOverride and returns settled shown mood
    expect(
      ctrl.step({
        nowMs: Number.NaN,
        postureMood: 'sad',
        acuteOverride: 'afraid',
        voiceActive: false,
      }),
    ).toBe('happy');

    // immediate: true returns acuteOverride without polluting ctrl.current
    ctrl.reset('sad', 500);
    expect(ctrl.current).toBe('sad');
    expect(
      ctrl.step({
        nowMs: 550,
        postureMood: 'sad',
        acuteOverride: 'afraid',
        voiceActive: false,
        immediate: true,
      }),
    ).toBe('afraid');
    expect(ctrl.current).toBe('sad');

    // unvoicedSpeech steps phrase mood after hold
    expect(
      ctrl.step({
        nowMs: 1400,
        postureMood: 'sad',
        trackMood: 'curious',
        voiceActive: false,
        unvoicedSpeech: true,
      }),
    ).toBe('curious');
  });
});
