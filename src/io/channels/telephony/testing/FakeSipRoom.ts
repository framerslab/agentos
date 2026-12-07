/**
 * @fileoverview A fake LiveKit room with one phone caller for tests: a structural room and a structural
 * `@livekit/rtc-node` module that a `LiveKitStreamTransport` runs on, with helpers that make the caller speak, press
 * keys and hang up, and a record of what the agent played, cleared and sent.
 *
 * @module @framers/agentos/io/channels/telephony/testing/FakeSipRoom
 */

import { EventEmitter } from 'node:events';
import type {
  LiveKitAudioFrameLike,
  LiveKitAudioStreamLike,
  LiveKitAudioStreamReaderLike,
  LiveKitLocalParticipantLike,
  LiveKitParticipantLike,
  LiveKitRoomLike,
  LiveKitRtcModule,
  LiveKitSendTextOptions,
  LiveKitTextStreamHandler,
  LiveKitTrackLike,
} from '../../../hearing/LiveKitRoomAudioSource.js';
import type {
  LiveKitPublishingRtc,
  LiveKitPublishingSource,
  LiveKitPublishingTrack,
  PublishedAudioFrame,
} from '../../../voice-pipeline/LiveKitAudioPublisher.js';
import { dtmfCode } from '../../../voice-pipeline/dtmf.js';

/** rtc-node's `TrackKind.KIND_AUDIO`. */
const KIND_AUDIO = 1;
/** rtc-node's `TrackSource.SOURCE_MICROPHONE`. */
const SOURCE_MICROPHONE = 2;
/** rtc-node's `ParticipantKind.SIP`. */
const PARTICIPANT_KIND_SIP = 3;
/** rtc-node's `DisconnectReason.CLIENT_INITIATED`: the participant left by itself, as a caller who hangs up does. */
const CLIENT_INITIATED = 1;
/** The length of the frames a stream delivers when its reader names none, in milliseconds. */
const DEFAULT_FRAME_MS = 10;

/** Options for {@link FakeSipRoom}. */
export interface FakeSipRoomOptions {
  /** The caller's identity in the room (default `sip_caller`). */
  callerIdentity?: string;
  /**
   * The caller's attributes, over the fake's own (`sip.callID` `SCL_00000000000000000000`, `sip.callStatus` `active`,
   * `sip.phoneNumber` `+15550000002`, `sip.trunkPhoneNumber` `+15550000001`). Use fake numbers only.
   */
  attributes?: Record<string, string>;
  /**
   * When the agent's audio counts as heard: `instant` (default) as the track takes each frame, so a wait for playout
   * resolves at once; `manual` only when the test calls {@link FakeSipRoom.playOut}, so a test can interrupt audio
   * that is still queued.
   */
  playout?: 'instant' | 'manual';
}

/** One frame of the agent's audio: its samples and their rate. */
export interface FakeSipRoomAudio {
  /** Samples in the frame. */
  samples: number;
  /** The frame's sample rate. */
  sampleRate: number;
}

/** One text stream the agent's participant sent to the room. */
export interface FakeSipRoomText {
  /** The stream's text. */
  text: string;
  /** The stream's topic. */
  topic?: string;
  /** The stream's attributes. */
  attributes?: Record<string, string>;
  /** The identities the stream was sent to. */
  destinationIdentities?: string[];
}

/** The structural `@livekit/rtc-node` module of a {@link FakeSipRoom}: the parts a transport reads and publishes with. */
export type FakeSipRoomRtc = LiveKitRtcModule & LiveKitPublishingRtc;

/** A caller's track as the fake room names it. */
interface CallerTrack extends LiveKitTrackLike {
  readonly sid: string;
}

/** The caller's microphone publication; `track` is unset once the caller left. */
interface CallerPublication {
  readonly kind: number;
  readonly source: number;
  track?: CallerTrack;
}

