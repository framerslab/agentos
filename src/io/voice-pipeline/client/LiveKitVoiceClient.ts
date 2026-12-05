/// <reference lib="dom" />
/**
 * @module voice-pipeline/client/LiveKitVoiceClient
 *
 * What a LiveKit page needs beside `livekit-client` to talk to an agent whose `LiveKitStreamTransport` speaks in the
 * room: the agent's audio track attached to an element, the receipt protocol answered when the agent asks for it, and
 * the page's own transcripts sent as client lines.
 *
 * - **Native playout**, the transport's default, needs nothing of the page: the agent's track plays as any LiveKit
 *   track does, and the agent announces no chunk, so the helper sends no receipt.
 * - **Participant playout** (the host's `playout: 'participant'`, or the page's own `agentos.playout` attribute set to
 *   `participant`): the agent announces each chunk on the `agentos.voice` topic before its frames go out. The helper
 *   keeps a playout clock: each chunk starts when the one before it ends, or when it is announced if the clock is idle,
 *   and its `playback` receipt goes to the agent once its duration (plus `playoutDelayMs`) has passed. A `clear` drops
 *   every receipt still owed for its generation and is answered with `cleared` at once; the agent clears its own track.
 *   A page cannot see when each chunk of a remote track has played, so the clock is its account; the agent's playback
 *   wait also waits for its own track to drain, so a receipt never counts audio the track has not sent.
 *
 * The room is structural (`LiveKitClientRoomLike`, the members of `livekit-client`'s `Room` the helper uses), so the
 * browser entry imports nothing from the package.
 *
 * @example
 * ```typescript
 * import { Room } from 'livekit-client';
 * import { createLiveKitVoiceClient } from '@framers/agentos/io/voice-pipeline/browser';
 *
 * const room = new Room();
 * await room.connect(url, token);
 * const voice = createLiveKitVoiceClient(room, { onMessage: (message) => render(message) });
 * // ...
 * voice.close();
 * await room.disconnect();
 * ```
 */
import { toClientTranscriptMessage } from '../clientTranscript.js';
import type { ServerTextMessage, TranscriptEvent, VoiceGeneration } from '../types.js';
import { isClearedReceipt, isPlaybackReceipt, isVoiceGeneration, PLAYBACK_RECEIPT_TOPIC, type ClearedReceiptMessage, type PlaybackReceiptMessage } from './receipts.js';

/** A text stream as `livekit-client` hands one to a handler. */
export interface LiveKitClientTextStreamReaderLike {
  readAll(): Promise<string>;
}

/** A remote track as `livekit-client` gives one: its kind, and attaching it to a media element. */
export interface LiveKitClientTrackLike {
  readonly kind: string;
  attach(element?: HTMLMediaElement): HTMLMediaElement;
  detach(element?: HTMLMediaElement): unknown;
}

/** A remote participant as `livekit-client` gives one. */
export interface LiveKitClientParticipantLike {
  readonly identity: string;
  /** `livekit-client`'s `Participant.isAgent`: the participant is an agent. */
  readonly isAgent?: boolean;
  readonly trackPublications?: ReadonlyMap<string, { readonly track?: LiveKitClientTrackLike }>;
}

/** The members of `livekit-client`'s `Room` the helper uses. */
export interface LiveKitClientRoomLike {
  readonly localParticipant: {
    sendText(text: string, options: { topic: string; destinationIdentities?: string[] }): Promise<unknown>;
  };
  readonly remoteParticipants: ReadonlyMap<string, LiveKitClientParticipantLike>;
  registerTextStreamHandler(topic: string, handler: (reader: LiveKitClientTextStreamReaderLike, participant: { identity: string }) => void): void;
  unregisterTextStreamHandler(topic: string): void;
  on(event: 'trackSubscribed', listener: (track: LiveKitClientTrackLike, publication: unknown, participant: LiveKitClientParticipantLike) => void): unknown;
  off(event: 'trackSubscribed', listener: (track: LiveKitClientTrackLike, publication: unknown, participant: LiveKitClientParticipantLike) => void): unknown;
}

/** What the helper's transcripts come from: an STT session's `transcript` events, as `MoonshineBrowserSTT`'s session emits them. */
export interface LiveKitClientTranscriptSource {
  on(event: 'transcript', listener: (event: TranscriptEvent) => void): unknown;
  off(event: 'transcript', listener: (event: TranscriptEvent) => void): unknown;
}

