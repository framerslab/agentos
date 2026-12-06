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
import { loadLiveKitPublishingRtc, type LiveKitPublishingSource, type LiveKitPublishingTrack } from '../../voice-pipeline/LiveKitAudioPublisher.js';
import type { ModuleImporter } from '../../speech/probe.js';
import type { NodeAudioBackend } from './backends.js';

/** rtc-node's `ParticipantKind.AGENT`. */
const PARTICIPANT_KIND_AGENT = 4;

/** A remote participant, as rtc-node reports one. */
interface DeviceParticipantLike {
  readonly identity: string;
  readonly kind?: number;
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
  /** The agent whose audio plays; unset, a participant of rtc-node's agent kind. */
  agentIdentity?: string;
  /**
   * A failure while the device is joined, with no audio in it: a speaker write that failed (that track stops, and the
   * agent's next track plays), a microphone lost, or a microphone frame the room's audio source refused (the device then
   * closes).
   */
  onError?: (error: Error) => void;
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
  /**
   * Stops the microphone and the speaker, frees the devices (once a microphone still starting has started), closes the
   * published track and then its source, and leaves the room. The room disconnecting (the server removed the
   * participant, or the connection was lost) runs the same teardown.
   */
  close(): Promise<void>;
}

/**
 * Joins a LiveKit room as the user: connects, publishes the microphone as an audio track, and plays the agent's audio
 * on the speaker: one track at a time, the newest of those already subscribed and subscribed later, replacing the one
 * before once that one has left the speaker and its queued audio is dropped.
 *
 * @throws When rtc-node cannot be loaded, the room refuses the connection or the track cannot be published, or the
 *   room disconnects or the microphone fails while the device joins; what was started is stopped and the room is left.
 */