/** The caller as the fake room holds it: rtc-node's remote participant, with the reason it left once it has. */
interface Caller {
  readonly identity: string;
  readonly kind: number;
  attributes: Record<string, string>;
  readonly trackPublications: Map<string, CallerPublication>;
  /** rtc-node's `Participant.disconnectReason`, set when the caller leaves. */
  disconnectReason?: number;
}

/** What the room, its rtc module and the helpers share. */
interface RoomState {
  readonly track: CallerTrack;
  readonly streams: Set<CallerAudioStream>;
  /** Audio said before any reader opened the caller's track, delivered to the first stream opened. */
  early: Array<{ pcm16: Int16Array; sampleRate: number }>;
  readonly manual: boolean;
  /** The agent's frames on its track and not yet played out (`manual` playout). */
  readonly queued: FakeSipRoomAudio[];
  /** The agent's frames that played out. */
  readonly played: FakeSipRoomAudio[];
  readonly texts: FakeSipRoomText[];
  /** The waits for the agent's audio to play out. */
  playing: Array<() => void>;
  cleared: number;
  keys: string;
  connected: boolean;
  gone: boolean;
}

/** Linear-interpolation resampling of mono PCM16; enough for a fake, where lengths matter and fidelity does not. */
function resample(data: Int16Array, from: number, to: number): Int16Array {
  if (from === to || data.length === 0) return data;
  const length = Math.max(1, Math.round((data.length * to) / from));
  const out = new Int16Array(length);
  const step = from / to;
  for (let i = 0; i < length; i++) {
    const at = i * step;
    const left = Math.min(data.length - 1, Math.floor(at));
    const right = Math.min(data.length - 1, left + 1);
    out[i] = Math.round(data[left] + (data[right] - data[left]) * (at - left));
  }
  return out;
}

/** What a read of a stream resolves to. */
type StreamRead = { done: boolean; value?: LiveKitAudioFrameLike };

/** An `AudioStream` of the caller's track: frames queue until the reader takes them, and the stream ends with the track. */
class CallerAudioStream implements LiveKitAudioStreamLike {
  private readonly queue: LiveKitAudioFrameLike[] = [];
  private readonly reads: Array<(result: StreamRead) => void> = [];
  private ended = false;

  constructor(
    readonly sampleRate: number | undefined,
    readonly frameSizeMs: number | undefined,
  ) {}

  /** Delivers PCM16 as frames of the stream's rate and frame length. */
  deliver(pcm16: Int16Array, sampleRate: number): void {
    if (this.ended) return;
    const rate = this.sampleRate ?? sampleRate;
    const data = resample(pcm16, sampleRate, rate);
    const size = Math.max(1, Math.floor((rate * (this.frameSizeMs ?? DEFAULT_FRAME_MS)) / 1000));
    for (let at = 0; at < data.length; at += size) {
      const samples = data.slice(at, at + size);
      const frame: LiveKitAudioFrameLike = { data: samples, sampleRate: rate, channels: 1, samplesPerChannel: samples.length };
      const read = this.reads.shift();
      if (read) read({ done: false, value: frame });
      else this.queue.push(frame);
    }
  }

  /** The track went away: frames already queued are still read, then the stream is done. */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const read of this.reads.splice(0)) read({ done: true });
  }

  getReader(): LiveKitAudioStreamReaderLike {
    return {
      read: (): Promise<StreamRead> => {
        const frame = this.queue.shift();
        if (frame) return Promise.resolve({ done: false, value: frame });
        if (this.ended) return Promise.resolve({ done: true });
        return new Promise<StreamRead>((resolve) => {
          this.reads.push(resolve);
        });
      },
      cancel: async (): Promise<void> => {
        this.queue.length = 0;
        this.end();
      },
      releaseLock: (): void => undefined,
    };
  }
}

/** Resolves every wait for the agent's audio to play out. */
function releasePlayout(state: RoomState): void {
  for (const done of state.playing.splice(0)) done();
}

