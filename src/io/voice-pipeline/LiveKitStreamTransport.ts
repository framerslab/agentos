/**
 * @module voice-pipeline/LiveKitStreamTransport
 *
 * A concrete {@link IPlaybackTransport} over a LiveKit room, for a server-side
 * agent that joined the room as a participant. Node only: it runs on
 * `@livekit/rtc-node`, an optional peer dependency.
 *
 * ## The linked participant
 * The transport hears and answers one remote participant, the linked one.
 * The `participant` option links one as LiveKit Agents' sessions do: an
 * identity at once, or with `'first'` the first participant in the room whose
 * kind is in `participantKinds` (STANDARD and SIP unless given) or, when the
 * room holds none, the first of them to join; participants of other kinds (an
 * agent, a recorder, an ingress) are passed over. `participantIdentity` links
 * one identity with the transport's own defaults. `setParticipant()` links
 * another participant at any time: the streams the participant linked before
 * still has arriving are closed, and nothing they still deliver reaches the
 * session. While nobody is linked, the audio source
 * waits, `sendControl()` holds the session's messages, the last eight, and
 * resolves, and every text stream that arrives is closed unread; the first
 * participant linked gets the held messages in order, one at a time, ahead of
 * any message sent since. Audio is never held.
 *
 * ## Audio (inbound)
 * One participant's microphone, read by {@link LiveKitRoomAudioSource} as
 * mono Float32 frames at the configured sample rate and emitted as `'audio'`.
 * While a consumer has emitted `'pause'`, frames are held up to `bufferMs`;
 * the oldest beyond it are dropped and reported as `'gap'` on `'resume'`.
 *
 * ## Text (both ways)
 * Control messages travel as LiveKit text streams on one topic (default
 * `'agentos.voice'`), to and from the linked participant alone; another
 * sender's stream on the topic is closed unread. `sendControl()` sends a JSON
 * {@link ServerTextMessage}; to a phone caller bridged by LiveKit SIP, which
 * reads no text streams, it sends nothing and resolves. Without a publisher,
 * every JSON message the participant sends is emitted as `'message'`, and a
 * message that is not JSON, or a text stream that fails while it is read,
 * emits `'error'` while the transport stays open.
 *
 * Text input, on by default with `participant` (the `textInput` option),
 * reads the text streams the linked participant sends on `'lk.chat'`, the
 * topic a LiveKit frontend's chat sends on and LiveKit Agents' sessions read,
 * on a handler of its own beside the control topic's. Each stream is read
 * with bounds when its reader has an async iterator (12000 bytes, enough for
 * every text the check accepts, and five seconds), else whole, and emitted as
 * a `text_input` message once `isClientTextInputMessage()` accepts it. A text
 * it refuses (empty, whitespace alone, over 4,000 characters), or a stream
 * that fails or passes the bounds, is dropped and reported as `'warning'` with
 * `livekit text input refused`, which names no text, or as one warning line
 * when nothing listens for `'warning'`; the transport stays open, with a
 * publisher too, and so does a session on it, which ends on `'error'`.
 * Another sender's stream, and every stream while nobody is linked, is closed
 * unread. A room that already handles the topic keeps its handler: text input
 * is off, and one warning line says so, through `logger` when one is given.
 *
 * ## Audio (outbound)
 * Without the `publisher` option the transport publishes nothing:
 * `sendAudio()` and `waitForPlayback()` reject, and the rejection of
 * `sendAudio()` carries a handler of its own, so a caller that does not wait
 * for it raises no unhandled rejection. With it, the transport speaks on one
 * microphone track through {@link LiveKitAudioPublisher}: its input must be
 * mono at 16 kHz, `readyForPlayback()` publishes the track and waits, at most
 * `receiptTimeoutMs`, for a participant to subscribe to it (a first chunk
 * sent before then waits the same way), and `sendAudio()` takes raw or
 * WAV-wrapped PCM16. How a chunk counts as played is the publisher's playout
 * mode, fixed by `readyForPlayback()` or `sendAudio()` once the participant
 * is in the room, and again for each participant `setParticipant()` links; a
 * chunk sent while the linked participant is not in the room plays natively:
 * - Native playout, the default and the only mode for a SIP participant:
 *   every participant subscribed to the track hears it, chunks queue on the
 *   track in order, `waitForPlayback()` resolves once the track has played
 *   the chunk out, `waitForPlayout()` once it has played out every chunk
 *   sent, or rejects once a stalled track has taken nothing for
 *   `receiptTimeoutMs` plus `maxDurationMs` and what it had not played is
 *   discarded, a capture that never returns closing the transport,
 *   `clearPlayback()` needs no answer, and a `barge_in` message acts
 *   on the track as it is sent: a cancel clears it, a pause holds it, and a
 *   resume releases it, each at once, while the messages themselves reach
 *   the participant in the order they were sent, a cancel once its clear
 *   has finished or `receiptTimeoutMs` plus `maxDurationMs` have passed.
 * - Participant playout, when `publisher.playout` is `'participant'` or the
 *   participant's `agentos.playout` attribute is: one chunk at a time,
 *   announced to the participant, and `waitForPlayback()` resolves only after
 *   the native queue has drained and the participant has sent its playback
 *   receipt on the topic. Once `setParticipant()` links another participant,
 *   the one before is no longer read: a playback wait pending on its receipt
 *   resolves once the track has played the chunk out, as in native playout,
 *   and a clear pending on its answer ends with the queue it emptied.
 *
 * With a publisher the participant's text streams are read with bounds (five
 * seconds, four at once). A `text_input` message, which a page that speaks the
 * client protocol sends with what its user types, is read up to 24576 bytes,
 * which holds every text the check accepts as any JSON encoder writes it, and
 * taken as text input takes a text: emitted as `{ type: 'text_input', text }`
 * once `isClientTextInputMessage()` accepts it, a refused one reported as the
 * warning `livekit text input refused` while the transport stays open. Any
 * other message keeps to 4096 bytes, and only a playback or clear receipt, a
 * `transcript` message (as `isClientTranscriptMessage()` checks it) or a
 * `control` message with `mute`, `unmute` or `stop` is taken; anything else
 * is reported as `'error'` and closes the transport. Outbound text is bounded
 * as well: 16384 bytes a message, four in flight, and a send not done within
 * five seconds closes the transport.
 *
 * ## Transcription
 * Transcription output, on by default with `participant` (the
 * `transcriptionOutput` option), writes the conversation into the room through
 * two {@link LiveKitTranscriptionOutput}s, as text streams on
 * `'lk.transcription'`, the topic LiveKit's transcriptions use, each carrying
 * `lk.segment_id` and `lk.transcription_final`, and `lk.transcribed_track_id`
 * while the SID of the track it transcribes is known. The user's lines come
 * from the `transcript` messages the session sends: the first after a final
 * opens a line, each interim is written to it and its final closes it. Their
 * track is the microphone the transport reads, so they follow
 * `setParticipant()`.
 *
 * With a publisher, the agent's line of each reply opens at `agent_speaking`
 * and names the published track. It is written from the text
 * boundaries the reply's chunks carry (`EncodedAudioChunk.textBoundary`), never
 * from their legacy `text`: a chunk that ends a segment counts once the track
 * has played it, as `waitForPlayback()` resolving for it says, or outside
 * participant playout a `waitForPlayout()` begun after it was sent; the
 * contiguous prefix of such segments is the played text, and each time it
 * grows the line is written as an interim holding it. `agent_done` writes the
 * final with the reply's text, or, when the transport's wait for the reply's
 * playout failed (a track that stalled), the publisher refused a chunk of the
 * reply (a capture that failed), a pause held the track during the reply, or
 * the message carries no text, as the session sends it for a reply
 * some of which may never have played, with the played text alone, as the
 * session's own item of that reply counts none of the rest heard. A `barge_in` `cancel` or a `clearPlayback()`
 * cuts the reply, and its final holds the played text alone, as LiveKit
 * Agents truncate an interrupted agent's transcription to its spoken output;
 * with none played it is empty, which takes back a line the room was shown. A
 * pause the track holds forgets every chunk the track had begun to take, whose
 * audio its queue held, and every sentence segment one of them belongs to; a
 * segment whose chunks waited whole behind the hold, none of their frames
 * taken, counts once it has played after the resume. Under a call profile the
 * session waits for each chunk's playback in turn, so the line grows sentence
 * by sentence as the track plays them; a session without a call profile waits
 * only for the reply's whole playout, once its synthesis has completed, so its
 * line is written once the reply has played out, and a reply cut before then
 * shows none.
 *
 * Line ids carry the transport's `id` (`<id>:user-1`, `<id>:agent-1`), so two
 * transports' lines never share one. Every stream is sent by the room's local
 * participant, the user's lines too: rtc-node's `sendText` names no other
 * sender. Writes never hold up a send. A write that fails is reported as
 * `'warning'` with `livekit transcription failed`, or as one warning line when
 * nothing listens for `'warning'`, once for a run of failures, until a write
 * goes out again; the transport stays open, and so does a session on it. No
 * line is written once the transport has closed; a write already under way
 * still goes out.
 *
 * ## Lifetime
 * The linked participant leaving the room, for any disconnect reason, closes
 * the transport while `closeOnDisconnect` is on: by default with
 * `participant`, listen-only or speaking, and with `participantIdentity` only
 * with a publisher. With it off the transport stays open, and the participant
 * rejoining under the same identity is heard again. Another participant
 * leaving changes nothing. `close()` stops reading audio, drops the frames a
 * pause held, unregisters the topics the transport holds, closes the text
 * streams still arriving and emits `'close'` at once; the room stays
 * connected, because it belongs to the caller.
 * `whenClosed()` resolves once the native input reader has acknowledged its
 * cancellation, the input loop has ended, the text streams are closed and,
 * with a publisher, the track is unpublished and the track and its source are
 * closed; it rejects when any of that failed. A room that disconnects closes
 * the transport. A closed transport replays nothing on `'resume'`.
 */

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AudioFrame, IPlaybackTransport, EncodedAudioChunk, ClientTextMessage, ServerTextMessage, PlaybackReceipt, VoiceGeneration, TranscriptEvent, TtsTextBoundary } from './types.js';
import { LiveKitAudioPublisher, isLiveKitSipParticipant, type LiveKitAudioPublisherOptions, type LiveKitPlayout } from './LiveKitAudioPublisher.js';
import { PlaybackAcknowledgementSchema } from './PlaybackAcknowledgements.js';
import { isClientTranscriptMessage } from './clientTranscript.js';
import { isClientTextInputMessage, MAX_TEXT_INPUT_LENGTH } from './clientTextInput.js';
import { DTMF_EVENT_CODES, dtmfCode, isDtmfDigit, type TransportDtmfEvent } from './dtmf.js';
import { LIVEKIT_TRANSCRIPTION_TOPIC } from './transcriptLedger.js';
import { PlayedTextTracker } from './ttsTextBoundaries.js';
import { LiveKitRoomAudioSource, type LiveKitParticipantLike, type LiveKitRoomLike, type LiveKitRtcModule, type LiveKitTextStreamReaderLike } from '../hearing/LiveKitRoomAudioSource.js';
import { LiveKitTranscriptionOutput } from '../hearing/LiveKitTranscriptionOutput.js';
import { createContentSafeConsole } from '../../core/logging/contentSafeConsole.js';
import { isContentSafeTelemetryEnabled } from '../../core/logging/contentSafeTelemetry.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('livekit_transport');

