import { describe, expect, it } from 'vitest';
import {
  AUDIO_SILENCE_GATE,
  fuseVisemeWithAudio,
  sampleContinuousVisemeTargets,
  VISEME_ARTICULATION_TARGETS,
  type TimedVisemeCue,
} from '../visemeAudioFusion.js';
import * as avatarIndex from '../index.js';
import * as avatarClient from '../client.js';

describe('visemeAudioFusion', () => {
  it('re-exports identically from both io/avatar and browser-safe io/avatar/client', () => {
    expect(avatarIndex.fuseVisemeWithAudio).toBe(fuseVisemeWithAudio);
    expect(avatarClient.fuseVisemeWithAudio).toBe(fuseVisemeWithAudio);
    expect(avatarClient.sampleContinuousVisemeTargets).toBe(sampleContinuousVisemeTargets);
    expect(avatarClient.VISEME_ARTICULATION_TARGETS).toBe(VISEME_ARTICULATION_TARGETS);
    expect(AUDIO_SILENCE_GATE).toBe(0.02);
  });

  it('samples short 50ms consonants continuously at 60fps without 12fps quantization or morphology suppression', () => {
    const cues: readonly TimedVisemeCue[] = [
      { startSec: 0, endSec: 0.25, code: 'A' },
      { startSec: 0.25, endSec: 0.30, code: 'F' },
      { startSec: 0.30, endSec: 0.55, code: 'O' },
    ];
    const scratch = { jawOpen: 0, lipSpread: 0, lipPucker: 0, lipClose: 0 };
    const midF = sampleContinuousVisemeTargets(cues, 0.275, scratch);
    expect(midF).toBe(scratch);
    expect(midF.lipClose).toBeGreaterThanOrEqual(0.5);
    expect(midF.jawOpen).toBeLessThan(0.2);

    const midO = sampleContinuousVisemeTargets(cues, 0.42);
    expect(midO.lipPucker).toBeGreaterThan(0.8);
    expect(midO.lipSpread).toBeLessThan(-0.5);
  });

  it('fuses 8-viseme targets with live 2-band Web Audio energy and openness while reusing out frame', () => {
    const audio = { active: true, energy: 0.65, openness: 0.85 };
    const out = { jawOpen: 0, lipWidth: 1, lipPucker: 0, lipClose: 0, energy: 0 };
    const ret = fuseVisemeWithAudio(VISEME_ARTICULATION_TARGETS.A, audio, out);
    expect(ret).toBe(out);
    const aFrame = { ...ret };
    const mFrame = { ...fuseVisemeWithAudio(VISEME_ARTICULATION_TARGETS.M, audio) };
    const sFrame = { ...fuseVisemeWithAudio(VISEME_ARTICULATION_TARGETS.S, audio) };
    const eFrame = { ...fuseVisemeWithAudio(VISEME_ARTICULATION_TARGETS.E, { active: true, energy: 0.65, openness: 0.25 }) };
    const oFrame = { ...fuseVisemeWithAudio(VISEME_ARTICULATION_TARGETS.O, audio) };

    expect(aFrame.jawOpen).toBeGreaterThan(mFrame.jawOpen * 1.45);
    expect(mFrame.lipClose).toBeGreaterThan(0.35);
    expect(sFrame.jawOpen).toBeGreaterThanOrEqual(0.45);
    expect(eFrame.lipWidth).toBeGreaterThan(1.08);
    expect(oFrame.lipWidth).toBeLessThan(0.90);
    expect(oFrame.lipPucker).toBeGreaterThan(0.5);
  });

  it('closes jaw on measured acoustic silence and falls back to visemes when energy is undefined', () => {
    const silent = fuseVisemeWithAudio(VISEME_ARTICULATION_TARGETS.A, { active: true, energy: 0.01, openness: 0.9 });
    expect(silent.jawOpen).toBe(0);
    expect(silent.energy).toBe(0);

    const unmeasured = fuseVisemeWithAudio(VISEME_ARTICULATION_TARGETS.A, { active: true, energy: undefined });
    expect(unmeasured.jawOpen).toBeGreaterThan(0.7);
  });

  it('keeps crossfade weights monotonic and continuous across positive gaps between contiguous cues', () => {
    const cues: readonly TimedVisemeCue[] = [
      { startSec: 0, endSec: 0.25, code: 'A' },
      { startSec: 0.28, endSec: 0.55, code: 'M' },
    ];
    let prevJaw = sampleContinuousVisemeTargets(cues, 0.235).jawOpen;
    for (let ms = 236; ms <= 300; ms += 1) {
      const curJaw = sampleContinuousVisemeTargets(cues, ms / 1000).jawOpen;
      expect(curJaw).toBeLessThanOrEqual(prevJaw + 1e-6);
      prevJaw = curJaw;
    }
    const atEndA = sampleContinuousVisemeTargets(cues, 0.25).jawOpen;
    const afterEndA = sampleContinuousVisemeTargets(cues, 0.2501).jawOpen;
    expect(Math.abs(afterEndA - atEndA)).toBeLessThan(0.02);

    const beforeStartM = sampleContinuousVisemeTargets(cues, 0.2799).jawOpen;
    const atStartM = sampleContinuousVisemeTargets(cues, 0.28).jawOpen;
    expect(Math.abs(atStartM - beforeStartM)).toBeLessThan(0.02);
  });
});
