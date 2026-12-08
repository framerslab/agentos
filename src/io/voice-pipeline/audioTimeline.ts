/**
 * @module voice-pipeline/audioTimeline
 *
 * One timeline for a session's audio in both directions, as a phone capability reads it through a call's media path
 * (`onInboundAudio`, `onOutboundAudio`). A position on it counts 48000 Hz samples from the timeline's start, whatever
 * the audio's own rate, and the time between two frames stays a gap. The caller's frames are placed by their capture
 * timestamps: the first one the timeline reads at the moment it arrives, each later one by its timestamp's distance
 * from the first, so a transport's own clock (wall-clock milliseconds, or a media clock from 0) places them alike.
 * The agent's chunks are reported as a playback queue handles them: `queued` when one is handed to the transport, at a
 * provisional position; `played` once the transport acknowledges that it played, over the interval that ends at the
 * acknowledgement; `cleared` when it is discarded or lost unplayed. Only `played` audio was heard.
 *
 * Each direction's listeners get its frames and events one at a time and in order, each listener its own copy: an
 * event a listener causes (an interrupt that clears the chunk just queued) reaches every listener after the event
 * being delivered. A listener stopped, or a session closed, while an event is delivered gets nothing more of it. A
 * listener hears the agent's chunks queued after it subscribed, and their outcome; the session's close reports each of
 * them still unplayed as `cleared` before the listeners stop.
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

/**
 * Calls a listener with a value. A throw, or the rejection of a promise it returns, is its own: it costs the other
 * listeners nothing, and nothing of it is logged, since the value is content.
 */
function call<T>(listener: (value: T) => unknown, value: T): void {
  try {
    const result = listener(value);
    if (result !== null && typeof result === 'object' && typeof (result as PromiseLike<unknown>).then === 'function') {
      (result as PromiseLike<unknown>).then(undefined, () => undefined);
    }
  } catch {
    // The listener's failure is its own.
  }
}

/** One listener's subscription; once stopped it gets nothing more. */
interface Subscription<T> {
  readonly listener: (value: T) => void;
  active: boolean;
  /** For the agent's audio: how many chunks had been queued when it subscribed. */
  readonly since: number;
}

/** A value waiting to be delivered: copied for each listener it reaches, to those `to` admits. */
interface Delivery<T> {
  readonly value: T;
  readonly copy: (value: T) => T;
  readonly to?: (subscription: Subscription<T>) => boolean;
  /** Delivered while the notifier closes: the session's last word on a chunk. */
  readonly final?: boolean;
}

/**
 * Hands values to subscriptions one value at a time, in order: a value emitted while another is delivered (by one of
 * its listeners) waits until every listener has had the one before it.
 */
class Notifier<T> {
  private readonly subscriptions = new Set<Subscription<T>>();
  private readonly waiting: Array<Delivery<T>> = [];
  private delivering = false;
  /** Set once a close was asked for: only final values are delivered from then on. */
  private closing = false;
  private closed = false;

  /** How many subscriptions are active. */
  get size(): number {
    return this.subscriptions.size;
  }

  /** Adds a subscription; the returned function stops it, once. */
  subscribe(listener: (value: T) => void, since = 0): () => void {
    const subscription: Subscription<T> = { listener, active: true, since };
    this.subscriptions.add(subscription);
    return () => {
      subscription.active = false;
      this.subscriptions.delete(subscription);
    };
  }

  /** Delivers a value to the active subscriptions `to` admits, each a copy of its own. */
  emit(value: T, copy: (value: T) => T, to?: (subscription: Subscription<T>) => boolean): void {
    if (this.closing || this.closed) return;
    this.waiting.push({ value, copy, ...(to ? { to } : {}) });
    this.drain();
  }

  /**
   * Delivers what was emitted before the close and the final values, then stops every subscription. Asked for while a
   * value is delivered, the rest of that value reaches no one.
   */
  close(finals: ReadonlyArray<Omit<Delivery<T>, 'final'>> = []): void {
    if (this.closing || this.closed) return;
    this.closing = true;
    const waiting = this.waiting.splice(0, this.waiting.length);
    for (const delivery of [...waiting, ...finals]) this.waiting.push({ ...delivery, final: true });
    this.drain();
  }

