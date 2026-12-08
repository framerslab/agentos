/**
 * @module voice-pipeline/audioTimeline
 *
 * One timeline for a session's audio in both directions, as a phone capability reads it through a call's media path
 * (`onInboundAudio`, `onOutboundAudio`). A position on it counts 48000 Hz samples from the timeline's start, whatever
 * the audio's own rate, and the time between two frames stays a gap. The caller's frames are placed by their capture
 * timestamps: the first one the timeline reads at the moment it arrives, each later one by its timestamp's distance
 * from the first, so a transport's own clock (wall-clock milliseconds, or a media clock from 0) places them alike.
 * The agent's chunks are reported as a playback queue handles them: `queued` when one is handed to the
 * transport, at a provisional position; `played` once the transport acknowledges that it played, over the interval
 * that ends at the acknowledgement; `cleared` when it is discarded or lost unplayed. Only `played` audio was heard.
 *
 * The audio is content: the timeline hands it to its listeners and logs nothing.
 */

import { randomUUID } from 'node:crypto';
import type { CallAudioFrame, CallOutputAudioEvent } from '../channels/telephony/capabilities.js';
import type { Pcm16View } from './audioFormat.js';
import { floatToPcm16 } from './client/resample.js';
import type { PlaybackObserver } from './PlaybackQueue.js';
import type { AudioFrame, IStreamTransport, PlaybackReceipt, VoiceGeneration } from './types.js';

/** The timeline's rate: a position counts samples at this rate from the timeline's start. */
export const CALL_TIMELINE_SAMPLE_RATE = 48_000;

/** Samples of the timeline in one millisecond. */
const SAMPLES_PER_MS = CALL_TIMELINE_SAMPLE_RATE / 1000;

/** Calls each listener with the value; one that throws costs the others nothing. */
function deliver<T>(listeners: ReadonlySet<(value: T) => void>, value: T): void {
  for (const listener of [...listeners]) {
    try {
      listener(value);
    } catch {
      // A listener's failure is its own: the audio is content, so nothing of it is logged.
    }
  }
}

/** A frame's samples as mono, the channels of each sample averaged. */
function monoSamples(frame: AudioFrame): Float32Array {
  const channels = typeof frame.channels === 'number' && Number.isSafeInteger(frame.channels) && frame.channels > 1 ? frame.channels : 1;
  if (channels === 1) return frame.samples;
  const length = Math.floor(frame.samples.length / channels);
  const mono = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    let sum = 0;
    for (let c = 0; c < channels; c += 1) sum += frame.samples[i * channels + c] ?? 0;
    mono[i] = sum / channels;
  }
  return mono;
}

/** A copy of little-endian PCM16 bytes as samples, so the listener's samples never change under it. */
function pcmSamples(view: Pcm16View): Int16Array {
  const samples = new Int16Array(view.samples);
  for (let i = 0; i < view.samples; i += 1) samples[i] = view.pcm.readInt16LE(i * 2);
  return samples;
}

/** Whether a rate can place audio on the timeline. */
function validRate(rate: unknown): rate is number {
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0;
}

/**
 * The audio timeline of one session: the caller's frames from its transport, and the agent's chunks from the playback
 * queues it observes.
 *
 * Positions never run backwards in either direction: a caller's frame stamped before the end of the one before it
 * starts at that end, and a played interval that would overlap the one before it starts at that one's end.
 */
export class CallAudioTimeline {
  /** The timeline's id, on every frame and event of it. */
  readonly id: string;

  /** The wall-clock time, in epoch milliseconds, of the timeline's position 0. */
  private readonly origin: number;
  private readonly inboundListeners = new Set<(frame: CallAudioFrame) => void>();
  private readonly outboundListeners = new Set<(event: CallOutputAudioEvent) => void>();
  private inboundSequence = 0;
  private inboundEnd = 0;
  /** The first caller frame read: its timestamp, on the transport's clock, and its position on the timeline. */
  private anchor?: { timestamp: number; position: number };
  private outboundSequence = 0;
  private playedEnd = 0;
  private closed = false;
  private readonly onAudio = (frame: AudioFrame): void => this.inbound(frame);

  /**
   * Starts a timeline at the current time.
   *
   * @param transport - The session's transport: the caller's frames are its `'audio'` events.
   * @param now - The wall clock, in epoch milliseconds, as the frames' capture timestamps read it.
   */
  constructor(private readonly transport: IStreamTransport, private readonly now: () => number = Date.now) {
    this.id = randomUUID();
    this.origin = now();
  }