export async function connectLiveKitDevice(options: ConnectLiveKitDeviceOptions): Promise<LiveKitDevice> {
  const rtc = await loadLiveKitRtc(options.importer) as LiveKitRtcModule & { Room?: new () => LiveKitDeviceRoomLike };
  const publishing = await loadLiveKitPublishingRtc(async () => rtc);
  if (typeof rtc.Room !== 'function') throw new Error('livekit room SDK unavailable');
  const sampleRate = options.sampleRate ?? 16_000;
  const { backend } = options;
  const room = new rtc.Room();
  let source: LiveKitPublishingSource | undefined;
  let track: LiveKitPublishingTrack | undefined;
  let closed = false;
  /** Why the device closed on its own, for a join it ends. */
  let ended: string | undefined;
  /** The microphone's start while it is in flight: the teardown frees the devices once it has settled, so a late start is freed. */
  let starting: Promise<unknown> | undefined;
  let closing: Promise<void> | undefined;
  /**
   * The one track playing: one speaker takes one stream, so a newer track of the agent's replaces it. `done` settles once
   * its loop has left the speaker.
   */
  let playing: { track: unknown; reader: LiveKitAudioStreamReaderLike; done: Promise<void> } | undefined;
  const report = (message: string, error: unknown): void => {
    try { options.onError?.(new Error(`${message}${error instanceof Error ? `: ${error.message}` : ''}`)); } catch { /* The host's handler is its own. */ }
  };
  const isAgent = (participant: DeviceParticipantLike): boolean => (options.agentIdentity !== undefined
    ? participant.identity === options.agentIdentity
    : participant.kind === PARTICIPANT_KIND_AGENT);

  /** Plays one of the agent's audio tracks on the speaker until it ends, another replaces it, or the device closes. */
  const play = (track: unknown, kind: number | undefined, participant: DeviceParticipantLike): void => {
    if (closed || kind !== rtc.TrackKind.KIND_AUDIO || playing?.track === track || !isAgent(participant)) return;
    const previous = playing;
    if (previous) void previous.reader.cancel().catch(() => {});
    const reader = new rtc.AudioStream(track, { sampleRate: 48_000, numChannels: 1 }).getReader();
    const entry = { track, reader, done: Promise.resolve() };
    playing = entry;
    entry.done = (async () => {
      // The track it replaces leaves the speaker first, and what that track left queued there is dropped, so the
      // newer audio starts at once and no two writes overlap.
      if (previous) {
        await previous.done;
        if (closed || playing !== entry) return;
        await backend.stopPlayback().catch(() => {});
      }
      for (;;) {
        let frame: Awaited<ReturnType<LiveKitAudioStreamReaderLike['read']>>;
        // A track that goes away ends its stream; nothing of it is left to play.
        try { frame = await reader.read(); } catch { break; }
        if (frame.done || closed || playing !== entry || !frame.value) break;
        try { await backend.play(frame.value.data, frame.value.sampleRate); } catch (error) {
          // The speaker failed: this track stops and its reader is let go; the agent's next track plays again.
          report('connectLiveKitDevice: the speaker failed', error);
          void reader.cancel().catch(() => {});
          break;
        }
      }
      if (playing === entry) playing = undefined;
    })();
  };
  const onTrack = (track: unknown, publication: { kind?: number } | undefined, participant: DeviceParticipantLike): void => play(track, publication?.kind, participant);

  // Every caller of close() waits for the one teardown.
  const close = (): Promise<void> => {
    closing ??= (async () => {
      closed = true;
      room.off(rtc.RoomEvent.TrackSubscribed, onTrack);
      room.off(rtc.RoomEvent.Disconnected, onDisconnected);
      const current = playing;
      playing = undefined;
      await current?.reader.cancel().catch(() => {});
      // A backend need not cancel a start in flight on release(): the release waits for it, so the devices it opens are freed.
      await starting?.catch(() => {});
      await backend.release().catch(() => {});
      // The track lets go of its native resources first; the source it was made on is closed after it.
      await track?.close(false).catch(() => {});
      await source?.close().catch(() => {});
      await room.disconnect().catch(() => {});
    })();
    return closing;
  };
  /** Ends the device on its own: the host is told why when `error` is given, and the teardown runs once. */
  const end = (reason: string, error?: unknown): void => {
    if (closed) return;
    ended = reason;
    if (error !== undefined) report(`connectLiveKitDevice: ${reason}`, error);
    void close();
  };
  // The server removed the participant or the connection was lost: capture stops and the devices are freed.
  const onDisconnected = (): void => end('the room disconnected');
  /** A join that the device's own end cut short fails rather than return a closing device. */
  const joining = (): void => {
    if (closed) throw new Error(`connectLiveKitDevice: ${ended ?? 'the device closed'} while the device joined`);
  };

  try {
    await room.connect(options.url, options.token, { autoSubscribe: true });
    room.on(rtc.RoomEvent.Disconnected, onDisconnected);
    const local = room.localParticipant;
    if (!local) throw new Error('livekit room has no local participant');
    const microphone = new publishing.AudioSource(sampleRate, 1, 1000);
    source = microphone;
    track = publishing.LocalAudioTrack.createAudioTrack('microphone', microphone);
    const publishOptions = new publishing.TrackPublishOptions();
    publishOptions.source = publishing.TrackSource.SOURCE_MICROPHONE;
    await local.publishTrack(track, publishOptions);
    joining();
    // Frames are captured one after another, in the order the microphone gave them.
    let capturing: Promise<void> = Promise.resolve();
    starting = backend.startCapture((pcm) => {
      if (closed) return;
      // rtc-node takes a frame whose samples own their whole buffer.
      const data = pcm.byteOffset === 0 && pcm.buffer.byteLength === pcm.byteLength ? pcm : pcm.slice();
      capturing = capturing
        .then(() => microphone.captureFrame(new publishing.AudioFrame(data, sampleRate, 1, data.length)))
        // A frame the source refused ends the device, so the agent is not left without the user's audio; a frame
        // refused because the device is closing is not a failure.
        .catch((error: unknown) => end('the microphone could not be published', error));
    }, {
      sampleRate,
      // The microphone is lost: the host is told and the device leaves the room.
      onError: (error) => end('the microphone failed', error),
    });
    await starting;
    // A microphone lost or a room gone while capture started has begun the teardown: the join fails.
    joining();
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