/** Options of {@link createLiveKitVoiceClient}. */
export interface LiveKitVoiceClientOptions {
  /**
   * The agent's identity. Unset, the remote participant whose `isAgent` is true. Only the agent's streams on the topic
   * are read, and receipts and transcripts go to it alone: while no agent is known, nothing is read or sent.
   */
  agentIdentity?: string;
  /**
   * Where the agent's audio plays: an element of the page's, `false` to leave the track to the page, or unset for an
   * audio element the helper makes and adds to the document.
   */
  element?: HTMLMediaElement | false;
  /** Sends each `transcript` event of an on-device STT session to the agent as a client line. */
  transcripts?: LiveKitClientTranscriptSource;
  /** Messages of the agent's on the topic that are not part of the receipt protocol: the session's own. */
  onMessage?: (message: ServerTextMessage) => void;
  /** A send or a read that failed, or a message on the topic that is not JSON. */
  onError?: (error: Error) => void;
  /**
   * Added to each chunk's end on the playout clock before its receipt goes, for the network and the jitter buffer.
   * @defaultValue 0
   */
  playoutDelayMs?: number;
  /** @defaultValue 'agentos.voice' */
  topic?: string;
}

/** A page's LiveKit voice helper. */
export interface LiveKitVoiceClient {
  /** The identity receipts and transcripts go to, once one is known. */
  readonly agentIdentity: string | undefined;
  /** Unregisters the topic, drops every receipt still owed, stops sending transcripts and detaches the agent's track. */
  close(): void;
}

/** A receipt owed: its generation and its timer. */
interface OwedReceipt { generation: VoiceGeneration; timer: ReturnType<typeof setTimeout> }

/** A message waiting to go to the agent; an interim transcript names its line, so a later one for the line replaces it. */
interface Outgoing { value: object; interimLine?: string }

/**
 * The most bytes the agent's `LiveKitStreamTransport` reads of a message on its topic other than `text_input`; a longer
 * one closes the transport, so the helper reports it and does not send it.
 */
const MAX_TOPIC_MESSAGE_BYTES = 4096;
/** The most messages waiting to go; past it a message is reported and dropped. */
const MAX_OUTGOING = 64;

/** Whether a value is a whole number from 1. */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/**
 * Attaches the agent's audio, answers the agent's receipt protocol on the topic when it is asked for, and sends the
 * page's transcripts as client lines. The room keeps one handler a topic, so a page creates one helper a room.
 *
 * @throws When the room already has a handler for the topic.
 */