  /**
   * The playback queue observer that reports the agent's chunks on this timeline. Positions are tracked whether or not
   * anyone listens, so a listener added during a call reads the same timeline.
   */
  readonly playback: PlaybackObserver = {
    queued: (view, generation, sequence) => {
      if (this.closed || !this.outboundListeners.size || !validRate(view.sampleRate)) return;
      // Provisional: the chunk plays no earlier than now, and no earlier than the end of what played before it.
      const frame: CallAudioFrame = {
        pcm: pcmSamples(view),
        sampleRate: view.sampleRate,
        timelineId: this.id,
        startSample: Math.max(this.position(this.now()), this.playedEnd),
        sequence: ++this.outboundSequence,
      };
      deliver(this.outboundListeners, { type: 'queued', frame, generation: { ...generation }, playbackSequence: sequence });
    },
    played: (receipt: PlaybackReceipt) => {
      if (this.closed || !validRate(receipt.sampleRate)) return;
      const length = Math.round(receipt.playedSamples * CALL_TIMELINE_SAMPLE_RATE / receipt.sampleRate);
      // The chunk finished playing as the transport acknowledged it.
      const startSample = Math.max(this.position(this.now()) - length, this.playedEnd);
      this.playedEnd = startSample + length;
      if (!this.outboundListeners.size) return;
      deliver(this.outboundListeners, {
        type: 'played',
        timelineId: this.id,
        startSample,
        generation: { ...receipt.generation },
        playbackSequence: receipt.sequence,
        playedSamples: receipt.playedSamples,
        sampleRate: receipt.sampleRate,
      });
    },
    cleared: (generation: Readonly<VoiceGeneration>, sequence: number) => {
      if (this.closed || !this.outboundListeners.size) return;
      deliver(this.outboundListeners, { type: 'cleared', timelineId: this.id, generation: { ...generation }, playbackSequence: sequence });
    },
  };

  /**
   * Listens for the caller's frames, from the next one on: mono PCM16 at the frame's own rate, placed by its capture
   * time. Frames with no samples, a rate that is not a positive finite number, or a timestamp that is not finite are
   * skipped.
   *
   * @returns Stops the listener.
   * @throws {Error} Once the timeline is closed.
   */
  onInbound(listener: (frame: CallAudioFrame) => void): () => void {
    if (this.closed) throw new Error('The session has ended');
    if (!this.inboundListeners.size) this.transport.on('audio', this.onAudio);
    this.inboundListeners.add(listener);
    return () => {
      if (!this.inboundListeners.delete(listener) || this.inboundListeners.size) return;
      this.transport.off('audio', this.onAudio);
    };
  }

  /**
   * Listens for the agent's chunks as the observed playback queues queue, play and clear them, from the next one on.
   *
   * @returns Stops the listener.
   * @throws {Error} Once the timeline is closed.
   */
  onOutbound(listener: (event: CallOutputAudioEvent) => void): () => void {
    if (this.closed) throw new Error('The session has ended');
    this.outboundListeners.add(listener);
    return () => {
      this.outboundListeners.delete(listener);
    };
  }

  /** Ends the timeline with its session: every listener stops, and the transport's frames are no longer read. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.inboundListeners.size) this.transport.off('audio', this.onAudio);
    this.inboundListeners.clear();
    this.outboundListeners.clear();
  }

  /** The position of a wall-clock time, in timeline samples; never before the timeline's start. */
  private position(epochMs: number): number {
    return Math.max(0, Math.round((epochMs - this.origin) * SAMPLES_PER_MS));
  }

  /** Places one of the caller's frames on the timeline and hands it to the listeners. */
  private inbound(frame: AudioFrame): void {
    if (this.closed || !this.inboundListeners.size) return;
    if (!frame || !(frame.samples instanceof Float32Array) || !validRate(frame.sampleRate) || typeof frame.timestamp !== 'number' || !Number.isFinite(frame.timestamp)) return;
    const mono = monoSamples(frame);
    if (!mono.length) return;
    this.anchor ??= { timestamp: frame.timestamp, position: this.position(this.now()) };
    const stamped = this.anchor.position + Math.round((frame.timestamp - this.anchor.timestamp) * SAMPLES_PER_MS);
    const startSample = Math.max(stamped, this.inboundEnd, 0);
    this.inboundEnd = startSample + Math.round(mono.length * CALL_TIMELINE_SAMPLE_RATE / frame.sampleRate);
    deliver(this.inboundListeners, { pcm: floatToPcm16(mono), sampleRate: frame.sampleRate, timelineId: this.id, startSample, sequence: ++this.inboundSequence });
  }
}