/** The text stream topic of the control messages when none is configured. */
export const LIVEKIT_TRANSPORT_DEFAULT_TOPIC = 'agentos.voice';

/** The value of the `participant` option that links the first remote participant of a linked kind. */
const FIRST = 'first';

/** The kinds `'first'` links unless `participantKinds` names others: rtc-node's `ParticipantKind` STANDARD (0) and SIP (3). */
const LINKED_KINDS: readonly number[] = [0, 3];

/** rtc-node's `ParticipantKind.STANDARD`, the kind of a participant whose kind is not given. */
const KIND_STANDARD = 0;

/** The text stream topic text input reads unless `textInput` names another: LiveKit's chat topic. */
const TEXT_INPUT_TOPIC = 'lk.chat';

/**
 * The most a text-input stream is read to, in UTF-8 bytes: three a UTF-16 code unit, so every text
 * `isClientTextInputMessage()` accepts fits whole, in any script.
 */
const TEXT_INPUT_MAX_BYTES = MAX_TEXT_INPUT_LENGTH * 3;

/** The most a speaking transport's control message other than a `text_input` is, in UTF-8 bytes. */
const CONTROL_MAX_BYTES = 4096;

/**
 * The most a speaking transport's control stream is read to, in UTF-8 bytes, so a `text_input` message holding any text
 * `isClientTextInputMessage()` accepts fits whole: a JSON encoder writes a UTF-16 code unit in six bytes at most
 * (`\u0001`), and 576 bytes are left for the message around the text.
 */
const CONTROL_TEXT_INPUT_MAX_BYTES = MAX_TEXT_INPUT_LENGTH * 6 + 576;

/** How many session messages are held while nobody is linked: the last ones, for the first participant linked. */
const HELD_MESSAGES = 8;

/** A frame's length in milliseconds. */
const frameMs = (frame: AudioFrame): number => (frame.samples.length / frame.sampleRate) * 1000;

/**
 * The agent's transcription line of one reply: its id, the played text its chunks' acknowledged boundaries prove, its
 * chunks that carry a boundary, were not refused and are not counted yet, the segment being sent, the played text it
 * was last written with, and whether the reply did not play out whole (a wait for its playout failed, or a chunk of it
 * was refused) or a pause cleared the track, either of which leaves unproven what the line does not count.
 */
interface AgentLine {
  readonly itemId: string;
  readonly tracker: PlayedTextTracker;
  /** By sequence, each chunk that ends a sentence segment: its boundary, and the sequences of its segment's chunks. */
  readonly sent: Map<number, { boundary: TtsTextBoundary; segment: readonly number[] }>;
  /** The sequences of the chunks sent since the last that ends a segment: the segment being sent. */
  segment: number[];
  /** Whether a pause cut into the segment being sent, which then never counts. */
  segmentCut: boolean;
  written: string;
  /**
   * Whether the reply did not play out whole: a wait for its playout failed, or the publisher refused one of its
   * chunks. `agent_done` then ends the line with the text proven played alone.
   */
  playoutFailed: boolean;
  /** Whether a pause held the track during the reply, clearing what its queue held. */
  paused: boolean;
}

/**
 * The topic of a text input or output option: the one it names when it is on, `topic` when it is on and names none or
 * an empty one, `undefined` when it is off. Unset, the option is on when `on` is.
 */
function optionTopic(option: boolean | { topic?: string } | undefined, on: boolean, topic: string): string | undefined {
  const value = option ?? on;
  if (value === false) return undefined;
  return value === true ? topic : value.topic || topic;
}

