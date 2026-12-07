/**
 * @fileoverview WAVE durations and planar PCM samples read, and PCM16 samples written, through DataView, in a page or
 * on a server.
 * @module agentos/io/hearing/pieces/wav
 */

import { UnreadableAudioError } from './UnreadableAudioError.js';

/** A WAVE recording's rate, channel count and samples, one array per channel. */
export interface WavPcm {
  sampleRate: number;
  channels: number;
  samples: Float32Array[];
}

interface WavChunks {
  view: DataView;
  format: number;
  channels: number;
  sampleRate: number;
  byteRate: number;
  blockAlign: number;
  bits: number;
  dataOffset: number;
  dataLength: number;
}

/** Reads RIFF chunks, including padding, without requiring a data chunk's payload for a header read. */
function chunksOf(bytes: Uint8Array, headerOnly: boolean): WavChunks {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fourCC = (offset: number): string => String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));
  if (bytes.length < 12 || fourCC(0) !== 'RIFF' || fourCC(8) !== 'WAVE') throw new UnreadableAudioError('container');
  const limit = view.getUint32(4, true) + 8;
  if (limit < 12 || (!headerOnly && limit > bytes.length)) throw new UnreadableAudioError('container');
  let formatOffset: number | undefined;
  let dataOffset: number | undefined;
  let dataLength = 0;
  for (let offset = 12; offset + 8 <= Math.min(limit, bytes.length);) {
    const name = fourCC(offset);
    const length = view.getUint32(offset + 4, true);
    const payload = offset + 8;
    if (payload + length > limit) throw new UnreadableAudioError('container');
    if (name === 'data') {
      dataOffset ??= payload;
      if (dataOffset === payload) dataLength = length;
      if (headerOnly && formatOffset !== undefined) break;
    }
    if (payload + length > bytes.length) throw new UnreadableAudioError('container');
    if (name === 'fmt ' && formatOffset === undefined) {
      if (length < 16) throw new UnreadableAudioError('container');
      formatOffset = payload;
    }
    offset = payload + length + (length % 2);
  }
  if (formatOffset === undefined || dataOffset === undefined) throw new UnreadableAudioError('container');
  const format = view.getUint16(formatOffset, true);
  const channels = view.getUint16(formatOffset + 2, true);
  const sampleRate = view.getUint32(formatOffset + 4, true);
  const byteRate = view.getUint32(formatOffset + 8, true);
  const blockAlign = view.getUint16(formatOffset + 12, true);
  const bits = view.getUint16(formatOffset + 14, true);
  if (channels === 0 || sampleRate === 0 || byteRate === 0 || blockAlign === 0) throw new UnreadableAudioError('container');
  return { view, format, channels, sampleRate, byteRate, blockAlign, bits, dataOffset, dataLength };
}

/** Reads seconds from the WAVE header's byte rate and declared data length; the sample bytes need not be present. */
export function wavHeaderSeconds(bytes: Uint8Array): number {
  const { byteRate, dataLength } = chunksOf(bytes, true);
  return dataLength / byteRate;
}

/** Reads 16-bit integer or 32-bit float PCM from a WAVE file into one Float32Array per channel. */
export function readWavPcm(bytes: Uint8Array): WavPcm {
  const { view, format, channels, sampleRate, byteRate, blockAlign, bits, dataOffset, dataLength } = chunksOf(bytes, false);
  if (!((format === 1 && bits === 16) || (format === 3 && bits === 32))) throw new UnreadableAudioError('unsupported_codec');
  const width = bits / 8;
  if (blockAlign !== channels * width || byteRate !== sampleRate * blockAlign || dataLength % blockAlign !== 0) throw new UnreadableAudioError('container');
  const frames = dataLength / blockAlign;
  const samples = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const offset = dataOffset + frame * blockAlign + channel * width;
      samples[channel]![frame] = format === 1 ? view.getInt16(offset, true) / 32_768 : view.getFloat32(offset, true);
    }
  }
  return { sampleRate, channels, samples };
}

/**
 * Writes PCM16 samples as a WAVE file of 16-bit integer PCM, the format {@link readWavPcm} reads: one `Int16Array` for
 * mono, or one per channel, all the same length, interleaved in channel order.
 *
 * An `Int16Array` is recognized by its type tag, so samples made in another realm (a same-origin iframe, a Node `vm`
 * context) are taken too.
 *
 * @param samples - Mono samples, or one array per channel.
 * @param sampleRate - Samples per second of each channel: a whole number from 1 to 384000.
 * @returns The file's bytes: a 44-byte header (`RIFF`, a 16-byte `fmt ` chunk, `data`) and the samples, little-endian.
 * @throws {RangeError} When the rate is not usable, there are no channels or more than 32767 (a frame's bytes fill a
 *   16-bit field), a channel is missing or not an `Int16Array`, the channels' lengths differ, or the sizes do not fit
 *   a WAVE file's 32-bit fields.
 */
export function writeWavPcm(samples: Int16Array | readonly Int16Array[], sampleRate: number): Uint8Array {
  const channels: readonly Int16Array[] = isInt16Array(samples) ? [samples] : samples;
  if (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > 384_000) throw new RangeError('sampleRate must be a whole number from 1 to 384000');
  if (!Array.isArray(channels) || channels.length < 1 || channels.length > 32_767) {
    throw new RangeError('samples must be an Int16Array, or 1 to 32767 of them');
  }
  // An indexed loop, since every() and some() skip the holes of a sparse array.
  for (let index = 0; index < channels.length; index += 1) {
    if (!isInt16Array(channels[index])) throw new RangeError('every channel must be an Int16Array');
  }
  const frames = channels[0]!.length;
  for (let index = 1; index < channels.length; index += 1) {
    if (channels[index]!.length !== frames) throw new RangeError('every channel must hold the same number of samples');
  }
  const blockAlign = channels.length * 2;
  const byteRate = sampleRate * blockAlign;
  const dataLength = frames * blockAlign;
  if (byteRate > 0xffff_ffff || dataLength > 0xffff_ffff - 36) throw new RangeError('the samples do not fit a WAVE file');
  const bytes = new Uint8Array(44 + dataLength);
  const view = new DataView(bytes.buffer);
  const fourCC = (offset: number, name: string): void => {
    for (let index = 0; index < 4; index += 1) view.setUint8(offset + index, name.charCodeAt(index));
  };
  fourCC(0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  fourCC(8, 'WAVE');
  fourCC(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels.length, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  fourCC(36, 'data');
  view.setUint32(40, dataLength, true);
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels.length; channel += 1) {
      view.setInt16(44 + frame * blockAlign + channel * 2, channels[channel]![frame]!, true);
    }
  }
  return bytes;
}

/** Whether a value is an `Int16Array` of any realm: its type tag, which `instanceof` misses across realms. */
function isInt16Array(value: unknown): value is Int16Array {
  return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Int16Array]';
}
