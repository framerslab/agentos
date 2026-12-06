import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EnvironmentalCalibrator, NOISE_PROFILE_HISTORY_LIMIT } from '../EnvironmentalCalibrator';

const level = (value: number) => Float32Array.from({ length: 320 }, () => value);

describe('EnvironmentalCalibrator profile history', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it(`keeps the newest ${NOISE_PROFILE_HISTORY_LIMIT} profiles of a long session of raw PCM adaptation`, () => {
    // One frame of history per update, so every frame whose level differs from the profile's makes a new profile.
    const calibrator = new EnvironmentalCalibrator({ minRmsSamplesForContinuousUpdate: 1, rmsHistoryBufferSize: 1 });
    calibrator.initializeForPcm();
    expect(calibrator.getProfileHistory()).toEqual([]);

    const updates: number[] = [];
    calibrator.on('profile:updated', (profile) => updates.push(profile.baselineRMS));

    let now = 1_000_000;
    const adaptations = NOISE_PROFILE_HISTORY_LIMIT + 25;
    for (let i = 0; i < adaptations; i++) {
      now += 1_000; // past the backoff after each update
      vi.setSystemTime(now);
      calibrator.continuousAdaptation(level(i % 2 === 0 ? 0.1 : 0.01));
    }

    expect(updates).toHaveLength(adaptations);
    const history = calibrator.getProfileHistory();
    expect(history).toHaveLength(NOISE_PROFILE_HISTORY_LIMIT);
    // Oldest first, ending on the current profile.
    expect(history.map((profile) => profile.baselineRMS)).toEqual(updates.slice(-NOISE_PROFILE_HISTORY_LIMIT));
    expect(history[history.length - 1]).toEqual(calibrator.getCurrentProfile());

    // The history handed out is a copy.
    history.length = 0;
    expect(calibrator.getProfileHistory()).toHaveLength(NOISE_PROFILE_HISTORY_LIMIT);
  });

  it("hands out copies of each profile's frequency profile, so changing one changes nothing in the calibrator", () => {
    const calibrator = new EnvironmentalCalibrator({ minRmsSamplesForContinuousUpdate: 1, rmsHistoryBufferSize: 1 });
    calibrator.initializeForPcm();
    // A Web Audio calibration stores a Float32Array here; continuous adaptation carries it into every later profile.
    (calibrator as unknown as { currentProfile: { frequencyProfile?: Float32Array } }).currentProfile.frequencyProfile =
      new Float32Array([-60, -50]);
    vi.setSystemTime(1_001_000);
    calibrator.continuousAdaptation(level(0.1));

    const [first] = calibrator.getProfileHistory();
    expect(first.frequencyProfile).toEqual(new Float32Array([-60, -50]));
    first.frequencyProfile![0] = 0;
    calibrator.getCurrentProfile()!.frequencyProfile![1] = 0;

    expect(calibrator.getProfileHistory()[0].frequencyProfile).toEqual(new Float32Array([-60, -50]));
    expect(calibrator.getCurrentProfile()!.frequencyProfile).toEqual(new Float32Array([-60, -50]));
  });
});