/** Options of {@link LiveKitStreamTransport}: the connected room, the participant it links and optional call-scoped publishing. */
export interface LiveKitStreamTransportOptions {
  /** A connected room (rtc-node `Room`) the agent joined. */
  room: LiveKitRoomLike;
  /**
   * Identity of the participant the agent hears and answers, linked with the transport's own defaults: no text input
   * and no transcription output unless set, and a close on the participant's departure only with `publisher` unless
   * `closeOnDisconnect` is set. Give exactly one of this and `participant`.
   */
  participantIdentity?: string;
  /**
   * The participant to link, with LiveKit Agents' session defaults: an identity, linked at once, or `'first'`, the
   * first remote participant whose kind is in `participantKinds`, in the room already or, when none is, the first of
   * them to join. With it, `closeOnDisconnect`, `textInput` and `transcriptionOutput` are on unless set. Give exactly
   * one of this and `participantIdentity`; a participant whose identity is `'first'` is linked with `setParticipant()`.
   */
  participant?: string | 'first';
  /**
   * The kinds `'first'` links, as rtc-node's `ParticipantKind` numbers them (STANDARD 0, INGRESS 1, EGRESS 2, SIP 3,
   * AGENT 4, CONNECTOR 5, BRIDGE 6); a participant whose kind is not given counts as STANDARD. Default `[0, 3]`,
   * STANDARD and SIP.
   */
  participantKinds?: readonly number[];
  /**
   * Close when the linked participant leaves the room, listen-only or speaking. Default `true` with `participant`;
   * with `participantIdentity`, a transport with `publisher` closes and a listen-only one stays open. `false` keeps
   * the transport open, and the participant rejoining under the same identity is heard again.
   */
  closeOnDisconnect?: boolean;
  /**
   * Read the text streams the linked participant sends on `topic` (`'lk.chat'` unless it names one; an empty one names
   * none) as `text_input` messages. Default `true` with `participant`, `false` with `participantIdentity`. A stream is
   * read with bounds (12000 bytes, five seconds) when its reader has an async iterator, and a text
   * `isClientTextInputMessage()` refuses is dropped and reported as the warning `livekit text input refused` while the
   * transport stays open. A room that already handles the topic keeps it: text input is off, and one warning line says
   * so.
   */
  textInput?: boolean | { topic?: string };
  /**
   * Write the user's transcripts and the agent's played text as transcription text streams on `topic`
   * (`'lk.transcription'` unless it names one; an empty one names none). Default `true` with `participant`, `false`
   * with `participantIdentity`. The user's lines come from the `transcript` messages the session sends and name the
   * microphone track the transport reads, while it reads one; with `publisher`, the agent's line of each reply names
   * the published track and holds the text its chunks' boundaries prove played until `agent_done` gives its final.
   */
  transcriptionOutput?: boolean | { topic?: string };
  /**
   * Takes the transport's warning lines: the line saying text input is off, the line saying a message held while
   * nobody is linked was dropped, a warning that nothing listens for (`LiveKitStreamTransport: livekit text input
   * refused`, `LiveKitStreamTransport: livekit transcription failed`, `LiveKitStreamTransport: livekit held message
   * failed`) and, without a publisher, an error that nothing listens for. Each is a console warning when omitted.
   */
  logger?: { warn(message: string): void };
  /**
   * Sample rate of the inbound frames, a whole number of samples per second;
   * match the STT (24000 for OpenAI Realtime transcription). Must be 16000
   * with `publisher`.
   */
  sampleRate: number;
  /** Text stream topic of the control messages. @defaultValue 'agentos.voice' */
  topic?: string;
  /**
   * Length of each inbound frame in milliseconds, a whole number that holds at
   * least one sample at `sampleRate`; rtc-node's default when omitted.
   */
  frameSizeMs?: number;
  /**
   * While the consumer has asked for a pause, frames are held up to this much
   * audio, a finite number of milliseconds of zero or more; beyond it the
   * oldest are dropped and reported as a `gap` on resume. Default 2000.
   */
  bufferMs?: number;
  /**
   * The `@livekit/rtc-node` module the host imports, which serves the publisher too unless `publisher.rtc` names
   * another; imported on first use when omitted.
   */
  rtc?: LiveKitRtcModule;
  /**
   * Speaks on one track of the room's local participant, which must offer
   * `publishTrack()` and `unpublishTrack()`, in native playout unless
   * `playout` or the participant asks for receipts. Absent means listen-only:
   * audio output is rejected.
   */
  publisher?: LiveKitAudioPublisherOptions;
}

/**
 * Closes a text stream reader, releasing what it holds (rtc-node's reader keeps
 * its subscription until its stream ends or it is closed). A reader without
 * `close()` is left to end with its stream.
 */
function closeTextReader(reader: LiveKitTextStreamReaderLike): void { void reader.close?.().catch(() => {}); }

/** The control messages a speaking transport takes besides playback receipts and transcript messages. */
const controlSchema = z.strictObject({ type: z.literal('control'), action: z.strictObject({ type: z.enum(['mute', 'unmute', 'stop']) }) });

/**
 * {@link IPlaybackTransport} over a LiveKit room: inbound audio from one
 * participant, control messages as text streams on a topic and, with
 * `publisher`, the agent's audio on one published track, which every
 * participant subscribed to it hears.
 *
 * ## Events emitted
 *
 * | Event       | Payload                   | Description                                   |
 * |-------------|---------------------------|-----------------------------------------------|
 * | `'audio'`   | `AudioFrame`              | The participant's audio, mono Float32.        |
 * | `'gap'`     | `{ droppedMs: number, reason: 'paused' }` | Audio dropped beyond the paused buffer, reported on resume before held frames; a pause asked again during the replay stops it, and the frames not yet emitted stay held. |
 * | `'message'` | {@link ClientTextMessage} | A JSON message from the linked participant on the topic; with a publisher, only a `text_input` message the check accepts, as `{ type, text }`, a `transcript` message or a `control` message with `mute`, `unmute` or `stop`. With text input, also a `text_input` message for each text the linked participant sends on the text-input topic. |
 * | `'dtmf'`    | {@link TransportDtmfEvent} | A telephone key from the linked participant. |
 * | `'close'`   | *(none)*                  | The transport closed: `close()`, the room disconnecting, the linked participant leaving while `closeOnDisconnect` is on or, with a publisher, a refused message or a capture that never returned. |
 * | `'warning'` | `Error`                   | A failure the transport and a session on it go on after, with a fixed message that names no text: a text input refused (`livekit text input refused`), the first of a run of transcription writes that failed (`livekit transcription failed`), or a message held while nobody was linked that failed to reach the participant linked then (`livekit held message failed`). With nothing listening for it, one warning line, through `logger` when one is given. |
 * | `'error'`   | `Error`                   | A message that is not JSON, a text stream of the participant's that fails while it is read, a failure to read audio (the peer missing among them), or cleanup after `close()` that did not complete (`livekit cleanup incomplete`); with a publisher, also a refused message, and a capture that never returned (`livekit output stalled`), which closes the transport. A session on the transport ends on it, as `IStreamTransport` defines `'error'` as fatal. |
 *
 * Without a publisher, an error that nothing listens for is written as a
 * warning line instead, through `logger` when one is given, since an
 * `'error'` that nothing listens for would throw. With a publisher, errors
 * carry fixed messages (`livekit input failed`, `livekit control refused`,
 * `livekit output stalled`, `livekit cleanup incomplete`), and one that
 * nothing listens for is dropped. A room loss, or the linked participant's
 * departure while `closeOnDisconnect` is on, closes this physical path;
 * `CallTransportBinding` interprets it as a detach.
 *
 * @example
 * ```typescript
 * const transport = new LiveKitStreamTransport({
 *   room,
 *   participantIdentity: 'user-1',
 *   sampleRate: 24_000,
 * });
 * transport.on('audio', (frame) => sttSession.pushAudio(frame));
 * await transport.sendControl({ type: 'agent_thinking' });
 *
 * // LiveKit Agents' session defaults: the first STANDARD or SIP participant to join, its lk.chat text as
 * // text_input messages, and the conversation written to lk.transcription.
 * const linked = new LiveKitStreamTransport({ room, participant: 'first', sampleRate: 24_000 });
 * ```
 */