  /** Delivers what waits, unless a delivery is under way (it delivers it), then finishes a close. */
  private drain(): void {
    if (this.delivering) return;
    this.delivering = true;
    try {
      while (this.waiting.length) {
        const delivery = this.waiting.shift()!;
        for (const subscription of [...this.subscriptions]) {
          // A listener stopped, or a close asked for, during this delivery gets nothing more of it.
          if (!subscription.active || (this.closing && !delivery.final)) continue;
          if (delivery.to && !delivery.to(subscription)) continue;
          call(subscription.listener, delivery.copy(delivery.value));
        }
      }
    } finally {
      this.delivering = false;
    }
    if (this.closing && !this.closed) {
      this.closed = true;
      for (const subscription of this.subscriptions) subscription.active = false;
      this.subscriptions.clear();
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

/** A frame and its samples, copied for one listener. */
const copyFrame = (frame: CallAudioFrame): CallAudioFrame => ({ ...frame, pcm: frame.pcm.slice() });

/** An output event, copied for one listener. */
const copyOutput = (event: CallOutputAudioEvent): CallOutputAudioEvent =>
  event.type === 'queued' ? { ...event, frame: copyFrame(event.frame), generation: { ...event.generation } } : { ...event, generation: { ...event.generation } };

/** A chunk queued and not yet played or cleared, as its listeners heard it. */
interface Outstanding {
  readonly generation: Readonly<VoiceGeneration>;
  readonly playbackSequence: number;
  /** Its place among the timeline's queued chunks: a listener that subscribed after it heard nothing of it. */
  readonly frameSequence: number;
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
  private readonly inbound = new Notifier<CallAudioFrame>();
  private readonly outbound = new Notifier<CallOutputAudioEvent>();
  private inboundSequence = 0;
  private inboundEnd = 0;
  /** The first caller frame placed: its timestamp, on the transport's clock, and its position on the timeline. */
  private anchor?: { timestamp: number; position: number };
  /** How many of the agent's chunks were queued while someone listened. */
  private outboundSequence = 0;
  private playedEnd = 0;
  /** The chunks queued while someone listened and not yet played or cleared, by generation and sequence. */
  private readonly outstanding = new Map<string, Outstanding>();
  private closed = false;
  private readonly onAudio = (frame: AudioFrame): void => this.place(frame);

  /**
   * Starts a timeline at the current time.
   *
   * @param transport - The session's transport: the caller's frames are its `'audio'` events.
   * @param now - The wall clock, in epoch milliseconds.
   */
  constructor(private readonly transport: IStreamTransport, private readonly now: () => number = Date.now) {
    this.id = randomUUID();
    this.origin = now();
  }

  /**
   * The playback queue observer that reports the agent's chunks on this timeline. Played intervals are tracked whether
   * or not anyone listens, so a listener added during a call reads the same timeline.
   */
  readonly playback: PlaybackObserver = {
    queued: (view, generation, sequence) => {
      if (this.closed || !this.outbound.size || !validRate(view.sampleRate)) return;
      // Provisional: the chunk plays no earlier than now, and no earlier than the end of what played before it.
      const frameSequence = ++this.outboundSequence;
      const frame: CallAudioFrame = {
        pcm: pcmSamples(view),
        sampleRate: view.sampleRate,
        timelineId: this.id,
        startSample: Math.max(this.position(this.now()), this.playedEnd),
        sequence: frameSequence,
      };
      this.outstanding.set(this.chunkKey(generation, sequence), { generation: { ...generation }, playbackSequence: sequence, frameSequence });
      this.outbound.emit({ type: 'queued', frame, generation: { ...generation }, playbackSequence: sequence }, copyOutput);
    },
    played: (receipt: PlaybackReceipt) => {
      if (this.closed || !validRate(receipt.sampleRate)) return;
      const length = Math.round(receipt.playedSamples * CALL_TIMELINE_SAMPLE_RATE / receipt.sampleRate);
      if (!Number.isSafeInteger(length) || length < 0) return;
      // The chunk finished playing as the transport acknowledged it.
      const startSample = Math.max(this.position(this.now()) - length, this.playedEnd);
      this.playedEnd = startSample + length;
      const chunk = this.takeOutstanding(receipt.generation, receipt.sequence);
      if (!chunk) return;
      this.outbound.emit(
        {
          type: 'played',
          timelineId: this.id,
          startSample,
          generation: { ...receipt.generation },
          playbackSequence: receipt.sequence,
          playedSamples: receipt.playedSamples,
          sampleRate: receipt.sampleRate,
        },
        copyOutput,
        (subscription) => subscription.since < chunk.frameSequence,
      );
    },
    cleared: (generation: Readonly<VoiceGeneration>, sequence: number) => {
      if (this.closed) return;
      const chunk = this.takeOutstanding(generation, sequence);
      if (!chunk) return;
      this.outbound.emit(this.clearedEvent(chunk), copyOutput, (subscription) => subscription.since < chunk.frameSequence);
    },
  };

  /**
   * Listens for the caller's frames, from the next one on: mono PCM16 at the frame's own rate, placed by its capture
   * time. Frames with no samples, a rate that is not a positive finite number, a timestamp that is not finite, or a
   * place or length past the timeline's safe range are skipped.
   *
   * @returns Stops the listener.
   * @throws {Error} Once the timeline is closed.
   */
  onInbound(listener: (frame: CallAudioFrame) => void): () => void {
    if (this.closed) throw new Error('The session has ended');
    if (!this.inbound.size) this.transport.on('audio', this.onAudio);
    const stop = this.inbound.subscribe(listener);
    return () => {
      stop();
      if (!this.inbound.size) this.transport.off('audio', this.onAudio);
    };
  }

  /**
   * Listens for the agent's chunks queued from now on, and their outcome, as the observed playback queues queue, play
   * and clear them.
   *
   * @returns Stops the listener.
   * @throws {Error} Once the timeline is closed.
   */
  onOutbound(listener: (event: CallOutputAudioEvent) => void): () => void {
    if (this.closed) throw new Error('The session has ended');
    return this.outbound.subscribe(listener, this.outboundSequence);
  }

  /**
   * Ends the timeline with its session: each of the agent's chunks still unplayed is reported `cleared` to those who
   * heard it queued, then every listener stops and the transport's frames are no longer read.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.transport.off('audio', this.onAudio);
    const finals = [...this.outstanding.values()].map((chunk) => ({
      value: this.clearedEvent(chunk),
      copy: copyOutput,
      to: (subscription: Subscription<CallOutputAudioEvent>) => subscription.since < chunk.frameSequence,
    }));
    this.outstanding.clear();
    this.inbound.close();
    this.outbound.close(finals);
  }

  /** The position of a wall-clock time, in timeline samples; never before the timeline's start. */
  private position(epochMs: number): number {
    return Math.max(0, Math.round((epochMs - this.origin) * SAMPLES_PER_MS));
  }

  /** The key of a chunk: its generation and its sequence in it. */
  private chunkKey(generation: Readonly<VoiceGeneration>, sequence: number): string {
    return JSON.stringify([generation.workerGeneration, generation.inferenceGeneration, generation.transportEpoch, sequence]);
  }

  /** Takes a chunk out of the outstanding ones, if listeners heard it queued. */
  private takeOutstanding(generation: Readonly<VoiceGeneration>, sequence: number): Outstanding | undefined {
    const key = this.chunkKey(generation, sequence);
    const chunk = this.outstanding.get(key);
    if (chunk) this.outstanding.delete(key);
    return chunk;
  }

  /** The `cleared` event of a chunk. */
  private clearedEvent(chunk: Outstanding): CallOutputAudioEvent {
    return { type: 'cleared', timelineId: this.id, generation: { ...chunk.generation }, playbackSequence: chunk.playbackSequence };
  }

  /** Places one of the caller's frames on the timeline and hands it to the listeners. */
  private place(frame: AudioFrame): void {
    if (this.closed || !this.inbound.size) return;
    if (!frame || !(frame.samples instanceof Float32Array) || !validRate(frame.sampleRate) || typeof frame.timestamp !== 'number' || !Number.isFinite(frame.timestamp)) return;
    const mono = monoSamples(frame);
    if (!mono.length) return;
    const anchor = this.anchor ?? { timestamp: frame.timestamp, position: this.position(this.now()) };
    const stamped = anchor.position + Math.round((frame.timestamp - anchor.timestamp) * SAMPLES_PER_MS);
    const startSample = Math.max(stamped, this.inboundEnd, 0);
    const length = Math.round(mono.length * CALL_TIMELINE_SAMPLE_RATE / frame.sampleRate);
    // A frame whose place or length cannot be counted exactly is skipped, so it moves no later frame.
    if (!Number.isSafeInteger(startSample) || !Number.isSafeInteger(length) || !Number.isSafeInteger(startSample + length)) return;
    this.anchor = anchor;
    this.inboundEnd = startSample + length;
    this.inbound.emit({ pcm: floatToPcm16(mono), sampleRate: frame.sampleRate, timelineId: this.id, startSample, sequence: ++this.inboundSequence }, copyFrame);
  }
}
