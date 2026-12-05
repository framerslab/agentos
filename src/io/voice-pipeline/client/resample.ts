/**
 * @module voice-pipeline/client/resample
 *
 * Sample-rate conversion and PCM16 conversion for a call client, in plain arithmetic with no import, so the browser
 * entry can take them: a page's audio context runs at the device's rate (44,100 or 48,000 Hz most often), while the
 * call's wire carries 16 kHz mono PCM16 both ways.
 */

/**
 * Converts a stream of samples from one rate to another by linear interpolation, block by block. Output sample `k`
 * lies at input position `k * inputRate / outputRate`, counted from the stream's first sample, and is produced once
 * the input reaches that position; the counts of input and output samples are kept for the whole stream, so a stream
 * cut into blocks gives the same samples as the stream whole, however it is cut.
 */
export class LinearResampler {
  /** Input samples taken so far. */
  private consumed = 0;
  /** Output samples produced so far. */
  private produced = 0;
  /** The last sample of the previous block, which the first output sample of the next may need. */
  private last = 0;

  /**
   * @param inputRate - The rate of the samples pushed, in Hz.
   * @param outputRate - The rate of the samples returned, in Hz.
   * @throws {RangeError} When a rate is not a positive finite number.
   */
  constructor(readonly inputRate: number, readonly outputRate: number) {
    if (!Number.isFinite(inputRate) || inputRate <= 0 || !Number.isFinite(outputRate) || outputRate <= 0) {
      throw new RangeError('LinearResampler: rates must be positive finite numbers');
    }
  }

  /** Takes the next block of input; answers the output samples it completes. */
  push(input: Float32Array): Float32Array {
    if (input.length === 0) return new Float32Array(0);
    const lastIndex = this.consumed + input.length - 1;
    // Output sample k is due once the input reaches k * inputRate / outputRate.
    const due = Math.floor((lastIndex * this.outputRate) / this.inputRate) + 1;
    const output = new Float32Array(Math.max(0, due - this.produced));
    for (let j = 0; j < output.length; j += 1) {
      const position = ((this.produced + j) * this.inputRate) / this.outputRate - this.consumed;
      const index = Math.floor(position);
      const fraction = position - index;
      const a = index < 0 ? this.last : input[index] ?? 0;
      const b = fraction === 0 ? a : input[index + 1] ?? a;
      output[j] = a + (b - a) * fraction;
    }
    this.produced += output.length;
    this.consumed += input.length;
    this.last = input[input.length - 1] ?? 0;
    return output;
  }
}

/** Float samples from -1 to 1 as PCM16, each clamped to the range first. */
export function floatToPcm16(samples: Float32Array): Int16Array {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    pcm[i] = Math.round(s < 0 ? s * 0x8000 : s * 0x7fff);
  }
  return pcm;
}

/** PCM16 samples as floats from -1 to 1. */
export function pcm16ToFloat(pcm: Int16Array): Float32Array {
  const samples = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i += 1) {
    const s = pcm[i] ?? 0;
    samples[i] = s < 0 ? s / 0x8000 : s / 0x7fff;
  }
  return samples;
}

/**
 * One whole block converted from one rate to another by linear interpolation, as playback needs it: exactly
 * `Math.round(input.length * outputRate / inputRate)` samples, so the block keeps its duration and a run of blocks
 * loses no time; a position past the last input sample holds that sample.
 *
 * @throws {RangeError} When a rate is not a positive finite number.
 */
export function resampleBlock(input: Float32Array, inputRate: number, outputRate: number): Float32Array {
  if (!Number.isFinite(inputRate) || inputRate <= 0 || !Number.isFinite(outputRate) || outputRate <= 0) {
    throw new RangeError('resampleBlock: rates must be positive finite numbers');
  }
  if (input.length === 0) return new Float32Array(0);
  if (inputRate === outputRate) return new Float32Array(input);
  const count = Math.max(1, Math.round((input.length * outputRate) / inputRate));
  const step = inputRate / outputRate;
  const last = input.length - 1;
  const output = new Float32Array(count);
  for (let k = 0; k < count; k += 1) {
    const position = k * step;
    const index = Math.floor(position);
    if (index >= last) { output[k] = input[last] ?? 0; continue; }
    const a = input[index] ?? 0;
    const b = input[index + 1] ?? a;
    output[k] = a + (b - a) * (position - index);
  }
  return output;
}