export class LiveKitStreamTransport extends EventEmitter implements IPlaybackTransport {
  readonly id = randomUUID();
  /** `'pcm'` with a publisher, which plays raw or WAV PCM16 alone; `undefined` for a listen-only transport. */
  readonly playbackFormat?: 'pcm';
  private _state: 'connecting' | 'open' | 'closing' | 'closed' = 'open';
  private readonly topic: string;
  private readonly source: LiveKitRoomAudioSource;
  private readonly roomDtmfEvent: string;
  private dtmfSends: Promise<void> = Promise.resolve();
  private readonly publisher?: LiveKitAudioPublisher;
  private readonly bufferMs: number;
  private paused = false;
  private readonly held: AudioFrame[] = [];
  private heldMs = 0;
  private droppedMs = 0;
  /** The linked participant's text streams being read; {@link close}, and a change of the linked participant, close them. */
  private readonly readers = new Set<LiveKitTextStreamReaderLike>();
  /**
   * The linked participant's text-input streams being read, apart from the control topic's, so a chat in flight never
   * counts against the four control streams a speaking transport reads at once; {@link close}, and a change of the
   * linked participant, close them too.
   */
  private readonly textInputReaders = new Set<LiveKitTextStreamReaderLike>();
  /** How many times the linked participant has changed: a stream accepted before the last change delivers nothing. */
  private links = 0;
  private closing: Promise<void> = Promise.resolve();
  private sendingControls = 0;
  /**
   * Settles once the last control message that had to wait has gone out or failed: a cancel waiting for its clear, or a
   * message asked for while one waits. It never rejects.
   */
  private controls: Promise<void> = Promise.resolve();
  /** How many control messages wait to go out, behind a cancel's clear or behind a message that waits. */
  private waitingControls = 0;
  /** The session's messages sent while nobody is linked, the last eight, in order, for the first participant linked. */
  private readonly heldMessages: ServerTextMessage[] = [];
  /** Settles once the messages held while nobody was linked have gone out or failed; unset when none are going out. */
  private heldDelivery: Promise<void> | undefined;
  /** Whether the line saying a held message was dropped has been written; it is written once. */
  private heldDropWritten = false;
  private readonly inputPump: Promise<void>;
  /** The identity of the participant the transport hears and answers; `undefined` while `'first'` waits for one. */
  private linked: string | undefined;
  /** The kinds `'first'` links. */
  private readonly kinds: readonly number[];
  /** Whether `'first'` waits for a participant of a linked kind to join. */
  private waitingForFirst = false;
  /** The topic text input holds, or `undefined` while text input is off. */
  private readonly textInputTopic: string | undefined;
  /** Whether the linked participant leaving the room closes the transport: `closeOnDisconnect`, or its default. */
  private readonly closeOnDeparture: boolean;
  /** Writes the user's lines, with the SID of the microphone track the source reads; unset when transcription output is off. */
  private readonly userOutput?: LiveKitTranscriptionOutput;
  /** Writes the agent's lines, with the published track's SID; unset when transcription output is off or nothing is published. */
  private readonly agentOutput?: LiveKitTranscriptionOutput;
  /** The id of the user's line being heard: opened by the first transcript after a final, closed by its final. */
  private userLine: string | undefined;
  /** The agent's line of the reply being spoken, from `agent_speaking` until its final. */
  private agentLine: AgentLine | undefined;
  /** How many lines of the user's, and of the agent's, were opened; each line's id counts on from them. */
  private userLines = 0;
  private agentLines = 0;
  /** While the agent's lines are written, the sequence the next chunk without one takes, from 1. */
  private nextSequence = 1;
  /** Whether the last transcription write failed: a run of failed writes is reported once, until a write goes out. */
  private transcriptionFailing = false;

  /**
   * @throws {Error} `invalid livekit input bound` when `bufferMs` is not a
   *   finite number of zero or more, or when `publisher` is given and
   *   `sampleRate` is not 16000.
   * @throws {Error} `LiveKitStreamTransport: give exactly one of
   *   participantIdentity and participant` when both are given, neither is,
   *   or `participant` is empty.
   * @throws {RangeError} When `sampleRate` or `frameSizeMs` is refused, as
   *   {@link LiveKitRoomAudioSource} refuses them.
   * @throws {Error} When `publisher` is given and the room's local participant
   *   cannot publish a track, or a publisher bound is refused.
   * @throws {Error} When the room already has a text stream handler for the
   *   topic (rtc-node allows one per topic). Every refusal before this one
   *   leaves the topic free, and nothing listens to the room. A room that
   *   already handles the text-input topic is no refusal: text input is off.
   */
  constructor(private readonly options: LiveKitStreamTransportOptions) {
    super(); this.topic = options.topic ?? LIVEKIT_TRANSPORT_DEFAULT_TOPIC; this.bufferMs = options.bufferMs ?? 2000;
    if (!Number.isFinite(this.bufferMs) || this.bufferMs < 0 || (options.publisher && options.sampleRate !== 16000)) throw new Error('invalid livekit input bound');
    // `participant` follows LiveKit Agents' session conventions; `participantIdentity` keeps the transport's own defaults.
    const conventions = options.participant !== undefined;
    if (conventions === (options.participantIdentity !== undefined) || options.participant === '') throw new Error('LiveKitStreamTransport: give exactly one of participantIdentity and participant');
    this.kinds = options.participantKinds ?? LINKED_KINDS;
    this.linked = options.participant === FIRST ? this.firstOfKind() : options.participant ?? options.participantIdentity;
    // The source checks the options before the topic is taken, so a refused
    // option leaves the topic free; until it is read, the source holds nothing.
    this.source = new LiveKitRoomAudioSource({ room: options.room, participantIdentity: this.linked,
      sampleRate: options.sampleRate, frameSizeMs: options.frameSizeMs, rtc: options.rtc, strictMono: !!options.publisher });
    if (options.publisher) {
      this.playbackFormat = 'pcm';
      this.publisher = new LiveKitAudioPublisher(options.publisher, options.room.localParticipant, (message) => this.sendWire(message), {
        rtc: options.rtc, participant: () => this.linkedParticipant(),
        // A capture that never returned leaves the track unable to take audio: the path closes, as it does for a control
        // message not sent within five seconds, once the messages already waiting, a cancel among them, have gone out.
        stalled: () => { this.emitErrorSafe(new Error('livekit output stalled')); void this.controls.then(() => this.close()); },
      });
    }
    this.on('pause', () => { if (this._state === 'open') this.paused = true; });
    this.on('resume', () => {
      if (this._state !== 'open') return; this.paused = false;
      if (this.droppedMs > 0) { this.emit('gap', { droppedMs: this.droppedMs, reason: 'paused' }); this.droppedMs = 0; }
      // one frame at a time: a listener that asks for a pause again while it takes a frame stops the replay there, and
      // the frames not yet emitted stay held, in order, with their length
      while (this.held.length > 0 && !this.paused && this._state === 'open') {
        const frame = this.held.shift()!;
        this.heldMs = this.held.length > 0 ? this.heldMs - frameMs(frame) : 0;
        this.emit('audio', frame);
      }
    });
    options.room.registerTextStreamHandler(this.topic, this.onText);
    // rtc-node takes one handler a topic: a room that already handles the text-input topic keeps it, and text input is off.
    let textInputTopic = optionTopic(options.textInput, conventions, TEXT_INPUT_TOPIC);
    if (textInputTopic !== undefined) {
      try { options.room.registerTextStreamHandler(textInputTopic, this.onTextInput); }
      catch { this.warn(`LiveKitStreamTransport: text input is off, the room already handles the ${textInputTopic} topic`); textInputTopic = undefined; }
    }
    this.textInputTopic = textInputTopic;
    // Transcription output takes no topic: it sends its streams through the room's local participant.
    const transcriptionTopic = optionTopic(options.transcriptionOutput, conventions, LIVEKIT_TRANSCRIPTION_TOPIC);
    if (transcriptionTopic !== undefined) {
      this.userOutput = new LiveKitTranscriptionOutput({ room: options.room, topic: transcriptionTopic, trackSid: () => this.source.trackSid });
      if (this.publisher) this.agentOutput = new LiveKitTranscriptionOutput({ room: options.room, topic: transcriptionTopic, trackSid: () => this.publisher?.trackSid });
    }
    // With `participantIdentity` and no `closeOnDisconnect`, only a speaking transport closes when the participant leaves.
    this.closeOnDeparture = options.closeOnDisconnect ?? (conventions || !!options.publisher);
    if (this.closeOnDeparture) options.room.on('participantDisconnected', this.participantDisconnected);
    // 'first' with nobody of a linked kind in the room links the first of them to join.
    if (options.participant === FIRST && this.linked === undefined) { this.waitingForFirst = true; options.room.on('participantConnected', this.participantConnected); }
    // Start receiving keys while the audio source loads the optional RTC module.
    this.roomDtmfEvent = options.rtc?.RoomEvent.DtmfReceived ?? 'dtmfReceived';
    options.room.on(this.roomDtmfEvent, this.onDtmf);
    this.inputPump = this.pump();
  }
  /** Identity of the linked participant, or `undefined` while `'first'` waits for one to join. */
  get participantIdentity(): string | undefined { return this.linked; }