export function createLiveKitVoiceClient(room: LiveKitClientRoomLike, options: LiveKitVoiceClientOptions = {}): LiveKitVoiceClient {
  const topic = options.topic || PLAYBACK_RECEIPT_TOPIC;
  const delayMs = Math.max(0, options.playoutDelayMs ?? 0);
  /** Whether the page keeps the agent's tracks to itself, and the element it gave for them. */
  const leaveTracks = options.element === false;
  const givenElement: HTMLMediaElement | undefined = options.element === false ? undefined : options.element;
  let closed = false;
  /**
   * The highest inference generation cleared, by worker generation and transport epoch: an announcement of that
   * generation or an earlier one, read after the clear, and a receipt due after it, are never answered.
   */
  const clearedUpTo = new Map<string, number>();
  const fenceKey = (generation: VoiceGeneration): string => `${generation.workerGeneration}:${generation.transportEpoch}`;
  const isCleared = (generation: VoiceGeneration): boolean => (clearedUpTo.get(fenceKey(generation)) ?? 0) >= generation.inferenceGeneration;
  /** Messages to the agent go one at a time, so a burst never holds more of the transport's readers than one. */
  const outgoing: Outgoing[] = [];
  let sending = false;
  /** When the last announced chunk ends on the playout clock, in `performance.now()` milliseconds. */
  let clockEnd = 0;
  const owed = new Set<OwedReceipt>();
  const attached: { track: LiveKitClientTrackLike; element: HTMLMediaElement }[] = [];
  let made: HTMLMediaElement | undefined;

  const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const fail = (error: unknown): void => { options.onError?.(error instanceof Error ? error : new Error(String(error))); };
  const agent = (): string | undefined => {
    if (options.agentIdentity) return options.agentIdentity;
    for (const participant of room.remoteParticipants.values()) if (participant.isAgent) return participant.identity;
    return undefined;
  };
  const pump = (): void => {
    if (sending || closed) return;
    const next = outgoing.shift();
    const to = agent();
    if (!next || !to) return;
    sending = true;
    room.localParticipant.sendText(JSON.stringify(next.value), { topic, destinationIdentities: [to] })
      .catch(fail)
      .finally(() => { sending = false; pump(); });
  };
  const send = (value: object, interimLine?: string): void => {
    if (closed || !agent()) return;
    if (new TextEncoder().encode(JSON.stringify(value)).length > MAX_TOPIC_MESSAGE_BYTES) {
      fail(new Error('LiveKitVoiceClient: a message too long for the agent\'s transport was not sent'));
      return;
    }
    // An interim transcript still waiting is replaced by the line's newer one: only the latest is worth sending.
    const waiting = interimLine === undefined ? -1 : outgoing.findIndex((entry) => entry.interimLine === interimLine);
    if (waiting >= 0) outgoing[waiting] = { value, interimLine };
    else if (outgoing.length >= MAX_OUTGOING) { fail(new Error('LiveKitVoiceClient: too many messages waiting for the agent')); return; }
    else outgoing.push({ value, interimLine });
    pump();
  };
  const isAgentParticipant = (participant: LiveKitClientParticipantLike): boolean => {
    const known = agent();
    return known !== undefined && participant.identity === known;
  };

  const attach = (track: LiveKitClientTrackLike, participant: LiveKitClientParticipantLike): void => {
    if (closed || leaveTracks || track.kind !== 'audio' || !isAgentParticipant(participant)) return;
    if (attached.some((entry) => entry.track === track)) return;
    let element = givenElement;
    if (!element) {
      if (!made && typeof document !== 'undefined') { made = document.createElement('audio'); made.autoplay = true; document.body.append(made); }
      element = made;
    }
    if (!element) return;
    track.attach(element);
    attached.push({ track, element });
  };
  const onTrack = (track: LiveKitClientTrackLike, _publication: unknown, participant: LiveKitClientParticipantLike): void => attach(track, participant);

  /** An `audio` announcement: its receipt is owed once the chunk's time on the playout clock has passed. */
  const announced = (value: Record<string, unknown>): void => {
    const { generation, sequence, samples, sampleRate } = value;
    if (!isVoiceGeneration(generation) || !isCount(sequence) || !isCount(samples) || !isCount(sampleRate)) { fail(new Error('LiveKitVoiceClient: a malformed audio announcement')); return; }
    const receipt: PlaybackReceiptMessage = { type: 'playback', generation: { ...generation }, sequence, playedSamples: samples, sampleRate };
    if (!isPlaybackReceipt(receipt)) return;
    if (isCleared(generation)) return;
    const start = Math.max(now(), clockEnd);
    clockEnd = start + (samples * 1000) / sampleRate;
    const entry: OwedReceipt = { generation: { ...generation }, timer: setTimeout(() => { owed.delete(entry); if (!isCleared(entry.generation)) send(receipt); }, Math.max(0, clockEnd + delayMs - now())) };
    owed.add(entry);
  };

  /** A `clear`: every receipt owed for its generation is dropped, and it is answered at once. */
  const cleared = (value: Record<string, unknown>): void => {
    const { generation, clearId } = value;
    if (!isVoiceGeneration(generation) || !isCount(clearId)) { fail(new Error('LiveKitVoiceClient: a malformed clear')); return; }
    const key = fenceKey(generation);
    clearedUpTo.set(key, Math.max(clearedUpTo.get(key) ?? 0, generation.inferenceGeneration));
    for (const entry of [...owed]) if (isCleared(entry.generation)) { clearTimeout(entry.timer); owed.delete(entry); }
    if (owed.size === 0) clockEnd = 0;
    const answer: ClearedReceiptMessage = { type: 'cleared', generation: { ...(generation as VoiceGeneration) }, clearId };
    if (isClearedReceipt(answer)) send(answer);
  };

  const onText = (reader: LiveKitClientTextStreamReaderLike, participant: { identity: string }): void => {
    if (closed) return;
    // Only the agent's streams are read: another participant's could forge the agent's messages.
    if (participant.identity !== agent()) return;
    reader.readAll().then((text) => {
      if (closed) return;
      let value: unknown;
      try { value = JSON.parse(text); } catch { fail(new Error('LiveKitVoiceClient: a message on the topic that is not JSON')); return; }
      if (typeof value !== 'object' || value === null || Array.isArray(value)) { fail(new Error('LiveKitVoiceClient: a message on the topic that is not an object')); return; }
      const message = value as Record<string, unknown>;
      if (message.type === 'audio') announced(message);
      else if (message.type === 'clear') cleared(message);
      else options.onMessage?.(message as unknown as ServerTextMessage);
    }, fail);
  };

  const onTranscript = (event: TranscriptEvent): void => {
    if (!event.itemId) return;
    send(toClientTranscriptMessage(event), event.isFinal ? undefined : event.itemId);
  };

  room.registerTextStreamHandler(topic, onText);
  room.on('trackSubscribed', onTrack);
  for (const participant of room.remoteParticipants.values()) {
    for (const publication of participant.trackPublications?.values() ?? []) if (publication.track) attach(publication.track, participant);
  }
  options.transcripts?.on('transcript', onTranscript);

  return {
    get agentIdentity() { return agent(); },
    close() {
      if (closed) return;
      closed = true;
      for (const entry of owed) clearTimeout(entry.timer);
      owed.clear();
      outgoing.length = 0;
      room.unregisterTextStreamHandler(topic);
      room.off('trackSubscribed', onTrack);
      options.transcripts?.off('transcript', onTranscript);
      for (const { track, element } of attached.splice(0)) track.detach(element);
      made?.remove();
      made = undefined;
    },
  };
}