/** Ends every stream of the caller's track and drops audio no reader took. */
function endStreams(state: RoomState): void {
  for (const stream of state.streams) stream.end();
  state.streams.clear();
  state.early = [];
}

/** The agent's participant: it records the text streams and keys it sends and accepts one published track. */
function buildLocalParticipant(state: RoomState): LiveKitLocalParticipantLike {
  const local = {
    identity: 'agent',
    attributes: {} as Record<string, string>,
    async sendText(text: string, options?: LiveKitSendTextOptions): Promise<unknown> {
      state.texts.push({ text, ...(options ?? {}) });
      return {};
    },
    async publishDtmf(_code: number, digit: string): Promise<void> {
      state.keys += digit;
    },
    async publishTrack(_track: LiveKitPublishingTrack, _options: { source: number }): Promise<{ sid: string; waitForSubscription(): Promise<void> }> {
      return { sid: 'TR_AGENT000000000', waitForSubscription: async (): Promise<void> => undefined };
    },
    async unpublishTrack(_sid: string, _stopOnUnpublish?: boolean): Promise<void> {
      return undefined;
    },
    /** As rtc-node's: sets the keys given and leaves the others. */
    async setAttributes(attributes: Record<string, string>): Promise<void> {
      local.attributes = { ...local.attributes, ...attributes };
    },
  };
  return local;
}

/** The structural rtc module: streams of the caller's track, and the source the agent's track plays through. */
function buildRtc(state: RoomState): FakeSipRoomRtc {
  class AudioStream extends CallerAudioStream {
    constructor(track: unknown, options: { sampleRate?: number; numChannels?: number; frameSizeMs?: number }) {
      super(options.sampleRate, options.frameSizeMs);
      // A stream on a track that is gone, or on another track, is done at once.
      if (track !== state.track || state.gone || !state.connected) {
        this.end();
        return;
      }
      state.streams.add(this);
      for (const { pcm16, sampleRate } of state.early.splice(0)) this.deliver(pcm16, sampleRate);
    }
  }

  class AudioFrame implements PublishedAudioFrame {
    constructor(
      readonly data: Int16Array,
      readonly sampleRate: number,
      readonly channels: number,
      readonly samplesPerChannel: number,
    ) {}
  }

  class AudioSource implements LiveKitPublishingSource {
    private closed = false;

    constructor(
      readonly sampleRate: number,
      readonly channels: number,
      readonly queueSizeMs: number,
    ) {}

    async captureFrame(frame: PublishedAudioFrame): Promise<void> {
      if (this.closed) throw new Error('AudioSource is closed');
      const audio = { samples: frame.samplesPerChannel, sampleRate: frame.sampleRate };
      if (state.manual) state.queued.push(audio);
      else state.played.push(audio);
    }

    waitForPlayout(): Promise<void> {
      if (state.queued.length === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        state.playing.push(resolve);
      });
    }

    /** As rtc-node's does: drops what is queued and releases the waits, which a caller must not count as playback. */
    clearQueue(): void {
      state.cleared += 1;
      state.queued.length = 0;
      releasePlayout(state);
    }

    async close(): Promise<void> {
      this.closed = true;
      state.queued.length = 0;
      releasePlayout(state);
    }
  }

  class AudioResampler {
    constructor(
      private readonly input: number,
      private readonly output: number,
      _channels: number,
    ) {}

    push(frame: PublishedAudioFrame): PublishedAudioFrame[] {
      const data = resample(frame.data, this.input, this.output);
      return [new AudioFrame(data, this.output, 1, data.length)];
    }

    flush(): PublishedAudioFrame[] {
      return [];
    }

    close(): void {}
  }

  class TrackPublishOptions {
    source = 0;
  }

  return {
    AudioStream,
    RoomEvent: { TrackSubscribed: 'trackSubscribed', Disconnected: 'disconnected', DtmfReceived: 'dtmfReceived' },
    TrackKind: { KIND_AUDIO },
    TrackSource: { SOURCE_MICROPHONE },
    AudioSource,
    AudioFrame,
    AudioResampler,
    LocalAudioTrack: { createAudioTrack: (): LiveKitPublishingTrack => ({ close: async (): Promise<void> => undefined }) },
    TrackPublishOptions,
  };
}