  /**
   * Publishes keys to the room in order using the local participant. Each sequence finishes before the next begins.
   * @throws {RangeError} If any character is not a telephone key. Validation precedes publication.
   * @throws {Error} If the transport closes, the peer lacks DTMF support, or publication fails.
   */
  async sendDtmf(digits: string): Promise<void> {
    const keys = Array.from(digits, (digit) => ({ digit, code: dtmfCode(digit) }));
    if (keys.length === 0) return;
    const { room } = this.options;
    if (this._state !== 'open' || !room.isConnected) throw new Error('transport closed');
    const sending = this.dtmfSends.then(async () => {
      const participant = room.localParticipant;
      if (!participant?.publishDtmf) {
        throw new Error('LiveKit DTMF publishing requires @livekit/rtc-node 1.1.0 or later');
      }
      for (const { code, digit } of keys) {
        if (this._state !== 'open' || !room.isConnected) throw new Error('transport closed');
        try {
          await participant.publishDtmf(code, digit);
        } catch {
          throw new Error('LiveKit DTMF publication failed');
        }
      }
    });
    this.dtmfSends = sending.catch(() => {});
    await sending;
  }

  private readonly onDtmf = (code: number, digit: string, participant?: LiveKitParticipantLike): void => {
    if (this._state !== 'open' || !this.options.room.isConnected || !participant || participant.identity !== this.linked) return;
    if (!isDtmfDigit(digit) || DTMF_EVENT_CODES[digit] !== code) return;
    const event: TransportDtmfEvent = { digit, code, source: 'room' };
    this.emit('dtmf', event);
  };

  /**
   * Links another participant: the audio source moves to its microphone, its frames carrying its identity as
   * `speakerHint`, the control topic and text input take its streams alone, control messages go to it, and the
   * departure that closes the transport is its departure. The streams of the participant linked before that are still
   * arriving are closed, and nothing they still deliver reaches the session: no message, no typed text, no receipt and
   * no refusal. With a publisher, a playout mode already fixed is fixed again
   * for it, from its kind and its `agentos.playout` attribute, so a phone caller is played natively; the participant
   * linked before is no longer read, so a playback wait pending on its receipt ends once the track has played the chunk
   * out, and a clear pending on its answer ends with the queue it emptied. A `'first'` wait ends. A transport that is
   * not open, or the participant linked already, changes nothing.
   *
   * @param identity - The participant's identity.
   * @throws {Error} When `identity` is empty.
   */
  setParticipant(identity: string): void {
    if (typeof identity !== 'string' || identity === '') throw new Error('LiveKitStreamTransport: setParticipant needs a participant identity');
    if (this._state === 'open') this.link(identity);
  }
  /**
   * Links the participant with the identity, ending a `'first'` wait. The participant linked before is no longer read:
   * its text streams still arriving are closed, and nothing they still deliver reaches the session ({@link reads}). A
   * speaking transport's playout mode is fixed again for it, and the first participant linked gets the messages held
   * while nobody was.
   */
  private link(identity: string): void {
    this.stopWaitingForFirst();
    if (identity === this.linked) return;
    const first = this.linked === undefined;
    this.linked = identity; this.links++; this.source.setParticipant(identity);
    // rtc-node's close() ends a read under way with what had arrived, which reads() then drops.
    for (const reader of [...this.readers, ...this.textInputReaders]) closeTextReader(reader);
    this.readers.clear(); this.textInputReaders.clear();
    this.publisher?.participantChanged();
    if (first) this.deliverHeld();
  }
  /**
   * Whether a text stream accepted while the link counted `link` may still deliver what it read: the transport is open,
   * and the participant who sent it is still the one linked.
   */
  private reads(link: number): boolean { return this._state === 'open' && link === this.links; }
  /** The first remote participant in the room, in the room's order, whose kind `'first'` links. */
  private firstOfKind(): string | undefined {
    for (const participant of this.options.room.remoteParticipants.values()) {
      if (this.kinds.includes(participant.kind ?? KIND_STANDARD)) return participant.identity;
    }
    return undefined;
  }
  private stopWaitingForFirst(): void {
    if (!this.waitingForFirst) return;
    this.waitingForFirst = false; this.options.room.off('participantConnected', this.participantConnected);
  }
  /** While `'first'` waits, links the first participant of a linked kind to join; one of another kind is passed over. */
  private readonly participantConnected = (participant: LiveKitParticipantLike): void => {
    if (this.waitingForFirst && this.kinds.includes(participant.kind ?? KIND_STANDARD)) this.link(participant.identity);
  };
  /** Physical state; call reconnecting state remains the manager's responsibility. */
  get state(): 'connecting' | 'open' | 'closing' | 'closed' { return this._state; }
  /**
   * The publisher's playout mode once `readyForPlayback()` or `sendAudio()` fixed it, which waits for the participant
   * to be in the room, or `setParticipant()` fixed it again for the participant it linked; `undefined` before, while a
   * participant linked since is not in the room, and for a listen-only transport.
   */
  get playout(): LiveKitPlayout | undefined { return this.publisher?.playout; }
  /**
   * Publishes the one speaking track and waits for a participant to subscribe to it, at most
   * `publisher.receiptTimeoutMs`. Listen-only readiness allocates nothing.
   */
  async readyForPlayback(): Promise<void> { if (this._state !== 'open') throw new Error('transport closed'); await this.publisher?.ready(); }
  /**
   * Listen-only construction still rejects; speaking delegates to the one native conversion boundary. While the
   * agent's lines are written, a chunk without a sequence takes the next of the transport's own, from 1, and plays
   * under it, so `waitForPlayback()` names it as it names the publisher's; each chunk joins the sentence segment being
   * sent on the agent's line, and a chunk that carries a `textBoundary` ends it: it is recorded under its sequence,
   * unless a pause cut into the segment, and forgotten when its send fails. A chunk whose send fails never plays, so
   * the line then ends with the text proven played alone, whatever text `agent_done` carries.
   */
  sendAudio(chunk: EncodedAudioChunk): Promise<void> {
    if (!this.publisher) {
      const refused = Promise.reject(new Error('LiveKitStreamTransport does not publish audio: it carries what the agent hears and its control messages'));
      refused.catch(() => {}); return refused;
    }
    const sent = this.agentOutput && chunk.sequence === undefined ? { ...chunk, sequence: this.nextSequence++ } : chunk;
    const line = this.agentLine; const sequence = sent.sequence; const boundary = sent.textBoundary;
    if (line && sequence !== undefined) this.record(line, sequence, boundary);
    const result = this.publisher.sendAudio(sent);
    // A refused chunk never plays: a playout wait does not count its text as heard, and the reply did not play out
    // whole, so its line ends with the text proven played alone, whatever text agent_done carries.
    result.catch(() => {
      if (!line) return;
      if (sequence !== undefined) line.sent.delete(sequence);
      line.playoutFailed = true;
    }); return result;
  }
  /**
   * Resolves once the chunk has played: in native playout once the track has played it out, in participant playout
   * once the native queue has drained and the participant's receipt has come. The text the chunk's boundary ends
   * then counts as played on the agent's line.
   */
  waitForPlayback(generation: VoiceGeneration, sequence: number, signal: AbortSignal): Promise<PlaybackReceipt> {
    if (!this.publisher) return Promise.reject(new Error('LiveKitStreamTransport does not publish audio'));
    const played = this.publisher.waitForPlayback(generation, sequence, signal); const line = this.agentLine;
    return line ? played.then((receipt) => { this.acknowledge(line, [sequence]); return receipt; }) : played;
  }
  /**
   * Resolves once the track has played out what the transport was handed: every chunk sent so far, and any sent while
   * it waits; what a clear or a pause discarded counts as played out, and a clear or a close ends the wait at once. A
   * track that takes no frame and plays nothing out for `publisher.receiptTimeoutMs` plus `publisher.maxDurationMs`,
   * outside a pause, has stalled: what it had not played is discarded and the wait rejects with
   * `publisher drain timeout`. A capture that does not return within the same bound, whoever waits for it, makes the
   * transport emit `livekit output stalled` and close, once the control messages already waiting have gone out. A
   * listen-only transport resolves at once. An aborted `signal` rejects the wait at once
   * (`publisher playout wait aborted`), as a session aborts it when a barge-in cuts the reply or the session closes.
   * Outside participant playout, a wait that resolves counts the chunks sent before it began as played on the agent's
   * line; what a clear discarded, and every segment a pause cut into, was forgotten first, so it counts as nothing,
   * while a chunk the pause's hold kept whole counts. In participant playout only the participant's receipts do. A
   * wait that rejects, unless its `signal` ended it, proves the reply did not play out: `agent_done` then ends the
   * agent's line with the text proven played alone.
   *
   * @param signal - Ends the wait when aborted.
   */
  async waitForPlayout(signal?: AbortSignal): Promise<void> {
    const line = this.agentLine; const sent = line ? [...line.sent.keys()] : [];
    try { await this.publisher?.waitForPlayout(signal); } catch (error) { if (line && !signal?.aborted) line.playoutFailed = true; throw error; }
    if (line && this.publisher?.playout !== 'participant') this.acknowledge(line, sent);
  }

