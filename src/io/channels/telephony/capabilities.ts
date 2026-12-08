/**
 * @fileoverview The capability seam for phone packs: what a call capability (call transfer, voicemail, recording, hold)
 * is given about a live call, how a pack declares one, and the error a flow gets when a call cannot have it.
 *
 * A pack registers a {@link CallCapabilityPayload} under the extension kind `call-capability`; `CallManager` creates it
 * for a call on first use (`useCapability`) with a {@link CallCapabilityContext}, and keeps it for the call. A pack adds
 * its API to {@link CallCapabilityRegistry} by module augmentation, so `useCapability` is typed by name:
 *
 * ```typescript
 * declare module '@framers/agentos/io/channels/telephony' {
 *   interface CallCapabilityRegistry { 'call-hold': CallHoldApi }
 * }
 * ```
 *
 * @module @framers/agentos/io/channels/telephony/capabilities
 */

import type { ILogger } from '../../../core/logging/ILogger.js';
import type { TransportDtmfEvent } from '../../voice-pipeline/dtmf.js';
import type { VoiceGeneration } from '../../voice-pipeline/types.js';
import type { ICallControl } from './ICallControl.js';

/** The media path of a call: a LiveKit room, a carrier media stream, or carrier webhooks alone. */
export type CallTransportKind = 'livekit' | 'carrier-stream' | 'webhook';

/** Audio of a call on one session timeline: `startSample` counts 48000 Hz samples from the timeline's start, gaps included. */
export interface CallAudioFrame {
  /** Mono PCM16 samples. */
  pcm: Int16Array;
  /** The samples' rate. */
  sampleRate: number;
  /** The timeline the frame is on. */
  timelineId: string;
  /** Where the frame starts on the timeline, in 48000 Hz samples. */
  startSample: number;
  /** The frame's place among the frames of its direction. */
  sequence: number;
}

/** The agent's audio as it is queued, played and cleared: only `played` audio was heard. */
export type CallOutputAudioEvent =
  | { type: 'queued'; frame: CallAudioFrame; generation: Readonly<VoiceGeneration>; playbackSequence: number }
  | { type: 'played'; timelineId: string; startSample: number; generation: Readonly<VoiceGeneration>; playbackSequence: number; playedSamples: number; sampleRate: number }
  | { type: 'cleared'; timelineId: string; generation: Readonly<VoiceGeneration>; playbackSequence: number };

/**
 * The media of a call a host attaches to its `CallManager` (`attachCallMedia`): the transport carrying it and what that
 * transport can do. A call with none attached is a `webhook` call: it speaks through the provider and takes keys from
 * its webhooks.
 */
export interface CallMediaPath {
  /** The kind of media path. */
  kind: CallTransportKind;
  /** The transport itself (a `LiveKitStreamTransport`, a `TelephonyStreamTransport`, a room), for packs that know it. */
  handle: unknown;
  /** The SIP participant's identity in a LiveKit room. */
  participantIdentity?: string;
  /**
   * Speaks text on the call and settles once it has played. Without it, a capability's `say` is refused on this path
   * (`capability_unavailable`): the provider's `playTts` would go around the path.
   */
  say?(text: string): Promise<void>;
  /** Plays audio, a URL or PCM16 chunks, on the call and settles once it has played or the signal aborts. */
  playAudio?(source: string | AsyncIterable<Int16Array>, options?: { loop?: boolean; signal?: AbortSignal }): Promise<void>;
  /** Listens for the caller's keys on this path; the call's webhook keys (`call:dtmf`) when absent. */
  onDtmf?(listener: (event: TransportDtmfEvent) => void): () => void;
  /** Listens for the caller's audio, on one timeline with gaps kept. */
  onInboundAudio?(listener: (frame: CallAudioFrame) => void): () => void;
  /** Listens for the agent's audio as it is queued, played and cleared. */
  onOutboundAudio?(listener: (event: CallOutputAudioEvent) => void): () => void;
}