/**
 * A LiveKit room with one phone caller, for tests. {@link room} has the shape a `LiveKitStreamTransport` takes and
 * {@link rtc} the shape of the `@livekit/rtc-node` module it reads and publishes with, so a transport runs on the
 * fake with no LiveKit server and no native module. The caller is a participant of kind SIP carrying the `sip.`
 * attributes LiveKit SIP sets; {@link sayPcm}, {@link pressKey} and {@link hangup} are what the caller does, and
 * {@link heard}, {@link clears}, {@link keysSent} and {@link textSent} are what the agent did. Every identity in it is
 * plainly fake.
 *
 * @example
 * ```typescript
 * const fake = new FakeSipRoom();
 * const transport = new LiveKitStreamTransport({ room: fake.room, rtc: fake.rtc, participant: 'first', sampleRate: 16000 });
 * transport.on('dtmf', (event) => console.log(event.digit, event.source)); // '1', 'room'
 * fake.pressKey('1');
 * fake.hangup();
 * ```
 */
export class FakeSipRoom {
  /** The room: hand it to a `LiveKitStreamTransport` as `room`. */
  readonly room: LiveKitRoomLike;
  /** The structural `@livekit/rtc-node` module: hand it to the transport as `rtc`. */
  readonly rtc: FakeSipRoomRtc;
  /** The caller's identity in the room. */
  readonly callerIdentity: string;

  private readonly emitter = new EventEmitter();
  private readonly caller: Caller;
  private readonly participants = new Map<string, Caller>();
  private readonly textHandlers = new Map<string, LiveKitTextStreamHandler>();
  private readonly state: RoomState;

  constructor(options: FakeSipRoomOptions = {}) {
    this.callerIdentity = options.callerIdentity ?? 'sip_caller';
    const state: RoomState = {
      track: { sid: 'TR_CALLER00000000' },
      streams: new Set(),
      early: [],
      manual: options.playout === 'manual',
      queued: [],
      played: [],
      texts: [],
      playing: [],
      cleared: 0,
      keys: '',
      connected: true,
      gone: false,
    };
    this.state = state;
    this.caller = {
      identity: this.callerIdentity,
      kind: PARTICIPANT_KIND_SIP,
      attributes: {
        'sip.callID': 'SCL_00000000000000000000',
        'sip.callStatus': 'active',
        'sip.phoneNumber': '+15550000002',
        'sip.trunkPhoneNumber': '+15550000001',
        ...options.attributes,
      },
      trackPublications: new Map<string, CallerPublication>([['PUB_CALLER', { kind: KIND_AUDIO, source: SOURCE_MICROPHONE, track: state.track }]]),
    };
    this.participants.set(this.callerIdentity, this.caller);
    const emitter = this.emitter;
    const textHandlers = this.textHandlers;
    this.room = {
      get isConnected(): boolean {
        return state.connected;
      },
      remoteParticipants: this.participants,
      localParticipant: buildLocalParticipant(state),
      on: (event: string, listener: (...args: unknown[]) => void): unknown => emitter.on(event, listener),
      off: (event: string, listener: (...args: unknown[]) => void): unknown => emitter.off(event, listener),
      registerTextStreamHandler: (topic: string, handler: LiveKitTextStreamHandler): void => {
        // As rtc-node's room does: one handler a topic.
        if (textHandlers.has(topic)) throw new Error(`A text stream handler for topic "${topic}" has already been set.`);
        textHandlers.set(topic, handler);
      },
      unregisterTextStreamHandler: (topic: string): void => {
        textHandlers.delete(topic);
      },
    };
    this.rtc = buildRtc(state);
  }

