/**
 * @module voice/node/connectLiveKitDevice
 *
 * Joins a LiveKit room from Node as the user, on the machine's microphone and speaker: the microphone is published as
 * the participant's audio track, and the agent's audio tracks play on the speaker. A command-line program talks this
 * way to an agent running in the room (a LiveKit Agents job, or a `createVoiceSession` with `{ kind: 'livekit' }`),
 * the same room a browser page would join. It runs on `@livekit/rtc-node`, the optional peer the LiveKit transport
 * uses, loaded when it is called.
 */
import { loadLiveKitRtc, type LiveKitAudioStreamReaderLike, type LiveKitRtcModule } from '../../hearing/LiveKitRoomAudioSource.js';
import { loadLiveKitPublishingRtc, type LiveKitPublishingSource } from '../../voice-pipeline/LiveKitAudioPublisher.js';
import type { ModuleImporter } from '../../speech/probe.js';
import type { NodeAudioBackend } from './backends.js';

/** A remote participant, as rtc-node reports one. */
interface DeviceParticipantLike {
  readonly identity: string;
  readonly trackPublications: ReadonlyMap<string, { readonly kind?: number; readonly track?: unknown }>;
}

/** The members of rtc-node's `Room` the device join uses. */
export interface LiveKitDeviceRoomLike {
  connect(url: string, token: string, options?: { autoSubscribe?: boolean }): Promise<unknown>;
  disconnect(): Promise<unknown>;
  readonly remoteParticipants: ReadonlyMap<string, DeviceParticipantLike>;
  readonly localParticipant?: { publishTrack(track: unknown, options: unknown): Promise<unknown> };
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
}

/** Options of {@link connectLiveKitDevice}. */
export interface ConnectLiveKitDeviceOptions {
  /** The LiveKit server's URL. */
  url: string;
  /** The user's access token. */
  token: string;
  /** The microphone and speaker. */
  backend: NodeAudioBackend;
  /** Plays only this participant's audio; unset, every remote audio track plays. */
  agentIdentity?: string;
  /** How rtc-node is imported; the default is a dynamic import. */
  importer?: ModuleImporter;
  /**
   * The rate the microphone is published at.
   * @defaultValue 16000
   */
  sampleRate?: number;
}

/** A joined room, and how to leave it. */
export interface LiveKitDevice {
  /** The connected room, for a program that reads its participants or events. */
  readonly room: LiveKitDeviceRoomLike;
  /** Stops the microphone and the speaker, frees the devices and leaves the room. */
  close(): Promise<void>;
}

/**
 * Joins a LiveKit room as the user: connects, publishes the microphone as an audio track, and plays the agent's audio
 * tracks (those already subscribed and those subscribed later) on the speaker.
 *
 * @throws When rtc-node cannot be loaded, the room refuses the connection or the track cannot be published; what was
 *   started is stopped and the room is left.
 */
export async function connectLiveKitDevice(options: ConnectLiveKitDeviceOptions): Promise<LiveKitDevice> {
  const rtc = await loadLiveKitRtc(options.importer) as LiveKitRtcModule & { Room?: new () => LiveKitDeviceRoomLike };
  const publishing = await loadLiveKitPublishingRtc(async () => rtc);
  if (typeof rtc.Room !== 'function') throw new Error('livekit room SDK unavailable');
  const sampleRate = options.sampleRate ?? 16_000;
  const { backend } = options;
  const room = new rtc.Room();
  const readers = new Set<LiveKitAudioStreamReaderLike>();
  const played = new Set<unknown>();
  let source: LiveKitPublishingSource | undefined;
  let closed = false;

  /** Plays one remote audio track on the speaker until it ends or the device closes. */
  const play = (track: unknown, kind: number | undefined, participant: DeviceParticipantLike): void => {
    if (closed || kind !== rtc.TrackKind.KIND_AUDIO || played.has(track)) return;
    if (options.agentIdentity !== undefined && participant.identity !== options.agentIdentity) return;
    played.add(track);
    const reader = new rtc.AudioStream(track, { sampleRate: 48_000, numChannels: 1 }).getReader();
    readers.add(reader);
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done || closed || !value) break;
          await backend.play(value.data, value.sampleRate);
        }
      } catch {
        // A track that goes away ends its stream; nothing of it is left to play.
      } finally {
        readers.delete(reader);
        played.delete(track);
      }
    })();
  };
  const onTrack = (track: unknown, publication: { kind?: number } | undefined, participant: DeviceParticipantLike): void => play(track, publication?.kind, participant);

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    room.off(rtc.RoomEvent.TrackSubscribed, onTrack);
    await Promise.allSettled([...readers].map((reader) => reader.cancel()));
    await backend.release().catch(() => {});
    await source?.close().catch(() => {});
    await room.disconnect().catch(() => {});
  };

  try {
    await room.connect(options.url, options.token, { autoSubscribe: true });
    const local = room.localParticipant;
    if (!local) throw new Error('livekit room has no local participant');
    const microphone = new publishing.AudioSource(sampleRate, 1, 1000);
    source = microphone;
    const track = publishing.LocalAudioTrack.createAudioTrack('microphone', microphone);
    const publishOptions = new publishing.TrackPublishOptions();
    publishOptions.source = publishing.TrackSource.SOURCE_MICROPHONE;
    await local.publishTrack(track, publishOptions);
    // Frames are captured one after another, in the order the microphone gave them.
    let capturing: Promise<void> = Promise.resolve();
    await backend.startCapture((pcm) => {
      // rtc-node takes a frame whose samples own their whole buffer.
      const data = pcm.byteOffset === 0 && pcm.buffer.byteLength === pcm.byteLength ? pcm : pcm.slice();
      capturing = capturing.then(() => microphone.captureFrame(new publishing.AudioFrame(data, sampleRate, 1, data.length))).catch(() => {});
    }, { sampleRate });
    room.on(rtc.RoomEvent.TrackSubscribed, onTrack);
    for (const participant of room.remoteParticipants.values()) {
      for (const publication of participant.trackPublications.values()) if (publication.track) play(publication.track, publication.kind, participant);
    }
    return { room, close };
  } catch (error) {
    await close();
    throw error;
  }
}