  /** Keeps the active reply's transcription at the prefix the participant acknowledged. */
  protected markPlayoutFailed(): void {
    if (this.agentLine) this.agentLine.playoutFailed = true;
  }
  /**
   * Discards only this physical path's queued output; a closed path must finish native cleanup. The clear cuts the
   * reply: the agent's line ends with the text proven played.
   */
  async clearPlayback(generation: VoiceGeneration): Promise<void> {
    if (this._state === 'closed') { await this.closing; return; }
    this.cutAgentLine();
    await this.publisher?.clearPlayback(generation);
  }
  /**
   * Sends one JSON text stream to the participant on the topic. With a
   * publisher, a message is at most 16384 bytes, at most four are in flight,
   * and a send not done within five seconds closes the transport.
   */
  private async sendWire(message: unknown): Promise<void> {
    if (this._state !== 'open') throw new Error('LiveKitStreamTransport: cannot send while ' + this._state); if (!this.options.room.localParticipant) throw new Error('LiveKitStreamTransport: the room has no local participant; connect it first');
    // While nobody is linked there is nobody to send to.
    const to = this.linked; if (to === undefined) return;
    const text = JSON.stringify(message);
    if (this.publisher && (Buffer.byteLength(text) > 16384 || this.sendingControls >= 4)) throw new Error('livekit control bound');
    this.sendingControls++; let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = this.options.room.localParticipant.sendText(text, { topic: this.topic, destinationIdentities: [to] });
      if (!this.publisher) { await work; return; }
      await Promise.race([work, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { this.close(); reject(new Error('livekit control timeout')); }, 5000); })]);
    } finally { if (timer) clearTimeout(timer); this.sendingControls--; }
  }
  /**
   * Sends one JSON message to the participant as a text stream on the topic. Existing server messages retain their
   * wire representation; call-profile messages carry their captured scope and generation. A SIP participant reads no
   * text streams, so nothing is sent to one and the send resolves. While nobody is linked the message is held and the
   * send resolves: the last eight are held, an older one is dropped (one warning line says so the first time), and the
   * first participant linked gets them in order, one at a time, ahead of every message asked for since; one that fails
   * then is reported as the warning `livekit held message failed`. Outside
   * participant playout a `barge_in` message first acts on the track, as a page acts on the audio it plays: a `cancel`
   * clears what the track holds, a `pause` holds the track (`LiveKitAudioPublisher.pause()`) and a `resume` releases
   * it, each at once. Messages go out in the
   * order they were asked for. A `cancel` goes out once its clear has finished, or once the publisher's
   * `receiptTimeoutMs` plus `maxDurationMs` have passed, so a capture that never returns does not hold it; a message
   * asked for while it waits, a `resume` for the next reply among them, waits behind it, and they go out one at a time
   * once it has; at most 64 messages wait, the `cancel` included (`livekit control bound` beyond). A message with nothing waiting ahead
   * of it goes out within the call, beside any still going out. With transcription output, what a message the
   * transport takes says of the conversation is written to the room's transcription first, as the module's
   * "Transcription" part describes, without waiting for the write; it is written for a phone caller too.
   *
   * @throws {Error} When the transport is not open or the room has no local participant, and `livekit control bound`
   *   when 64 messages wait already.
   */
  async sendControl(message: ServerTextMessage): Promise<void> {
    if (this._state !== 'open') throw new Error('LiveKitStreamTransport: cannot send while ' + this._state);
    // The barge-in action the track takes, outside participant playout.
    const action = message.type === 'barge_in' && this.publisher && this.publisher.playout !== 'participant' ? message.action : undefined;
    const previous = this.waitingControls > 0 ? this.controls : undefined;
    // A message that would wait is refused, before it acts on the track, once 64 wait already.
    if ((previous || action?.type === 'cancel') && this.waitingControls >= 64) throw new Error('livekit control bound');
    let cleared: Promise<void> | undefined;
    // The chunks a pause's hold keeps whole, which still count on the agent's line once they have played.
    let whole: ReadonlySet<number> | undefined;
    if (action?.type === 'cancel') {
      cleared = this.publisher!.clearPlayback();
      // Handled here as well, so a clear that fails while an earlier message is still going out is no unhandled rejection.
      cleared.catch(() => {});
    } else if (action?.type === 'pause') whole = this.publisher!.pause();
    else if (action?.type === 'resume') this.publisher!.resume();
    this.transcribe(message, whole);
    if (!previous && !cleared) return this.deliver(message);
    this.waitingControls++;
    const sent = (async () => {
      try {
        // The messages that wait go out one at a time, each once the one ahead of it has gone out or failed.
        if (previous) await previous;
        if (cleared) await this.clearOrDeadline(cleared);
        // The messages held while nobody was linked were asked for before this one, so they go out first.
        if (this.heldDelivery) await this.heldDelivery;
      } finally { this.waitingControls--; }
      await this.deliver(message);
    })();
    // A failed message is its caller's to report; the messages behind it still go out.
    this.controls = sent.catch(() => {});
    return sent;
  }
  /**
   * Waits for a cancel's clear, at most the publisher's `receiptTimeoutMs` plus `maxDurationMs`, the bound of its playout
   * wait: a clear whose capture never returns does not hold the cancel and the messages behind it. A clear that fails
   * rejects.
   */
  private async clearOrDeadline(cleared: Promise<void>): Promise<void> {
    const { receiptTimeoutMs, maxDurationMs } = this.options.publisher!;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([cleared, new Promise<void>((resolve) => { timer = setTimeout(resolve, receiptTimeoutMs + maxDurationMs); })]);
    } finally { clearTimeout(timer); }
  }
  /** The participant the transport hears and answers, while it is linked and in the room. */
  private linkedParticipant(): LiveKitParticipantLike | undefined { return this.linked === undefined ? undefined : this.options.room.remoteParticipants.get(this.linked); }
  /** Whether a control message has nobody to read it: nobody is linked, or the linked participant is a phone caller. */
  private nobodyReads(): boolean { return this.linked === undefined || isLiveKitSipParticipant(this.linkedParticipant()); }
  /**
   * Sends one of the session's messages to the linked participant. While nobody is linked it is held for the first
   * participant linked instead: the last eight are held, an older one is dropped, and one warning line says so the first
   * time.
   */
  private deliver(message: ServerTextMessage): Promise<void> {
    if (this.linked !== undefined) return this.sendToLinked(message);
    this.heldMessages.push(message);
    if (this.heldMessages.length > HELD_MESSAGES) {
      this.heldMessages.shift();
      if (!this.heldDropWritten) { this.heldDropWritten = true; this.warn(`LiveKitStreamTransport: nobody is linked, so the oldest held message was dropped; the last ${HELD_MESSAGES} are held`); }
    }
    return Promise.resolve();
  }
  /** Sends a message to the linked participant; a phone caller, who reads no text streams, is sent nothing. */
  private sendToLinked(message: ServerTextMessage): Promise<void> { return this.nobodyReads() ? Promise.resolve() : this.sendWire(message); }
  /**
   * Sends the messages held while nobody was linked to the participant just linked: in order, one at a time, each once
   * the one before it has gone out or failed, ahead of every message asked for since, and each counted among the messages
   * that wait until it goes out. Their callers' sends resolved when they were held, so one that fails is reported as the
   * warning `livekit held message failed`, once for the lot.
   */
  private deliverHeld(): void {
    const held = this.heldMessages.splice(0);
    if (held.length === 0) return;
    this.waitingControls += held.length;
    let reported = false;
    let ahead: Promise<void> = Promise.resolve();
    for (const message of held) {
      const before = ahead;
      ahead = (async () => {
        try { await before; } finally { this.waitingControls--; }
        if (this._state !== 'open') return;
        try { await this.sendToLinked(message); } catch {
          if (this._state === 'open' && !reported) { reported = true; this.warnOf(new Error('livekit held message failed')); }
        }
      })()
        // A 'warning' listener that throws is reported as the transport's error.
        .catch((error: unknown) => { if (this._state === 'open') this.emitErrorSafe(error instanceof Error ? error : new Error(String(error))); });
    }
    const delivered = ahead;
    this.heldDelivery = delivered;
    // The messages asked for from now on wait behind them, as behind any message that waits.
    this.controls = Promise.all([this.controls, delivered]).then(() => undefined);
    void delivered.then(() => { if (this.heldDelivery === delivered) this.heldDelivery = undefined; });
  }
  /**
   * Writes what a message the session sends says of the conversation. A `transcript` is a line of the user's, opened by
   * the first one after a final and closed by its final. `agent_speaking` opens the agent's line of the reply, ending
   * one still open as a cut; `agent_done`, which the session sends once the reply played, ends it with the reply's
   * text, or with the text proven played alone when the wait for the reply's playout failed, the publisher refused a
   * chunk of the reply, a pause held the track during the reply, or the message carries no text, as the session sends
   * it for a reply it vouches for none of; a
   * `barge_in` `cancel` cuts it. A pause the track holds forgets every chunk the track had begun to
   * take and every segment one of them belongs to (`forgetCut()`), while a segment the hold keeps whole still counts
   * once it has played.
   *
   * @param whole - The sequences of the chunks a `pause` the track took keeps whole; unset for any other message.
   */
  private transcribe(message: ServerTextMessage, whole: ReadonlySet<number> | undefined): void {
    if (message.type === 'transcript') {
      if (!this.userOutput) return;
      const itemId = this.userLine ??= `${this.id}:user-${++this.userLines}`;
      if (message.isFinal) this.userLine = undefined;
      this.writeLine(this.userOutput, { text: message.text, isFinal: message.isFinal, confidence: message.confidence, words: [] }, itemId);
    } else if (message.type === 'agent_speaking') {
      if (!this.agentOutput) return;
      this.cutAgentLine();
      this.agentLine = { itemId: `${this.id}:agent-${++this.agentLines}`, tracker: new PlayedTextTracker(), sent: new Map(), segment: [], segmentCut: false, written: '', playoutFailed: false, paused: false };
    } else if (message.type === 'agent_done') {
      // A reply whose playout wait failed or one of whose chunks was refused, or that a pause held, is unproven past
      // what was acknowledged, and one whose agent_done carries no text is one the session vouches for none of: the
      // line keeps what the track proved played.
      const line = this.agentLine;
      this.endAgentLine(line && (line.playoutFailed || line.paused || message.text === '') ? line.tracker.playedText : message.text);
    } else if (message.type === 'barge_in') {
      if (message.action.type === 'cancel') this.cutAgentLine();
      else if (whole) this.forgetCut(whole);
    }
  }
  /**
   * Records a chunk of the reply on its line: it joins the segment being sent, and one that carries a boundary ends the
   * segment, which counts once that chunk is acknowledged, unless a pause cut into the segment.
   */
  private record(line: AgentLine, sequence: number, boundary: TtsTextBoundary | undefined): void {
    line.segment.push(sequence);
    if (!boundary) return;
    const segment = line.segment; const cut = line.segmentCut;
    line.segment = []; line.segmentCut = false;
    // A segment whose start a pause cleared from the track is not proven heard, however its last chunk plays.
    if (cut) return;
    line.tracker.sent(sequence, boundary); line.sent.set(sequence, { boundary, segment });
  }
  /**
   * A pause cleared the track's queue: every chunk of the reply the track had begun to take is unproven, so the line
   * forgets each segment not yet counted that holds one, the segment being sent included, and keeps each whose chunks
   * the hold keeps whole, none of their frames taken, so it counts once it has played after the resume.
   *
   * @param whole - The sequences of the chunks the hold keeps whole (`LiveKitAudioPublisher.pause()`).
   */
  private forgetCut(whole: ReadonlySet<number>): void {
    const line = this.agentLine; if (!line) return;
    line.paused = true;
    if (line.segment.some((sequence) => !whole.has(sequence))) line.segmentCut = true;
    line.tracker.cleared();
    for (const [sequence, { boundary, segment }] of line.sent) {
      if (segment.every((chunk) => whole.has(chunk))) line.tracker.sent(sequence, boundary);
      else line.sent.delete(sequence);
    }
  }
  /**
   * Counts the chunks with these sequences as played on the agent's line, while it is still the reply's line and the
   * transport is open, and writes the line as an interim when its played text grew.
   */
  private acknowledge(line: AgentLine, sequences: readonly number[]): void {
    if (line !== this.agentLine || this._state !== 'open' || !this.agentOutput) return;
    // A chunk counted goes from the line's record, so a pause later never records it again.
    for (const sequence of sequences) if (line.sent.delete(sequence)) line.tracker.acknowledged(sequence);
    const played = line.tracker.playedText;
    if (played === line.written) return;
    line.written = played;
    this.writeLine(this.agentOutput, { text: played, isFinal: false, confidence: 1, words: [] }, line.itemId);
  }
  /** Ends the agent's line, if one is open, with a final holding `text`. */
  private endAgentLine(text: string): void {
    const line = this.agentLine; if (!line || !this.agentOutput) return;
    this.agentLine = undefined;
    this.writeLine(this.agentOutput, { text, isFinal: true, confidence: 1, words: [] }, line.itemId);
  }
  /**
   * Ends the agent's line of a cut reply with the text proven played. With none proven, the final is empty: it takes
   * back a line the room was shown, and a line it was not shown stays unwritten.
   */
  private cutAgentLine(): void { if (this.agentLine) this.endAgentLine(this.agentLine.tracker.playedText); }
  /**
   * Writes one line without holding up a send. A write that fails while the transport is open is reported as the
   * warning `livekit transcription failed`, once for a run of failed writes, as while the room's connection recovers,
   * until a write goes out again. A `'warning'` listener that throws is reported as the transport's error.
   */
  private writeLine(output: LiveKitTranscriptionOutput, event: TranscriptEvent, itemId: string): void {
    output.write(event, { itemId }).then(
      (sent) => { if (sent) this.transcriptionFailing = false; },
      () => {
        if (this._state !== 'open' || this.transcriptionFailing) return;
        this.transcriptionFailing = true;
        this.warnOf(new Error('livekit transcription failed'));
      }
    ).catch((error: unknown) => { if (this._state === 'open') this.emitErrorSafe(error instanceof Error ? error : new Error(String(error))); });
  }
  /** Stops input synchronously without disconnecting the host-owned room. Native cleanup is awaited through whenClosed. */
  close(_code?: number, _reason?: string): void {
    if (this._state === 'closing' || this._state === 'closed') return; this._state = 'closing';
    this.options.room.unregisterTextStreamHandler(this.topic);
    // Only a topic the transport holds is let go: a room that already handled the text-input topic keeps its handler.
    if (this.textInputTopic !== undefined) this.options.room.unregisterTextStreamHandler(this.textInputTopic);
    if (this.closeOnDeparture) this.options.room.off('participantDisconnected', this.participantDisconnected);
    this.options.room.off(this.roomDtmfEvent, this.onDtmf);
    this.stopWaitingForFirst();
    // what a pause held goes with the transport: a resume after the close emits none of it, and no gap; so do the
    // messages held while nobody was linked
    this.source.close(); this.held.length = 0; this.heldMs = 0; this.droppedMs = 0; this.heldMessages.length = 0;
    const readers = [...this.readers, ...this.textInputReaders]; this.readers.clear(); this.textInputReaders.clear();
    this.closing = (async () => {
      const results = await Promise.allSettled([this.source.whenClosed(), this.inputPump, this.publisher?.close() ?? Promise.resolve(), ...readers.map((reader) => reader.close?.() ?? Promise.resolve())]);
      if (results.some((r) => r.status === 'rejected')) throw new Error('livekit cleanup incomplete');
    })();
    this.closing.catch(() => this.emitErrorSafe(new Error('livekit cleanup incomplete')));
    this._state = 'closed'; this.emit('close');
  }
  /** Positive native unpublish/disposal acknowledgement; rejection leaves the manager's media fence incomplete. */
  whenClosed(): Promise<void> { return this._state === 'closed' ? this.closing : Promise.reject(new Error('transport still open')); }
  private readonly participantDisconnected = (participant: { identity: string }): void => { if (participant.identity === this.linked) this.close(); };
  /** Emits the participant's frames until the source ends, then closes. */
  private async pump(): Promise<void> {
    try {
      for await (const frame of this.source) {
        if (this._state !== 'open') break;
        if (!this.paused) { this.emit('audio', frame); continue; }
        this.held.push(frame); this.heldMs += frameMs(frame);
        while (this.heldMs > this.bufferMs && this.held.length) {
          const oldMs = frameMs(this.held.shift()!); this.heldMs -= oldMs; this.droppedMs += oldMs;
        }
      }
    } catch (error) { this.emitErrorSafe(this.publisher ? new Error('livekit input failed') : error instanceof Error ? error : new Error(String(error))); }
    finally { if (this._state === 'open') this.close(); }
  }
  /** Reads one text stream through its async iterator: at most `maxBytes` bytes within five seconds, then closes it. */
  private async readBounded(reader: LiveKitTextStreamReaderLike, maxBytes = 4096): Promise<string> {
    if (!reader[Symbol.asyncIterator]) throw new Error('bounded text reader required');
    let total = 0; let text = ''; let timer: ReturnType<typeof setTimeout> | undefined;
    const work = (async () => {
      const iterator = reader[Symbol.asyncIterator]!();
      try {
        for (;;) { const next = await iterator.next(); if (next.done) return text;
          total += Buffer.byteLength(next.value); if (total > maxBytes) throw new Error('text bound'); text += next.value;
        }
      } finally { await reader.close?.(); }
    })();
    try {
      return await Promise.race([work, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { closeTextReader(reader); reject(new Error('text deadline')); }, 5000); })]);
    } finally { if (timer) clearTimeout(timer); }
  }
  private readonly onText = (reader: LiveKitTextStreamReaderLike, participant: { identity: string }): void => {
    // Another sender's stream, one that came while nobody is linked, or one that came as the transport closed: released unread.
    if (participant.identity !== this.linked || this._state !== 'open') { closeTextReader(reader); return; }
    if (this.publisher && this.readers.size >= 4) { closeTextReader(reader); this.emitErrorSafe(new Error('livekit control refused')); this.close(); return; }
    this.readers.add(reader);
    // Once setParticipant() links another participant, what this stream delivers, or how it fails, reaches nobody.
    const link = this.links;
    const read = this.publisher ? this.readBounded(reader, CONTROL_TEXT_INPUT_MAX_BYTES) : reader.readAll();
    void read.then((text) => {
      if (!this.reads(link)) return; let value: unknown; try { value = JSON.parse(text); } catch { throw new Error('LiveKitStreamTransport: failed to parse inbound text message as JSON'); }
      if (this.publisher) {
        // A page that speaks the client protocol sends what its user types here: it is taken as text input takes a text.
        if (typeof value === 'object' && value !== null && !Array.isArray(value) && (value as { type?: unknown }).type === 'text_input') {
          this.takeTextInput((value as { text?: unknown }).text); return;
        }
        if (Buffer.byteLength(text) > CONTROL_MAX_BYTES) throw new Error('livekit control bound');
        const receipt = PlaybackAcknowledgementSchema.safeParse(value);
        if (receipt.success) { this.publisher.receiveReceipt(receipt.data); return; }
        // A page that transcribes on its own device sends its lines, which a session without a call profile reads.
        this.emit('message', isClientTranscriptMessage(value) ? value : controlSchema.parse(value));
      } else this.emit('message', value as ClientTextMessage);
    }).catch((error: unknown) => {
      if (!this.reads(link)) return;
      this.emitErrorSafe(this.publisher ? new Error('livekit control refused') : error instanceof Error ? error : new Error(String(error)));
      if (this.publisher) this.close();
    }).finally(() => { this.readers.delete(reader); });
  };
  /**
   * Takes a stream on the text-input topic. The linked participant's, while the transport is open, is read, with bounds
   * when its reader has an async iterator and whole otherwise, and emitted as a `text_input` message once
   * `isClientTextInputMessage()` accepts it; a text it refuses, or a stream that fails or passes the bounds, is dropped
   * and reported as the warning `livekit text input refused`, and the transport stays open. Any other stream is closed
   * unread.
   */
  private readonly onTextInput = (reader: LiveKitTextStreamReaderLike, participant: { identity: string }): void => {
    if (participant.identity !== this.linked || this._state !== 'open') { closeTextReader(reader); return; }
    this.textInputReaders.add(reader);
    // Once setParticipant() links another participant, what this stream delivers, or how it fails, reaches nobody.
    const link = this.links;
    const read = reader[Symbol.asyncIterator] ? this.readBounded(reader, TEXT_INPUT_MAX_BYTES) : reader.readAll();
    // The warning names the refusal, never the text; an 'error' would end the session on the transport.
    const refused = (): void => { if (this.reads(link)) this.warnOf(new Error('livekit text input refused')); };
    void read.then((text) => { if (this.reads(link)) this.takeTextInput(text); }, refused)
      // A 'message' or 'warning' listener that throws is reported as the transport's error, as the control topic reports one.
      .catch((error: unknown) => { if (this._state === 'open') this.emitErrorSafe(error instanceof Error ? error : new Error(String(error))); })
      .finally(() => { this.textInputReaders.delete(reader); });
  };
  /**
   * Takes a text the linked participant typed: emitted as `{ type: 'text_input', text }` once `isClientTextInputMessage()`
   * accepts it, and otherwise dropped and reported as the warning `livekit text input refused`, which names no text.
   */
  private takeTextInput(text: unknown): void {
    const message = { type: 'text_input' as const, text };
    if (isClientTextInputMessage(message)) this.emit('message', { type: 'text_input', text: message.text });
    else this.warnOf(new Error('livekit text input refused'));
  }
  /** An error event belongs to its listener; an unobserved listen-only error uses the selected diagnostic sink. */
  private emitErrorSafe(error: Error): void {
    if (this.listenerCount('error')) this.emit('error', error);
    else if (this.publisher === undefined) {
      if (this.options.logger === undefined && isContentSafeTelemetryEnabled()) console.warn();
      else this.warn('[livekit-stream-transport] error (no listener attached):', error.message);
    }
  }
  /** Nonfatal warnings retain their event/logger path; the safe console fallback reads no error content. */
  private warnOf(warning: Error): void {
    if (this.listenerCount('warning')) this.emit('warning', warning);
    else if (this.options.logger === undefined && isContentSafeTelemetryEnabled()) console.warn();
    else this.warn(`LiveKitStreamTransport: ${warning.message}`);
  }
  /** Preserve an explicit host logger and route only the console fallback through this module's safe binding. */
  private warn(...parts: string[]): void {
    if (this.options.logger) this.options.logger.warn(parts.join(' '));
    else console.warn(...parts);
  }
}
