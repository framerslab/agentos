import { describe, expect, it } from 'vitest';
import { LinearResampler, resampleBlock } from '../resample.js';

/** A ramp of `n` samples. */
function ramp(n: number): Float32Array {
  return Float32Array.from({ length: n }, (_, i) => i / n);
}

describe('resampleBlock', () => {
  it('keeps each block whole, so a run of agent chunks plays as long as it was sent', () => {
    // A 10 ms and a 200 ms chunk at 16 kHz, played on 48 kHz and 44.1 kHz contexts.
    expect(resampleBlock(ramp(160), 16_000, 48_000)).toHaveLength(480);
    expect(resampleBlock(ramp(3_200), 16_000, 48_000)).toHaveLength(9_600);
    expect(resampleBlock(ramp(3_200), 16_000, 44_100)).toHaveLength(8_820);
    expect(resampleBlock(ramp(1), 16_000, 48_000)).toHaveLength(3);
    // The streaming resampler stops at the last input sample, which a block on its own cannot spare.
    expect(new LinearResampler(16_000, 48_000).push(ramp(3_200)).length).toBeLessThan(9_600);
  });

  it('interpolates between samples and holds the last one past the end', () => {
    expect([...resampleBlock(Float32Array.from([0, 1]), 1, 4)]).toEqual([0, 0.25, 0.5, 0.75, 1, 1, 1, 1]);
    expect([...resampleBlock(Float32Array.from([0.5, 0.5, 0.5]), 3, 1)]).toEqual([0.5]);
    expect(resampleBlock(new Float32Array(0), 16_000, 48_000)).toHaveLength(0);
    expect(() => resampleBlock(ramp(4), 0, 48_000)).toThrow(RangeError);
  });
});

describe('LinearResampler', () => {
  it('gives a stream cut into blocks the samples of the stream whole', () => {
    const whole = new LinearResampler(48_000, 16_000).push(ramp(4_096));
    const cut = new LinearResampler(48_000, 16_000);
    const parts = [cut.push(ramp(4_096).subarray(0, 1_000)), cut.push(ramp(4_096).subarray(1_000, 2_048)), cut.push(ramp(4_096).subarray(2_048))];
    const joined = Float32Array.from(parts.flatMap((part) => [...part]));
    expect(joined).toHaveLength(whole.length);
    for (let i = 0; i < whole.length; i += 1) expect(joined[i]).toBeCloseTo(whole[i]!, 6);
  });

  it('gives the same number of samples however a stream is cut', () => {
    const cuts: [number, number, number[]][] = [[8_000, 80_000, [3, 1]], [44_100, 16_000, [441, 1]], [48_000, 16_000, [1, 1, 1, 2047]], [16_000, 44_100, [7, 160, 1, 3]]];
    for (const [from, to, sizes] of cuts) {
      const total = sizes.reduce((sum, size) => sum + size, 0);
      const whole = new LinearResampler(from, to).push(ramp(total));
      const cut = new LinearResampler(from, to);
      let offset = 0; let count = 0;
      for (const size of sizes) { count += cut.push(ramp(total).subarray(offset, offset + size)).length; offset += size; }
      expect(count, `${from} to ${to} cut as ${sizes.join('+')}`).toBe(whole.length);
    }
    expect(new LinearResampler(8_000, 80_000).push(ramp(4))).toHaveLength(31);
  });
});