  /** The caller's participant in the room: kind SIP, with its `sip.` attributes, and `disconnectReason` once it left. */
  get participant(): LiveKitParticipantLike & { readonly disconnectReason?: number } {
    return this.caller;
  }

  /** The agent's audio the caller heard, a frame at a time: in `manual` playout, only what {@link playOut} released. */
  get heard(): readonly FakeSipRoomAudio[] {
    return this.state.played;
  }

  /** The agent's audio queued on its track and not yet played out; always empty in `instant` playout. */
  get pending(): readonly FakeSipRoomAudio[] {
    return this.state.queued;
  }

  /** How many times the agent cleared its track's queue, as an interruption does. */
  get clears(): number {
    return this.state.cleared;
  }

  /** The keys the agent sent to the room, in order. */
  get keysSent(): string {
    return this.state.keys;
  }

  /** The text streams the agent's participant sent, in order: control messages and transcription lines. */
  get textSent(): readonly FakeSipRoomText[] {
    return this.state.texts;
  }

  /** Whether the caller has left the room. */
  get callerLeft(): boolean {
    return this.state.gone;
  }

  /**
   * The caller speaks: PCM16 at `sampleRate`, delivered to every reader of the caller's track at the reader's own rate
   * and frame length (10 ms when the reader names none). Audio said before a reader opened the track is held and
   * delivered to the first one that does.
   */
  sayPcm(pcm16: Int16Array, sampleRate: number): void {
    const state = this.state;
    if (state.gone || !state.connected) return;
    if (state.streams.size === 0) {
      state.early.push({ pcm16, sampleRate });
      return;
    }
    for (const stream of state.streams) stream.deliver(pcm16, sampleRate);
  }

  /**
   * The caller presses one key: the room's `dtmfReceived` event with the key's RFC 4733 code.
   *
   * @throws {RangeError} When `digit` is not one of the sixteen telephone keys.
   */
  pressKey(digit: string): void {
    const code = dtmfCode(digit);
    if (this.state.gone || !this.state.connected) return;
    this.emitter.emit('dtmfReceived', code, digit, this.caller);
  }

  /**
   * The caller leaves the room: its `sip.callStatus` becomes `hangup`, its track is unsubscribed and its streams end,
   * and the room emits `participantDisconnected`. A second call changes nothing.
   *
   * @param disconnectReason - rtc-node's `DisconnectReason` for the departure (default 1, `CLIENT_INITIATED`, the
   *   caller hanging up; 4, `PARTICIPANT_REMOVED`, is the host removing the caller).
   */
  hangup(disconnectReason: number = CLIENT_INITIATED): void {
    const state = this.state;
    if (state.gone) return;
    state.gone = true;
    this.caller.attributes = { ...this.caller.attributes, 'sip.callStatus': 'hangup' };
    this.emitter.emit('participantAttributesChanged', { 'sip.callStatus': 'hangup' }, this.caller);
    const publication = this.caller.trackPublications.get('PUB_CALLER');
    if (publication?.track) {
      publication.track = undefined;
      this.emitter.emit('trackUnsubscribed', state.track, publication, this.caller);
    }
    endStreams(state);
    this.caller.disconnectReason = disconnectReason;
    this.participants.delete(this.callerIdentity);
    this.emitter.emit('participantDisconnected', this.caller);
  }

  /** In `manual` playout, plays out what the agent's track holds: it joins {@link heard} and every playout wait resolves. */
  playOut(): void {
    this.state.played.push(...this.state.queued.splice(0));
    releasePlayout(this.state);
  }

  /** The room disconnects: its streams end, playout waits resolve and it emits `disconnected`. */
  disconnect(): void {
    const state = this.state;
    if (!state.connected) return;
    state.connected = false;
    endStreams(state);
    releasePlayout(state);
    this.emitter.emit('disconnected');
  }
}
