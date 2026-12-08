/**
 * @fileoverview `writeWavPcm`: the exact bytes of its 44-byte header, its round trip through `readWavPcm` and
 * `wavHeaderSeconds`, channels interleaved in order, and its refusals.
 */
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { readWavPcm, wavHeaderSeconds, writeWavPcm } from '../wav.js';

/** A sparse array of `length` holding only the channels given, by index. */
function withHoles(length: number, channels: Record<number, Int16Array>): Int16Array[] {
  const array = new Array<Int16Array>(length);
  for (const [index, channel] of Object.entries(channels)) array[Number(index)] = channel;
  return array;
}

/** The four ASCII letters at `offset`. */
function fourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + 4));
}

describe('writeWavPcm', () => {
  it('writes a 44-byte header of 16-bit PCM and the samples little-endian', () => {
    const bytes = writeWavPcm(new Int16Array([0, 32_767, -32_768, 1_234]), 8_000);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(bytes.byteLength).toBe(52);
    expect([fourCC(bytes, 0), fourCC(bytes, 8), fourCC(bytes, 12), fourCC(bytes, 36)]).toEqual(['RIFF', 'WAVE', 'fmt ', 'data']);
    expect({
      riffSize: view.getUint32(4, true),
      fmtSize: view.getUint32(16, true),
      format: view.getUint16(20, true),
      channels: view.getUint16(22, true),
      sampleRate: view.getUint32(24, true),
      byteRate: view.getUint32(28, true),
      blockAlign: view.getUint16(32, true),
      bits: view.getUint16(34, true),
      dataSize: view.getUint32(40, true),
    }).toEqual({ riffSize: 44, fmtSize: 16, format: 1, channels: 1, sampleRate: 8_000, byteRate: 16_000, blockAlign: 2, bits: 16, dataSize: 8 });
    expect([0, 1, 2, 3].map((index) => view.getInt16(44 + index * 2, true))).toEqual([0, 32_767, -32_768, 1_234]);
  });

  it('reads back through readWavPcm and wavHeaderSeconds', () => {
    const samples = new Int16Array(16_000).map((_, index) => Math.round(Math.sin(index / 10) * 12_000));
    const bytes = writeWavPcm(samples, 16_000);
    expect(wavHeaderSeconds(bytes)).toBe(1);
    const read = readWavPcm(bytes);
    expect(read.sampleRate).toBe(16_000);
    expect(read.channels).toBe(1);
    expect(Array.from(read.samples[0]!, (sample) => Math.round(sample * 32_768))).toEqual(Array.from(samples));
  });

  it('interleaves one array per channel in channel order', () => {
    const bytes = writeWavPcm([new Int16Array([1, 2, 3]), new Int16Array([-1, -2, -3])], 48_000);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect([0, 1, 2, 3, 4, 5].map((index) => view.getInt16(44 + index * 2, true))).toEqual([1, -1, 2, -2, 3, -3]);
    expect(view.getUint32(28, true)).toBe(192_000);
    const read = readWavPcm(bytes);
    expect(read.channels).toBe(2);
    expect(read.samples.map((channel) => Array.from(channel, (sample) => Math.round(sample * 32_768)))).toEqual([[1, 2, 3], [-1, -2, -3]]);
  });

  it('writes an empty recording that reads back empty', () => {
    const bytes = writeWavPcm(new Int16Array(0), 8_000);
    expect(bytes.byteLength).toBe(44);
    expect(readWavPcm(bytes).samples).toEqual([new Float32Array(0)]);
  });

  it('takes samples made in another realm, mono and per channel', () => {
    const foreign = runInNewContext('[new Int16Array([1, 2]), new Int16Array([3, 4])]') as Int16Array[];
    expect(foreign[0]).not.toBeInstanceOf(Int16Array);
    expect(readWavPcm(writeWavPcm(foreign[0]!, 8_000)).channels).toBe(1);
    const read = readWavPcm(writeWavPcm(foreign, 8_000));
    expect(read.samples.map((channel) => Array.from(channel, (sample) => Math.round(sample * 32_768)))).toEqual([[1, 2], [3, 4]]);
  });

  it('writes 32767 channels, the most whose frame fits the 16-bit block size', () => {
    const channels = Array.from({ length: 32_767 }, () => new Int16Array(1));
    const view = new DataView(writeWavPcm(channels, 8_000).buffer);
    expect(view.getUint16(22, true)).toBe(32_767);
    expect(view.getUint16(32, true)).toBe(65_534);
  });

  it.each([
    ['32768 channels, whose frame would not fit the 16-bit block size', () => writeWavPcm(Array.from({ length: 32_768 }, () => new Int16Array(0)), 8_000)],
    ['a missing first channel', () => writeWavPcm(withHoles(2, { 1: new Int16Array(2) }), 8_000)],
    ['a missing later channel', () => writeWavPcm(withHoles(3, { 0: new Int16Array(0), 2: new Int16Array(0) }), 8_000)],
    ['a rate of 0', () => writeWavPcm(new Int16Array(4), 0)],
    ['a rate of 8000.5', () => writeWavPcm(new Int16Array(4), 8_000.5)],
    ['a rate of 384001', () => writeWavPcm(new Int16Array(4), 384_001)],
    ['no channels', () => writeWavPcm([], 8_000)],
    ['channels of different lengths', () => writeWavPcm([new Int16Array(4), new Int16Array(3)], 8_000)],
    ['float samples', () => writeWavPcm(new Float32Array(4) as unknown as Int16Array, 8_000)],
  ])('refuses %s with a RangeError', (_name, write) => {
    expect(write).toThrow(RangeError);
  });
});