/** What a call capability is given about the live call it is created for. */
export interface CallCapabilityContext {
  /** The call's id in its `CallManager`. */
  callId: string;
  /**
   * The call's id at its carrier, as `ICallControl`'s methods take it, once the carrier has given one: read it as each
   * step runs, since a request can bind to its call leg later.
   */
  readonly providerCallId?: string;
  /** The call's provider (`twilio`, `telnyx`, `plivo`, `livekit`, ...). */
  provider: string;
  /** The call's media path, as it is when read: a path attached or detached after the capability was created counts. */
  readonly transport: { kind: CallTransportKind; handle: unknown; participantIdentity?: string };
  /** The call control the call's provider offers; `capabilities` is empty when it offers none. */
  control: ICallControl;
  /** The caller's audio; refused with `capability_unavailable` when the media path does not report it. */
  onInboundAudio?(listener: (frame: CallAudioFrame) => void): () => void;
  /** The agent's audio; refused with `capability_unavailable` when the media path does not report it. */
  onOutboundAudio?(listener: (event: CallOutputAudioEvent) => void): () => void;
  /**
   * Speaks text on the call, through the media path's `say`, or through the provider's `playTts` on a call with no media
   * path, and records it as the call's speech. A media path without `say` refuses it with `capability_unavailable`. Like
   * every step here but `onDtmf` and `record`, it throws once the call is no longer live.
   */
  say(text: string): Promise<void>;
  /** Plays audio on the call; refused with `capability_unavailable` on a path that cannot. */
  playAudio(source: string | AsyncIterable<Int16Array>, options?: { loop?: boolean; signal?: AbortSignal }): Promise<void>;
  /** Listens for the caller's keys. Keys can be a PIN: never log them. */
  onDtmf(listener: (event: TransportDtmfEvent) => void): () => void;
  /**
   * Records a step of the capability as a `call:capability` event of the call's manager: a kind, a time and ids, never
   * content (no words, keys, audio or recording URIs).
   */
  record(entry: { kind: string; at?: number; data?: Record<string, string | number | boolean> }): void;
  /** Hangs up the call. */
  hangup(reason?: string): Promise<void>;
  /** Aborts when the call ends: a capability stops its work then. */
  signal: AbortSignal;
  /** The host's logger, for content-free lines. */
  logger?: ILogger;
}

/**
 * A call capability a pack offers: its name, the providers and media paths it works on, and its factory. The factory
 * imports the pack's SDK, so a registered pack costs nothing until a call uses it.
 */
export interface CallCapabilityPayload {
  /** The capability's name, its key in {@link CallCapabilityRegistry} (`call-transfer`, `call-hold`, ...). */
  capability: string;
  /** The package that offers it, named in the error a call that cannot have it gets. */
  package?: string;
  /** The providers it works with; every provider when unset. */
  providers?: readonly string[];
  /** The media paths it works on; every path when unset. */
  transports?: readonly CallTransportKind[];
  /** Creates the capability's API for one call. */
  create(context: CallCapabilityContext): Promise<unknown>;
}

/**
 * The APIs of the call capabilities, by name. Packs add theirs by module augmentation; `CallManager.useCapability` is
 * typed by it.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface CallCapabilityRegistry {}

/** A call that cannot have a capability: no pack offers it, or the pack does not work with the call's provider or path. */
export class CallCapabilityUnavailableError extends Error {
  /** Always `capability_unavailable`. */
  readonly code = 'capability_unavailable' as const;
  /** The package that offers the capability, when one does. */
  readonly package?: string;

  /**
   * @param capability - The capability asked for.
   * @param reason - Why the call cannot have it.
   * @param pack - The package that offers it, when one does.
   */
  constructor(
    readonly capability: string,
    readonly reason: 'not-installed' | 'unsupported-provider' | 'unsupported-transport',
    pack?: string
  ) {
    super(
      reason === 'not-installed'
        ? `No installed pack offers the call capability '${capability}'${pack ? `: install ${pack}` : ''}`
        : `The call capability '${capability}'${pack ? ` (${pack})` : ''} does not work with this call's ${reason === 'unsupported-provider' ? 'provider' : 'media path'}`
    );
    this.name = 'CallCapabilityUnavailableError';
    if (pack !== undefined) this.package = pack;
  }
}
