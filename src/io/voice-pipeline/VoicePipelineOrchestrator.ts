/**
 * @module voice-pipeline/VoicePipelineOrchestrator
 *
 * Central state machine that wires together transport, STT, endpoint detection,
 * TTS, barge-in handling, and the agent session into a coordinated real-time
 * voice conversation loop.
 *
 * ## State transitions
 *
 * ```
 * IDLE -----> startSession() ---------> LISTENING
 * LISTENING -> turn_complete ----------> PROCESSING
 * LISTENING -> typed text -------------> PROCESSING
 * PROCESSING -> LLM tokens start -----> SPEAKING
 * SPEAKING --> TTS flush_complete -----> LISTENING (once played out, on a transport that reports it)
 * SPEAKING --> barge-in (cancel) ------> INTERRUPTING -> LISTENING
 * SPEAKING --> typed text -------------> INTERRUPTING -> LISTENING -> PROCESSING
 * ANY ------> transport disconnect ----> CLOSED
 * ANY ------> a part of it fails ------> CLOSED
 * ANY ------> stopSession() -----------> CLOSED
 * ```
 *
 * ## Two runtimes
 *
 * Without a call profile the orchestrator runs the components the caller
 * injects. Failures stay inside the session: an `'error'` from the STT session,
 * the TTS session, the transport or the endpoint detector, an STT or TTS
 * session's `close` that the session's own stop did not make (for STT, one that
 * did not follow a `flush()` the host made to end the input), and a turn whose agent
 * stream or synthesis flush fails, end this session and no other, while a
 * transport send that rejects, and a TTS session's `'warning'`, are reported
 * and end nothing.
 *
 * `overrides.callProfile` selects the call runtime instead: one scoped call
 * whose input is one sequenced 16 kHz mono fan-out to a scoped STT session, a
 * VAD session and an audio endpoint detector; each reply synthesizes through a
 * pull-contract TTS session into playback the transport acknowledges; results
 * carry worker and inference generations and a transport epoch, so a stale one
 * cannot speak; a TTS session's `'warning'` is reported and ends nothing, as
 * without a profile, and the reply it came in joins as interrupted with what
 * its acknowledged playback proves heard; interruption follows measured
 * speech; and the physical transport can be detached and reattached without
 * ending the call.
 *
 * ## Design notes
 *
 * - The orchestrator does not resolve providers from ExtensionManager: every
 *   component is injected via {@link VoicePipelineOverrides}.
 * - Event wiring is done once during `startSession()` and never rewired. The
 *   endpoint detector is the host's, which can hand it to one session after
 *   another: a stop removes the listeners the session added to it.
 * - Without a call profile, a client that transcribes on its own device sends
 *   `transcript` messages ({@link ClientTranscriptMessage}) in place of audio;
 *   they reach the endpoint detector as the STT session's transcripts do, each
 *   final joined with the turn's earlier ones (a backchannel the detector
 *   would drop reaches it on its own), the client's lines standing in for its
 *   speech events (`_wireClientTranscripts`). A session takes its
 *   speech from the first source it receives, audio or transcript messages,
 *   and drops what arrives from the other, reporting the first drop as
 *   `'error'` (`_takesSpeechFrom`). A call profile ends the call on a
 *   transcript message, as on any client message but its controls and
 *   typed text.
 * - Both runtimes take the user's typed text, a `text_input` message that `isClientTextInputMessage()` accepts, as a
 *   user turn of its own, whatever the session takes its speech from: `conversation_item_added` with
 *   `source: 'text'` and `endpointReason: 'manual'`, with no `turn_complete` and no `user_input_transcribed`, and the
 *   speech heard so far is dropped, with a client's open transcript lines: what the client still sends of them is
 *   dropped too, and the next line it opens is a speech start of its own. A text that comes while the session is
 *   `speaking`, before or after the reply's first word, cuts the reply as a `cancel` barge-in does, with
 *   `speechDurationMs: 0`; a reply cut before its first word adds no assistant item. Without a call profile the
 *   text's turn starts once the agent's request for the cut
 *   reply has ended, since an agent answers one request at a time, or `TEXT_TURN_UNWIND_MS` after the cut when that
 *   request has not ended, and a reply that took the floor meanwhile is cut in its turn (`_onClientText`); a call
 *   profile cuts through `interrupt()` and its generation fence (`takeText`), where a turn the agent has yet to answer
 *   is aborted with no `barge_in`, and takes texts one after another: one that arrives while the generation changes
 *   waits for the change, at most four behind the one being taken. A `text_input` message the check refuses, one
 *   past those four, or one that finds the call detached, is dropped and reported as a warning naming the reason,
 *   never the text (`'error'`, or a console warning when nothing listens, and a recoverable `session_error`).
 * - A transport that plays one audio format alone (`IStreamTransport.playbackFormat`, `'pcm'` for
 *   `LiveKitStreamTransport` with a publisher) gets it: the TTS session is asked for that format, and a chunk in
 *   another one is reported once, naming the TTS provider, and not sent.
 * - A watchdog timer prevents a session without a call profile from staying in
 *   LISTENING forever if the user walks away (default 30 s). The watchdog
 *   resets after each completed turn.
 * - An endpoint detector that takes `setAgentContext()` hears whether the
 *   agent holds the floor: not as the session starts, from the moment each
 *   user turn completes, and not again once the reply ends or a barge-in
 *   cuts it. From the session's first utterance, `HeuristicEndpointDetector`
 *   drops a backchannel such as "uh huh" or "Sure." only while the agent
 *   holds the floor, takes every final said while the agent listens as the
 *   user's, a lone "okay" included, and never takes a final that ends with
 *   `?` for a backchannel.
 * - Without a call profile, speech that starts while the agent speaks
 *   interrupts the reply until the floor is decided (`Interruption`). It is
 *   measured from its start: the barge-in handler is asked with
 *   `speechDurationMs: 0`, then every `BARGEIN_ASK_INTERVAL_MS` (100 ms)
 *   while the speech lasts, on each of its transcripts and at its end, each
 *   time with the speech so far, until it answers `cancel` or the floor is
 *   decided. A `pause` holds the reply's audio while the TTS session goes on.
 *   When the speech ends, a final with words cuts the reply; an empty final,
 *   a backchannel or no final within `falseInterruptionMs` is a false
 *   interruption, and the reply resumes: a `resume` control, then the audio
 *   the pause held. A reply that resumed before the speech's final came goes
 *   on listening for it until the reply ends: a final with words that comes
 *   then still cuts the reply. The endpoint detector hears the speech once
 *   the floor is decided, so the speech that cuts a reply is the user's turn.
 * - Without a call profile, a reply ends once its TTS session has reported
 *   `flush_complete` and the audio it was sent has played out
 *   (`_finishReply`): on a transport that reports its playout
 *   (`IStreamTransport.waitForPlayout()`, as a speaking
 *   `LiveKitStreamTransport` does), when that says so, and on any other one
 *   when the audio's own duration has passed, each chunk counted from when it
 *   was sent at the earliest (`VoicePipelineConfig.maxPlayoutWaitMs`). Until
 *   then the pipeline stays `speaking`, so speech over the rest of the reply
 *   interrupts it, and `agent_done` waits.
 * - Both runtimes emit the session events of `VoiceSessionEventMap` on the
 *   session `startSession()` returns, and the orchestrator emits them too,
 *   but `error` and `state_change` (`SessionEvents`): each through
 *   `emitEach()`, so a listener that throws is reported and the listeners
 *   after it still run. Without a call profile the session sends its client
 *   `session_started` as it opens and `session_ended` as a stop closes a
 *   transport that is still open.
 */

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { ILogger } from '../../core/logging/ILogger.js';

import { AudioFanout } from './AudioFanout.js';
import { PlaybackQueue, type PlaybackObserver, type PlaybackQueueLimits } from './PlaybackQueue.js';
import { CallAudioTimeline } from './audioTimeline.js';
import type { CallAudioFrame, CallOutputAudioEvent } from '../channels/telephony/capabilities.js';
import { TtsUsageMeter } from './TtsUsageMeter.js';
import {
  copyAudioIdentity,
  sameVoiceGeneration,
  type AudioFrame,
  type AudioIdentity,
  type BargeinAction,
  type ClientTextMessage,
  type ClientTranscriptMessage,
  type EncodedAudioChunk,
  type EndpointReason,
  type IBargeinHandler,
  type IDiarizationEngine,
  type IEndpointDetector,
  type IAudioEndpointDetector,
  type IVadSession,
  type IStreamTransport,
  type IPlaybackTransport,
  type IStreamingSTT,
  type IStreamingTTS,
  type IVoicePipelineAgentSession,
  type PipelineState,
  type StreamingSTTSession,
  type ScopedStreamingSTTSession,
  type StreamingTTSSession,
  type TranscriptEvent,
  type TranscriptWord,
  type ScopedTranscriptEvent,
  type TurnCompleteEvent,
  type ScopedTurnCompleteEvent,
  type CapturedTurn,
  type TurnCapture,
  type VadEvent,
  type VadFrameEvent,
  type StreamingTTSUsageEvent,
  type VoiceAgentState,
  type VoiceGeneration,
  type VoicePipelineConfig,
  type VoicePipelineSession,
  type VoiceSessionErrorSource,
  type VoiceSessionEventMap,
  type VoiceTurnMetadata,
  type VoiceUserState,
  type ServerTextMessage,
} from './types.js';
import { isClientTranscriptMessage, transcriptEventFromClient } from './clientTranscript.js';
import { isClientTextInputMessage, MAX_TEXT_INPUT_LENGTH } from './clientTextInput.js';
import { describeReason, isError } from './describeReason.js';
import { speechEdgeItem, sttSpeechEvent } from './speechEdgeItem.js';
import type { VoiceEventListener } from './VoiceEventEmitter.js';
import type { ResolveStreamingProviderContext } from './providerLoader.js';
import { createContentSafeConsole } from '../../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('voice');

/**
 * How long a client's open transcript line lasts with no message before it is
 * closed as by an empty final (`_wireClientTranscripts`), so a line whose final
 * never comes holds no speech open.
 */
const CLIENT_LINE_TIMEOUT_MS = 5_000;

/** The most transcript lines a client holds open; one more makes the oldest give way. */
const CLIENT_MAX_OPEN_LINES = 8;

/** The most text a turn of a client's joined finals reaches the endpoint detector with. */
const CLIENT_TURN_MAX_TEXT = 16_000;

/**
 * How often the barge-in handler is asked again while the user speaks over the reply, in milliseconds, so that a
 * handler deciding by `speechDurationMs`, as the stock handlers do, acts within this of its threshold.
 */
const BARGEIN_ASK_INTERVAL_MS = 100;

/**
 * How long a reply paused by barge-in waits, after the speech that paused it ends, for that speech's final before it
 * resumes, by default (`VoicePipelineConfig.falseInterruptionMs`).
 */
const DEFAULT_FALSE_INTERRUPTION_MS = 1_500;

/**
 * The longest a reply stays `speaking` after its synthesis completes on a transport that cannot report its playout,
 * by default (`VoicePipelineConfig.maxPlayoutWaitMs`).
 */
const DEFAULT_MAX_PLAYOUT_WAIT_MS = 30_000;

/**
 * How long typed text waits for the agent's request for the reply it cut to end before the agent is asked anyway
 * (`_onClientText`): an agent whose stream does not end after `abort()` holds no later message of the client's.
 */
const TEXT_TURN_UNWIND_MS = 2_000;

/**
 * How long a call profile's interruption, detach and close wait for the agent's stream of a cut reply to end after
 * `abort()`, by default (`CallPipelineProfile.abortGraceMs`): an agent whose stream does not end must not hold the call.
 */
const DEFAULT_ABORT_GRACE_MS = 2_000;

/** The most typed texts a call profile holds while a text before them is taken; one more is dropped with a warning. */
const MAX_WAITING_TEXTS = 4;

/** The longest delay `setTimeout()` keeps; a longer one would fire at once. */
const MAX_TIMER_MS = 2_147_483_647;

/** How long a stop waits for the client to have its `session_ended` before the transport closes, in milliseconds. */
const SESSION_ENDED_SEND_MS = 500;

/**
 * A failure of one part of a session, naming the part for `session_error`. It carries no text of the failure it
 * stands for, which can hold what was said; the session reports it content-free.
 */
class PartFailure extends Error {
  constructor(readonly source: VoiceSessionErrorSource) {
    super('voice pipeline part failed');
  }
}

/**
 * Runs `work`; a throw becomes a {@link PartFailure} of `source`, unless it is one already, which names its own part.
 *
 * @param source - The part `work` runs.
 * @param work - What to run.
 * @returns What `work` returns.
 */
function inPart<T>(source: VoiceSessionErrorSource, work: () => T): T {
  try {
    return work();
  } catch (err) {
    throw err instanceof PartFailure ? err : new PartFailure(source);
  }
}

/**
 * Awaits `work`; a throw or a rejection becomes a {@link PartFailure} of `source`, unless it is one already, which
 * names its own part: a TTS session that hands on its sink's transport failure reports the transport.
 *
 * @param source - The part `work` runs.
 * @param work - What to run.
 * @returns What `work` resolves with.
 */
async function inPartAsync<T>(source: VoiceSessionErrorSource, work: () => T | PromiseLike<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    throw err instanceof PartFailure ? err : new PartFailure(source);
  }
}

/**
 * Yields what `iterable` yields; a throw or a rejection of the iterable's own becomes a {@link PartFailure} of
 * `source`, unless it is one already. A throw or a `break` in the loop that consumes it closes it, and the iterable
 * with it, as a `for await` over the iterable itself would.
 *
 * @param source - The part the iterable comes from.
 * @param iterable - The values, such as an agent's reply tokens.
 * @returns The same values.
 */
async function* fromPart<T>(source: VoiceSessionErrorSource, iterable: AsyncIterable<T>): AsyncGenerator<T> {
  try {
    for await (const value of iterable) yield value;
  } catch (err) {
    throw err instanceof PartFailure ? err : new PartFailure(source);
  }
}

/**
 * Awaits a playback queue's `enqueue()` or `drain()`. A rejection the transport caused, a refused send or a playback
 * acknowledgement that failed or did not match, becomes a {@link PartFailure} of `'transport'`; any other, such as a
 * chunk the queue refused before it reached the transport, is handed on as it came, for the TTS session to report.
 *
 * @param queue - The reply's playback queue.
 * @param playing - What `enqueue()` or `drain()` returned.
 */
async function played(queue: PlaybackQueue, playing: Promise<void>): Promise<void> {
  try {
    await playing;
  } catch (err) {
    throw queue.transportFailed ? new PartFailure('transport') : err;
  }
}

/**
 * Hands an event to each of `target`'s listeners for it, in order, as `emit()` would, except that a listener that
 * throws or rejects goes to `report` and the listeners after it still run. `emit()` stops at a throw, which would skip
 * the listeners after it (`waitForUserTurn()`'s among them) and throw into the code that raised the event: an endpoint
 * detector's handler, or a stop that has not yet closed the session's parts. Once `stopped` answers `true`, as it does
 * after a listener has closed the session, the listeners after it get nothing.
 *
 * @param target - The emitter whose listeners get the event.
 * @param event - The event.
 * @param args - What each listener is handed.
 * @param report - Takes a listener's throw or rejection, and what failed.
 * @param stopped - Whether the event is to go no further.
 */
function emitEach(
  target: EventEmitter,
  event: string,
  args: unknown[],
  report: (err: unknown, what: string) => void,
  stopped: () => boolean = () => false
): void {
  for (const listener of target.rawListeners(event)) {
    if (stopped()) return;
    try {
      const result: unknown = (listener as (...values: unknown[]) => unknown).apply(target, args);
      // Promise.resolve() also takes a promise of another realm or library, and leaves any other value alone.
      Promise.resolve(result).catch((err: unknown) => report(err, `a ${event} listener failed`));
    } catch (err) {
      report(err, `a ${event} listener failed`);
    }
  }
}

/** The built-in error types a console warning names, each by a label of its own (`kindOf`). */
const BUILT_IN_ERRORS: ReadonlyArray<readonly [new (...args: never[]) => Error, string]> = [
  [TypeError, 'TypeError'],
  [RangeError, 'RangeError'],
  [SyntaxError, 'SyntaxError'],
  [ReferenceError, 'ReferenceError'],
  [EvalError, 'EvalError'],
  [URIError, 'URIError'],
  [AggregateError, 'AggregateError'],
];

/**
 * A failure named by its type alone, without throwing, for a console warning that must not carry the failure's text:
 * a listener's own error can quote the event it was handed, such as a transcript. The label is fixed, never read from
 * the error, whose `name` the listener sets as it likes.
 *
 * @param reason - What was thrown or rejected with.
 * @returns A built-in error type's label, such as `TypeError`; `Error` for any other `Error`; or else the value's type.
 */
function kindOf(reason: unknown): string {
  try {
    if (!isError(reason)) return `a thrown ${typeof reason}`;
    for (const [type, label] of BUILT_IN_ERRORS) if (reason instanceof type) return label;
    return 'Error';
  } catch {
    return `an unprintable ${typeof reason}`;
  }
}

/**
 * The one speaker a transcript's words name, when every word that names a speaker names the same one.
 *
 * @param words - The transcript's words.
 * @returns The speaker, or `undefined` when no word names one or two words name different ones.
 */
function speakerOf(words: readonly TranscriptWord[] | undefined): string | undefined {
  let speaker: string | undefined;
  for (const word of words ?? []) {
    if (word.speaker === undefined) continue;
    if (speaker !== undefined && word.speaker !== speaker) return undefined;
    speaker = word.speaker;
  }
  return speaker;
}

/**
 * Why a `text_input` message failed `isClientTextInputMessage()`, by the check's own rules, for the warning that
 * reports its drop: the reason alone, never the text, which can be anything the user typed.
 *
 * @param message - The refused message.
 * @returns The reason.
 */
function textInputRefusal(message: { text?: unknown }): string {
  const { text } = message;
  if (typeof text !== 'string') return 'its text is not a string';
  if (text.trim().length === 0) return 'its text is blank';
  if (text.length > MAX_TEXT_INPUT_LENGTH) return `its text is over ${MAX_TEXT_INPUT_LENGTH} characters`;
  return 'it failed the check';
}

/** A transcript of the user's speech, from an STT session or a client's line, as `user_input_transcribed` reports it. */
interface HeardTranscript {
  /** The transcript's text. */
  text: string;
  /** Whether it is final. */
  isFinal: boolean;
  /** The transcriber's confidence, when it reported one. */
  confidence?: number;
  /** Its language, when the transcriber reported one. */
  language?: string;
  /** The transcriber's or the client's key for the utterance. */
  itemId?: string;
  /** The one speaker its words name. */
  speakerId?: string;
}

/**
 * The `user_input_transcribed` payload of a transcript: its text and finality, and each of its confidence, language,
 * speaker and key that it has.
 *
 * @param heard - The transcript.
 * @returns The payload.
 */
function transcribedEvent(heard: HeardTranscript): VoiceSessionEventMap['user_input_transcribed'] {
  return {
    transcript: heard.text,
    isFinal: heard.isFinal,
    ...(typeof heard.confidence === 'number' && Number.isFinite(heard.confidence) ? { confidence: heard.confidence } : {}),
    ...(heard.language ? { language: heard.language } : {}),
    ...(heard.speakerId ? { speakerId: heard.speakerId } : {}),
    ...(heard.itemId ? { itemId: heard.itemId } : {}),
    createdAt: Date.now(),
  };
}

/**
 * The fields of a session's configuration its `session_started` message carries: every field `VoicePipelineConfig`
 * declares but the provider options, `sttOptions` and `ttsOptions`, which can hold what a host keeps from its client.
 * One `true` per field, so the compiler checks that a field the type gains is named here or among the provider options.
 */
const CLIENT_CONFIG_FIELDS: Readonly<Record<Exclude<keyof VoicePipelineConfig, 'sttOptions' | 'ttsOptions'>, true>> = {
  stt: true,
  tts: true,
  endpointing: true,
  diarization: true,
  bargeIn: true,
  voice: true,
  format: true,
  language: true,
  maxTurnDurationMs: true,
  falseInterruptionMs: true,
  maxPlayoutWaitMs: true,
  userAwayTimeoutMs: true,
  ttsExpressiveness: true,
};

/**
 * The configuration a session's `session_started` message carries: the fields of the session's own that
 * {@link CLIENT_CONFIG_FIELDS} names. The provider options are left out, and so is any property the host's
 * configuration object carries that the type does not declare.
 *
 * @param config - The session's configuration.
 * @returns A copy of its declared fields, without `sttOptions` and `ttsOptions`.
 */
function clientConfig(config: VoicePipelineConfig): VoicePipelineConfig {
  const sent: Partial<Record<keyof VoicePipelineConfig, unknown>> = {};
  for (const field of Object.keys(CLIENT_CONFIG_FIELDS) as (keyof typeof CLIENT_CONFIG_FIELDS)[]) {
    if (config[field] !== undefined) sent[field] = config[field];
  }
  return sent as VoicePipelineConfig;
}

/**
 * The session events of one runtime ({@link VoiceSessionEventMap}): the agent's and the user's states, the timer that
 * reports the user `'away'`, and every event handed to the runtime's targets through {@link emitEach}. Once closed it
 * emits nothing more; the runtime emits `close` itself.
 */
class SessionEvents {
  /** What the agent is doing now. */
  agent: VoiceAgentState = 'initializing';
  /** What the user is doing now. */
  user: VoiceUserState = 'listening';
  /** Reports the user `'away'` once the user and the agent have both listened for `awayAfterMs`. */
  private away?: ReturnType<typeof setTimeout>;
  private closed = false;

  /**
   * @param targets - The emitters each event goes to, in order: the orchestrator, then the session (under a call
   *   profile, the call's own).
   * @param report - Takes a listener's throw or rejection, what failed, and the event it was handed.
   * @param awayAfterMs - `VoicePipelineConfig.userAwayTimeoutMs`; undefined, the user is never away.
   */
  constructor(
    private readonly targets: () => readonly EventEmitter[],
    private readonly report: (err: unknown, what: string, event: string) => void,
    private readonly awayAfterMs: number | undefined
  ) {}

  /**
   * Whether the session has closed: no event goes out from then on. A runtime that hands an event to listeners itself,
   * as each does the deprecated `state_change`, stops there too.
   */
  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Hands an event to every target's listeners, unless the session has closed. A listener that closes the session
   * ends the event there: no listener after it, of that target or the next, gets it after `close`.
   *
   * @param event - The event.
   * @param payload - Its payload.
   */
  emit<K extends keyof VoiceSessionEventMap>(event: K, payload: VoiceSessionEventMap[K]): void {
    for (const target of this.targets()) {
      if (this.closed) return;
      emitEach(target, event, [payload], (err, what) => this.report(err, what, event), () => this.closed);
    }
  }

  /**
   * Moves the agent to `state`, emitting `agent_state_changed` when it changes.
   *
   * @param state - What the agent does now.
   */
  agentTo(state: VoiceAgentState): void {
    if (this.closed || state === this.agent) return;
    const oldState = this.agent;
    this.agent = state;
    this.emit('agent_state_changed', { oldState, newState: state, createdAt: Date.now() });
    this.watchAway();
  }

  /**
   * Moves the user to `state`, emitting `user_state_changed` when it changes.
   *
   * @param state - What the user does now.
   */
  userTo(state: VoiceUserState): void {
    if (this.closed || state === this.user) return;
    const oldState = this.user;
    this.user = state;
    this.emit('user_state_changed', { oldState, newState: state, createdAt: Date.now() });
    this.watchAway();
  }

  /** Starts the away timer while the user and the agent both listen, and stops it otherwise. */
  private watchAway(): void {
    if (this.closed || this.awayAfterMs === undefined || this.agent !== 'listening' || this.user !== 'listening') {
      clearTimeout(this.away);
      this.away = undefined;
      return;
    }
    this.away ??= setTimeout(() => {
      this.away = undefined;
      this.userTo('away');
    }, Math.min(this.awayAfterMs, MAX_TIMER_MS));
  }

  /** The session has closed: the timer stops and no event is emitted any more. */
  close(): void {
    this.closed = true;
    clearTimeout(this.away);
    this.away = undefined;
  }
}

/** A failure a session ends on whose `session_error` has yet to go out. */
interface FailureEvent {
  /** The failure: the `Error` its `'error'` listeners were handed. */
  error: Error;
  /** The part it came from. */
  source: VoiceSessionErrorSource;
}

/** What the user's speech does, from the STT session's events or a client's transcript lines. */
interface SpeechEdges {
  /**
   * Speech began: a synthetic VAD event, carrying the item the transcriber named for the speech, and, while the agent
   * speaks, an interruption of the reply.
   */
  start(itemId?: string): Promise<void>;
  /** Speech ended: a synthetic VAD event, carrying the item the transcriber named for the speech. */
  end(itemId?: string): void;
  /**
   * A transcript of the speech arrived: during an interruption, a final counts toward the decision, and the barge-in
   * handler is asked again.
   */
  heard(text: string, isFinal: boolean): void;
  /**
   * Tells the endpoint detector something of the speech: at once, or, during an interruption, once the floor is
   * decided, in the order it came (`Interruption.told`).
   */
  tell(work: () => void): void;
}

/** A client's transcript lines, for a session that takes its speech from them (`_wireClientTranscripts`). */
interface ClientLines {
  /** The lines open, each with the timer that closes it as by an empty final. */
  open: Map<string, ReturnType<typeof setTimeout>>;
  /**
   * The lines typed text dropped while they were open (`_dropClientLines`), each with the timer that forgets it: what
   * the client still sends of one is dropped, until its final, or until it has had no message for
   * `CLIENT_LINE_TIMEOUT_MS`.
   */
  dropped: Map<string, ReturnType<typeof setTimeout>>;
  /** The finals of the endpoint detector's current turn, joined as the detector is told them. */
  finals: string[];
  /**
   * How many times the open lines were dropped (`_dropClientLines`): a message that waited for its speech start reads
   * it again, and one whose line was dropped meanwhile is dropped too.
   */
  clears: number;
  /**
   * How many times the host dropped the user's turn (`_dropHeard`: a capture's release, `clearUserTurn()`), read as each
   * message is admitted: a message admitted before a drop and taken after it is the dropped turn's, and is dropped too.
   */
  drops: number;
}

/** What a session without a call profile keeps of the reply being spoken. */
interface ReplyRecord {
  /** The failure of an active host prompt. */
  failure?: Error;
  /** Whether a refused chunk of the reply has been reported; the rest of its refusals are not. */
  audioRefusalReported: boolean;
  /**
   * When the audio sent so far will have played, on `Date.now()`'s clock, as a transport that cannot report its
   * playout plays it: each chunk after the one before it, from the moment it was sent at the earliest.
   */
  playsUntil: number;
  /** Whether the reply has its first word, from which the agent speaks (`agent_state_changed`). */
  started: boolean;
  /** Whether a chunk of the reply's audio has been sent (`_sendReplyAudio`). */
  audioSent: boolean;
  /**
   * Whether a wait for the reply's audio to play out failed (`_finishReply`), as a stalled LiveKit track's does once it
   * has discarded what it had not played: what of the reply was heard is then not known.
   */
  playoutFailed?: boolean;
  /**
   * Whether some of the reply may never have been played, so that what of it was heard is not known from then on, as
   * when its playout wait fails: a pause held the reply, after audio was sent, on a transport that plays the audio
   * itself (one with `waitForPlayout()`), which discards the audio its track held at the pause, as a speaking
   * `LiveKitStreamTransport` does (`_askBargein`); or the TTS session warned while the reply spoke, as one whose socket
   * failed to open for the reply, or whose segment failed and was spoken again, does.
   */
  discarded?: boolean;
  /** Whether this is a host prompt (`say()`) rather than the agent's reply to a turn: a turn capture does not cut it. */
  prompt?: boolean;
}

/** The owner of a session's user turns while it captures them (`captureTurns()`). */
interface TurnOwner {
  onTurn(turn: CapturedTurn): void;
}

/** A captured turn as its owner gets it: the turn's text as `transcript`, with where it came from. */
function capturedTurn(turn: UserTurn): CapturedTurn {
  return {
    transcript: turn.text,
    confidence: turn.confidence,
    durationMs: turn.durationMs,
    reason: turn.reason,
    source: turn.source,
    ...(turn.language ? { language: turn.language } : {}),
  };
}

/** The parts of a session without a call profile that its replies and their interruptions act on. */
interface ReplyParts {
  /** The session's transport. */
  transport: IStreamTransport;
  /** The agent whose reply an interruption cuts. */
  agent: IVoicePipelineAgentSession;
  /** The TTS session that speaks the reply. */
  tts: StreamingTTSSession;
  /** The session's endpoint detector. */
  endpoint: IEndpointDetector;
  /** The handler asked about each interruption. */
  bargein: IBargeinHandler;
}

/**
 * A user turn a session takes, in either runtime: what joins the conversation as the user's item, and what the agent
 * receives with its `VoiceTurnMetadata`.
 */
interface UserTurn {
  /** The turn's text, as the agent receives it. */
  text: string;
  /**
   * Where it came from: the session's STT (`'speech'`), a client's transcript messages (`'client'`), or the user's
   * typed text (`'text'`).
   */
  source: 'speech' | 'client' | 'text';
  /** Why the turn ended: the endpoint detector's reason, or `'manual'` for typed text. */
  reason: EndpointReason;
  /** The user's speech in the turn, in milliseconds; 0 for typed text. */
  durationMs: number;
  /** The confidence in its text, in [0, 1]; 1 for typed text. */
  confidence: number;
  /** The language of the turn's last final transcript, when its transcriber reported one. */
  language?: string;
}

/**
 * The user's speech over the agent's reply, in a session without a call profile: from a speech start while the
 * pipeline is `speaking` until the floor is decided (`_interrupt`). The barge-in handler's `cancel` cuts the reply
 * (`_cutReply`); otherwise the speech's end decides (`_settleInterruption`): speech that never paused the reply ends
 * with the reply going on (`_endInterruption`), and a paused reply is cut by a final with words or resumes
 * (`_resumeReply`). A reply that resumed when no final came within `falseInterruptionMs` keeps the interruption
 * listening for that final until the reply ends (`lingering`): a final with words then cuts the reply.
 */
interface Interruption {
  /** Speech of the segments that have ended, in milliseconds. */
  spokenMs: number;
  /** When the segment being spoken started, on `Date.now()`'s clock, or `null` between segments. */
  segmentAt: number | null;
  /** When the last segment ended, on `Date.now()`'s clock: the wait for a final counts from it. */
  endedAt: number;
  /** How many segments of speech started: a start after an end, before the decision, adds one. */
  segments: number;
  /** How many finals arrived, empty ones included: an ended speech with fewer finals than segments waits for one. */
  finals: number;
  /** Whether a final had words other than a backchannel the endpoint detector recognizes. */
  words: boolean;
  /** Whether the handler answered `pause` during the interruption: a final with words then cuts the reply. */
  paused: boolean;
  /** Whether the reply's audio is held: from a `pause`, which the transport is sent, until the reply resumes. */
  holding: boolean;
  /**
   * Whether the reply resumed when `falseInterruptionMs` passed with a segment's final still to come. The interruption
   * then listens for finals until the reply ends: a final with words cuts the reply. The finals it waited for count as
   * come, so speech that follows is decided on its own finals, and a `pause` holds the reply again only while the user
   * speaks.
   */
  lingering: boolean;
  /** The reply's audio that arrived during the pause, in order. */
  audio: EncodedAudioChunk[];
  /**
   * Whether the reply ended during the pause: its synthesis completed, or, on a transport that reports its playout, the
   * audio it was sent stopped playing. It then ends after the resume, once the audio the pause held has played.
   */
  synthesized: boolean;
  /**
   * What the endpoint detector would have been told of the speech since its first start, in order. It is told once
   * the floor is decided: as the agent holds the floor when the reply goes on, so a backchannel stays out of the
   * conversation, and as the user holds it when the reply is cut, so the speech is the user's turn.
   */
  told: Array<() => void>;
  /** The timer that asks the handler again while a segment lasts. */
  tick?: ReturnType<typeof setTimeout>;
  /** The timer that resumes a paused reply when no final comes within `falseInterruptionMs` of the speech's end. */
  wait?: ReturnType<typeof setTimeout>;
  /** Whether an ask is in flight. */
  asking: boolean;
  /** Whether something asked meanwhile: the handler is asked once more when the ask in flight returns. */
  again: boolean;
}

// ============================================================================
// Call profile and overrides
// ============================================================================

/** Call-specific bounds and owned detectors; credentials never travel in this object. */
export interface CallPipelineProfile {
  /** The scope, call, first recognition turn and fences the call starts with. */
  identity: AudioIdentity;
  /** The call's voice activity session; the call owns and disposes it. */
  vadSession: IVadSession;
  /** The call's audio endpoint detector; the call owns and disposes it. */
  audioEndpointDetector: IAudioEndpointDetector;
  /** Most input frames queued or in flight. */
  maxInputFrames: number;
  /** Most input samples queued or in flight. */
  maxInputSamples: number;
  /** The playback slot's byte and duration ceilings. */
  playback: PlaybackQueueLimits;
  /** Successive speech, in milliseconds of VAD-classified audio, that interrupts the agent while it thinks or speaks. */
  minSpeechMs: number;
  /** Most characters of one reply admitted to synthesis. */
  maxTextCharacters: number;
  /** Most synthesis requests of the call. */
  maxSynthesisRequests: number;
  /**
   * How long an interruption, a detach and a close wait for the agent's stream of a cut reply to end after `abort()`,
   * in milliseconds, before the call goes on without it with a warning: a finite number of zero or more.
   *
   * @defaultValue 2000
   */
  abortGraceMs?: number;
  /**
   * The durable manager invokes each cleanup operation in order. With it set, a failure or a transport close is
   * reported through `onFailure`, and the call, like a client stop, is left for the manager to close.
   */
  managerOwned?: boolean;
  /** Durably fences the new generation before any new inference is dispatched. */
  onGeneration(generation: VoiceGeneration): Promise<void>;
  /** Persists the interrupted recognition identity without resubmitting it. */
  onInterrupted(identity: AudioIdentity): void;
  /** Content-free supervisor notification. It requests manager cleanup rather than settling money. */
  onFailure(code: 'provider_failure' | 'transport_failure' | 'budget_exhausted' | 'cleanup_incomplete'): void;
  /** Resolves only on actual model/tool/synthesis abort acknowledgement or isolated process exit. */
  fenceInference(generation: VoiceGeneration): Promise<void>;
}

/**
 * The components the caller builds and injects; `callProfile` selects the stricter call runtime. In production, a host
 * builds the providers and passes them here; the orchestrator does not resolve them from ExtensionManager.
 *
 * See `VoicePipelineOrchestrator.startSession()` for the method that accepts these overrides.
 *
 * @example
 * ```typescript
 * const overrides: VoicePipelineOverrides = {
 *   streamingSTT: myDeepgramSTT,
 *   streamingTTS: myOpenAITTS,
 *   endpointDetector: new HeuristicEndpointDetector(),
 *   bargeinHandler: new HardCutBargeinHandler(),
 * };
 * ```
 */
export interface VoicePipelineOverrides {
  /** Host context for resolving provider IDs when no instance is injected. */
  providerContext?: ResolveStreamingProviderContext;
  /** Pre-built streaming STT provider (bypasses ExtensionManager resolution). */
  streamingSTT?: IStreamingSTT;
  /** Pre-built streaming TTS provider (bypasses ExtensionManager resolution). */
  streamingTTS?: IStreamingTTS;
  /** Pre-built endpoint detector instance; required without a call profile. */
  endpointDetector?: IEndpointDetector;
  /** Pre-built barge-in handler instance; required without a call profile. */
  bargeinHandler?: IBargeinHandler;
  /** Pre-built diarization engine (optional; only needed for multi-speaker). */
  diarizationEngine?: IDiarizationEngine;
  /** Runs the session as one scoped call; its STT and TTS sessions must take the scoped and pull contracts. */
  callProfile?: CallPipelineProfile;
}

// ============================================================================
// Orchestrator
// ============================================================================

/**
 * VoicePipelineOrchestrator is the central state machine for the AgentOS
 * streaming voice pipeline. It coordinates audio capture, speech recognition,
 * endpoint detection, agent inference, text-to-speech synthesis, and barge-in
 * handling into a seamless real-time conversation loop. It is the common owner
 * for sessions without a profile and for opt-in scoped call sessions.
 *
 * ## Events emitted
 *
 * | Event                  | Payload                                      |
 * |------------------------|----------------------------------------------|
 * | `'state_changed'`      | `{ from: PipelineState, to: PipelineState }`  |
 * | `'turn_complete'`      | {@link TurnCompleteEvent}; a {@link ScopedTurnCompleteEvent} under a call profile; none for a turn of typed text |
 * | `'close'`              | `{ reason, error?, createdAt }`: the session moved to `closed` |
 * | `'agent_state_changed'`, `'user_state_changed'`, `'user_input_transcribed'`, `'conversation_item_added'`, `'speech_created'`, `'barge_in'`, `'session_error'` | the session's events ({@link VoiceSessionEventMap}), emitted here as on the session, from the moment `startSession()` is called |
 * | `'error'`              | `Error`: a listener of the session's events threw or rejected; a transport send rejected (of a reply's audio, the first refused chunk only); speech came from a second source and was dropped (the session's first drop only); a TTS chunk came in another format than the transport's `playbackFormat` and was dropped (the session's first only, naming the provider); the TTS session of a session without a profile warned, with the warning's own `Error`; a `text_input` message was dropped, naming why and never the text (the check refused it, or under a call profile four texts already waited or the call was detached); under a call profile the agent's stream of a cut reply did not end within `abortGraceMs` of `abort()`; or, as the content-free `Error('voice pipeline failed')`, a part of a session without a profile failed and the session closes. With no `'error'` listener it is written as a console warning instead |
 * | `'cleanup_incomplete'` | *(none)*: the stop that followed such a failure could not close every part |
 * | `'transcript'`, `'gap'`, `'generation'`, `'interrupted'`, `'usage'`, `'failure'`, `'detached'`, `'reattached'` | re-emitted from a call profile's session |
 *
 * @see {@link VoicePipelineSession} for the public session interface returned by `startSession()`.
 */
export class VoicePipelineOrchestrator extends EventEmitter {
  private current: PipelineState = 'idle';
  private call?: CallPipelineRuntime;
  private transport?: IStreamTransport;
  /** The session's audio timeline, from its start to its close. */
  private timeline?: CallAudioTimeline;
  private agent?: IVoicePipelineAgentSession;
  private stt?: StreamingSTTSession;
  private tts?: StreamingTTSSession;
  private endpoint?: IEndpointDetector;
  private watchdog?: ReturnType<typeof setTimeout>;
  private stopping?: Promise<void>;
  /** Text of the reply being spoken, for barge-in context and `agent_done`. */
  private text = '';
  /** Duration of the reply's audio handed to the transport, for barge-in context and `agent_done`. */
  private playedMs = 0;
  /**
   * The reply being spoken: replaced as each reply starts to speak (PROCESSING -> SPEAKING). The send of each audio
   * chunk holds the reply it belongs to, so that each reply's first refused chunk is reported and the rest are not.
   */
  private _currentReply: ReplyRecord = { audioRefusalReported: false, playsUntil: 0, started: false, audioSent: false };
  /**
   * The agent's request for the latest reply: it settles once the reply's token loop has ended and the agent's stream
   * has unwound with it (`_takeTurn`). Typed text that cuts a reply asks the agent only then, or once
   * `TEXT_TURN_UNWIND_MS` have passed without it ending (`_onClientText`): an agent answers one request at a time, and
   * `AgentSessionVoiceAdapter` refuses a request while another is active.
   */
  private agentRequest: Promise<void> = Promise.resolve();
  private publicSession?: VoicePipelineSession;
  private opening = false;
  private audioEnabled = true;
  private discardRecognition = false;
  private waitForSpeechStart = false;
  private recognitionSpeaking = false;
  /** Whether the session's transcriber reports speech edges (`speech_start`), so new speech can be told from late finals. */
  private speechEdges = false;
  private readonly heardRecognitionItems = new Set<string>();
  private readonly clearedRecognitionItems = new Set<string>();
  private replyParts?: ReplyParts;
  private protectedPrompt?: ReplyRecord;
  /** The owner of the user turns while a gather captures them (`captureTurns()`); the agent takes them otherwise. */
  private turnOwner?: TurnOwner;
  private dropClientTurn?: () => void;
  /** The session events of a session without a call profile; a call profile's runtime has its own. */
  private readonly events: SessionEvents;
  /** Ends the wait of a reply whose synthesis completed for its audio to play out (`_finishReply`). */
  private playoutWait?: AbortController;
  /** The failure a session without a call profile ended on, for its `close` event. */
  private failure?: Error;
  /**
   * The input of the STT session has been ended on purpose: a `flush()` was called on the session (by the host that
   * holds it, through the method `_observeSttFlush` wraps) and no frame has gone to the session since. A `close` then is
   * the session's own end, not a failure, as it is whatever frames followed when the session reports `inputEnded`.
   */
  private sttEndRequested = false;
  /** The STT session ended after its input was ended on purpose: the transport's audio goes to it no more. */
  private sttEnded = false;
  /** Counts the STT session's `flush()` calls: only the newest one's rejection reads or changes the state above. */
  private sttFlushes = 0;
  /** Puts back the STT session's own `flush()` as the session stops (`_observeSttFlush`). */
  private restoreSttFlush?: () => void;
  /**
   * The failures whose `session_error` has yet to go out, each with the part it came from, in order
   * (`_sendFailureEvents`): a failure whose `'error'` listener stops the session has its `session_error` before `close`.
   */
  private readonly failureEvents: FailureEvent[] = [];
  /** The language of the current turn's last final transcript, for the user's conversation item. */
  private turnLanguage?: string;
  /**
   * Clears the client's open transcript lines, the lines typed text dropped and the timer of each
   * (`_wireClientTranscripts`), so that none fires after a stop; set when a session without a call profile starts.
   */
  private endClientLines?: () => void;
  /**
   * Where the session takes its speech from: the first source it received, its transport's audio or a client's
   * transcript messages (`_takesSpeechFrom`); unset until either arrives.
   */
  private speechSource?: 'audio' | 'client';
  /** Whether the session has reported dropping speech from its other source; it reports that once. */
  private speechSourceDropReported = false;
  /**
   * The listeners this session added to its endpoint detector, each with its event (`_onEndpoint`). The host owns the
   * detector and can hand it to one session after another, so the stop removes exactly these (`_releaseEndpoint`): a
   * closed session's handlers then neither stay reachable from the detector nor count toward its listener limit.
   */
  private readonly endpointListeners: Array<{ event: string; listener: VoiceEventListener }> = [];
  /** The user's speech over the reply being spoken, until the floor is decided (`_interrupt`). */
  private interruption?: Interruption;
  /**
   * How long a paused reply waits, after the speech that paused it ends, for that speech's final
   * (`VoicePipelineConfig.falseInterruptionMs`).
   */
  private readonly falseInterruptionMs: number;
  /**
   * The longest a reply stays `speaking` after its synthesis completes on a transport that cannot report its playout
   * (`VoicePipelineConfig.maxPlayoutWaitMs`).
   */
  private readonly maxPlayoutWaitMs: number;

  /**
   * Create a new orchestrator with the given pipeline configuration.
   *
   * The orchestrator starts in `'idle'` state. Call `startSession()`
   * to wire up components and transition to `'listening'`.
   *
   * @param config - Top-level pipeline configuration specifying providers and options.
   * @throws {RangeError} When `config.falseInterruptionMs` or `config.maxPlayoutWaitMs` is given and is not a finite
   *   number of zero or more, or `config.userAwayTimeoutMs` is given and is not a finite number greater than zero.
   */
  constructor(private readonly config: VoicePipelineConfig, private readonly logger?: ILogger) {
    super();
    const falseInterruptionMs = config.falseInterruptionMs ?? DEFAULT_FALSE_INTERRUPTION_MS;
    // NaN or Infinity is no time to wait, and a negative number is no duration; zero waits for no final.
    if (!Number.isFinite(falseInterruptionMs) || falseInterruptionMs < 0) {
      throw new RangeError(
        `VoicePipelineOrchestrator: falseInterruptionMs must be a finite number of zero or more, got ${String(falseInterruptionMs)}`
      );
    }
    this.falseInterruptionMs = falseInterruptionMs;
    const maxPlayoutWaitMs = config.maxPlayoutWaitMs ?? DEFAULT_MAX_PLAYOUT_WAIT_MS;
    // Zero ends a reply as its synthesis completes, as on a transport whose audio has already played.
    if (!Number.isFinite(maxPlayoutWaitMs) || maxPlayoutWaitMs < 0) {
      throw new RangeError(
        `VoicePipelineOrchestrator: maxPlayoutWaitMs must be a finite number of zero or more, got ${String(maxPlayoutWaitMs)}`
      );
    }
    this.maxPlayoutWaitMs = maxPlayoutWaitMs;
    const awayMs = config.userAwayTimeoutMs;
    if (awayMs !== undefined && (!Number.isFinite(awayMs) || awayMs <= 0)) {
      throw new RangeError(
        `VoicePipelineOrchestrator: userAwayTimeoutMs must be a finite number greater than zero, got ${String(awayMs)}`
      );
    }
    this.events = new SessionEvents(
      () => (this.publicSession ? [this, this.publicSession] : [this]),
      (err, what, event) => this._listenerFailed(err, what, event),
      awayMs
    );
  }

  /** Current pipeline state (read-only); a call profile moves through the same states. */
  get state(): PipelineState {
    return this.current;
  }

  /**
   * Listens for the caller's audio on the session's timeline, from the next frame on: each of the transport's `'audio'`
   * frames, as mono PCM16 at its own rate, placed by its capture time on a timeline that counts 48000 Hz samples from
   * the session's start, gaps kept. Every frame the transport delivers is reported, whether or not the pipeline listens
   * to it (`setAudioEnabled(false)`). A call's media path offers it to phone capabilities as `onInboundAudio`. The
   * listener stops when the session closes. The audio is content: never log it.
   *
   * @returns Stops the listener.
   * @throws {Error} Before `startSession()`, or once the session has closed.
   */
  onInboundAudio(listener: (frame: CallAudioFrame) => void): () => void {
    if (!this.timeline) throw new Error('The voice session has not started');
    return this.timeline.onInbound(listener);
  }

  /**
   * Whether {@link onOutboundAudio} reports the agent's audio: a session started with a call profile, whose transport
   * acknowledges the playback of each chunk. Without one, audio goes to the transport with no per-chunk
   * acknowledgement, so no chunk can be reported as heard.
   */
  get reportsOutboundAudio(): boolean {
    return this.call !== undefined && this.timeline !== undefined;
  }

  /**
   * Listens for the agent's audio on the session's timeline, under a call profile, from the next chunk on: `queued` as
   * a chunk is handed to the transport (its samples, at a provisional position), `played` once the transport
   * acknowledges it played (the interval that ends at the acknowledgement; played intervals never overlap), and
   * `cleared` for a queued chunk that will not be reported played, as a barge-in or a clear discards it or its playback
   * fails. Each event carries the chunk's generation and playback sequence. A call's media path offers it to phone
   * capabilities as `onOutboundAudio`. The listener stops when the session closes. The audio is content: never log it.
   *
   * @returns Stops the listener.
   * @throws {Error} Before `startSession()`, once the session has closed, or without a call profile
   *   ({@link reportsOutboundAudio}).
   */
  onOutboundAudio(listener: (event: CallOutputAudioEvent) => void): () => void {
    if (!this.timeline) throw new Error('The voice session has not started');
    if (!this.call) throw new Error("The agent's audio is reported under a call profile only");
    return this.timeline.onOutbound(listener);
  }

  /**
   * Moves the pipeline to `to`. Without a call profile the agent's state follows (`agent_state_changed`): listening
   * as the pipeline listens and thinking as it processes a turn; a reply speaks from its first word (the reply's token
   * loop), an interruption keeps the state it came from, and a close is reported as `close`. A listener that moves the
   * pipeline on, as a stop does, ends the change there: the session's `state_change` listeners after it, and the
   * agent's state, hear nothing of a state the pipeline has left.
   *
   * @param to - The new state.
   */
  private stateTo(to: PipelineState): void {
    const from = this.current;
    if (from === to) return;
    this.current = to;
    // The session's audio taps end with it.
    if (to === 'closed') this.timeline?.close();
    this.emit('state_changed', { from, to });
    if (this.current !== to) return;
    const session = this.publicSession;
    if (session) {
      emitEach(session, 'state_change', [to], (err, what) => this._listenerFailed(err, what, 'state_change'), () => this.events.isClosed || this.current !== to);
    }
    // A call profile's runtime reports its own agent states, which the orchestrator emits as they come.
    if (this.call || this.current !== to) return;
    if (to === 'listening') this.events.agentTo(this.audioEnabled ? 'listening' : 'idle');
    else if (to === 'processing') this.events.agentTo('thinking');
  }

  /**
   * Ends a session without a profile on a failure of one of its parts. The report is content-free: a provider's or
   * an agent's error can carry what was said, so its text reaches neither a listener nor the console. The session's
   * `errorMonitor` listeners get the `Error` first, whether or not the session has an `'error'` listener, then its
   * `'error'` listeners, then the orchestrator's (`_reportError`); `session_error` carries the same `Error` with the
   * part it came from, before `close`, though one of those listeners stops the session (`_sendFailureEvents`).
   *
   * @param source - The part that failed.
   */
  private reportFailure(source: VoiceSessionErrorSource = 'session'): void {
    if (this.current === 'closed') return;
    const error = new Error('voice pipeline failed');
    this.failure ??= error;
    this.failureEvents.push({ error, source });
    // The session's listeners get it before the orchestrator's, so a host on the session hears it before any stop an
    // orchestrator listener makes. The orchestrator's report writes the console warning when nothing listens there for
    // 'error', so the session's writes none.
    if (this.publicSession) this._reportError(error, 'the session ended on a failure', this.publicSession, false);
    this._reportError(error, 'the session ended on a failure');
    this._sendFailureEvents();
    void this.stopSession('provider_failure').catch(() => {
      this.emit('cleanup_incomplete');
    });
  }

  /**
   * Emits the `session_error` of each failure the session ends on that has not had one yet, in order: as the failure is
   * reported (`reportFailure`), or as a stop closes the session before that, when one of the failure's `'error'`
   * listeners stops it.
   */
  private _sendFailureEvents(): void {
    for (const { error, source } of this.failureEvents.splice(0)) this._sessionError(error, false, source);
  }

  /**
   * Runs one step of the session; a throw or a rejection ends the session through `reportFailure()`.
   *
   * @param work - The step.
   * @param source - The part the step runs, for a failure that does not name its own ({@link PartFailure}).
   */
  private supervise(work: () => unknown, source: VoiceSessionErrorSource = 'session'): void {
    const failed = (err: unknown): void => this.reportFailure(err instanceof PartFailure ? err.source : source);
    try {
      void Promise.resolve(work()).catch(failed);
    } catch (err) {
      failed(err);
    }
  }

  /**
   * An unlistened `'error'` would throw into the emitter: each part's error ends this session instead.
   *
   * @param emitter - The part.
   * @param source - Which part it is.
   */
  private watch(emitter: EventEmitter, source: VoiceSessionErrorSource): void {
    emitter.on('error', () => this.reportFailure(source));
  }

  /**
   * Notes each `flush()` of the STT session, so that the `close` a provider may end its stream with after one is taken
   * as the end of input the caller asked for and not as a failure. The orchestrator calls no `flush()` itself: a host
   * that ends input on purpose, as a push-to-talk stop does, calls it on the session it holds (the object its
   * `IStreamingSTT.startSession()` resolved with), whatever the provider or the chain behind it. The session's own
   * `flush()` is wrapped on that object and put back as the session stops. A flush counts until the next frame the
   * orchestrator pushes, unless the session reports through `inputEnded` that the flush ended its stream: that report
   * is read at the close, so a frame the client had in flight is no new input, in whichever order it and the flush came.
   * A flush that rejects or throws ended nothing, and a close that came while it was pending ends the session as the STT
   * part's failure once it rejects (a close before it began, after an earlier flush, stays the end). Only the newest
   * flush's rejection counts: an older flush that rejects after a newer one was called changes nothing. A session whose
   * `flush` cannot be replaced (a frozen object) and that gives no such report keeps every close a failure.
   *
   * @param stt - The STT session this orchestrator's session owns.
   */
  private _observeSttFlush(stt: StreamingSTTSession): void {
    const target = stt as unknown as Record<string, unknown>;
    const own = Object.prototype.hasOwnProperty.call(target, 'flush');
    const original = stt.flush;
    if (typeof original !== 'function') return;
    const requested = (): Promise<void> => {
      if (this.current !== 'closed') this.sttEndRequested = true;
      const flush = ++this.sttFlushes;
      // A close before this flush began answered an earlier one: this flush's outcome does not change it.
      const endedBefore = this.sttEnded;
      const failed = (err: unknown): never => {
        // A newer flush owns the end of input: an older one that rejects later changes nothing.
        if (flush !== this.sttFlushes) throw err;
        this.sttEndRequested = false;
        // A close that came while this flush was pending was taken as the end it asked for; the flush failed, so the
        // input did not end as asked, and that close is the session's failure.
        if (!endedBefore && this.sttEnded) this.reportFailure('stt');
        throw err;
      };
      try {
        return Promise.resolve(original.call(stt)).catch(failed);
      } catch (err) {
        return failed(err);
      }
    };
    try {
      target.flush = requested;
    } catch {
      return;
    }
    if (target.flush !== requested) return;
    this.restoreSttFlush = () => {
      this.restoreSttFlush = undefined;
      if (target.flush !== requested) return;
      if (own) target.flush = original;
      else delete target.flush;
    };
  }

  /**
   * Emits `session_error`: on the session and the orchestrator, or, under a call profile, through the call's runtime.
   *
   * @param error - The failure, the same object `'error'` reports.
   * @param recoverable - `true` when the session goes on.
   * @param source - The part it came from.
   */
  private _sessionError(error: Error, recoverable: boolean, source: VoiceSessionErrorSource): void {
    if (this.call) this.call.sessionError(error, recoverable, source);
    else this.events.emit('session_error', { error, recoverable, source, createdAt: Date.now() });
  }

  /**
   * A listener of one of the session's events threw or rejected: it is reported as `'error'` (`_reportError`) and as a
   * recoverable `session_error`, except that a `session_error` listener's own failure raises no `session_error`. Its
   * console warning, written when nothing listens for `'error'`, names its type alone: a listener's own error can quote
   * the event it was handed, such as a transcript.
   *
   * @param err - What the listener threw or rejected with.
   * @param what - What failed, for the console warning.
   * @param event - The event the listener was handed.
   */
  private _listenerFailed(err: unknown, what: string, event: string): void {
    const error = this._reportError(err, what, this, true, false);
    if (event !== 'session_error') this._sessionError(error, true, 'session');
  }

  /**
   * Adds a listener to the session's endpoint detector and records it in `endpointListeners`, so the stop removes it,
   * and no listener the host or another session added.
   *
   * @param endpoint - The session's endpoint detector.
   * @param event - The detector's event.
   * @param listener - What the session runs on it.
   */
  private _onEndpoint(endpoint: IEndpointDetector, event: string, listener: VoiceEventListener): void {
    endpoint.on(event, listener);
    this.endpointListeners.push({ event, listener });
  }

  /**
   * Removes the listeners this session added to its endpoint detector (`_onEndpoint`), as the session stops. An emit
   * already under way, such as the `turn_complete` whose listener stopped the session, still calls them: an emitter
   * calls the listeners present when the emit began.
   */
  private _releaseEndpoint(): void {
    for (const { event, listener } of this.endpointListeners.splice(0)) this.endpoint?.off(event, listener);
  }

  /**
   * Tells the endpoint detector the agent no longer holds the floor, as its reply ends or a barge-in cuts it. The user
   * holds it then, so the detector takes a lone "okay" or "yeah" as the user's turn, whatever the reply said.
   *
   * @param endpoint - The session's endpoint detector; one without `setAgentContext()` is told nothing.
   */
  private _replyEnded(endpoint: IEndpointDetector): void {
    endpoint.setAgentContext?.({ speaking: false });
  }

  /**
   * Opens an interruption as the user starts to speak over the reply, and asks the barge-in handler with
   * `speechDurationMs: 0`; a timer asks again every `BARGEIN_ASK_INTERVAL_MS` while the speech lasts. Until the floor
   * is decided, what the endpoint detector is told of the speech waits in the interruption (`SpeechEdges.tell`).
   *
   * @param parts - The session's parts.
   * @returns Resolves once the handler's first answer is acted on; rejects when the handler throws or rejects.
   */
  private _interrupt(parts: ReplyParts): Promise<void> {
    const open: Interruption = {
      spokenMs: 0,
      segmentAt: Date.now(),
      endedAt: 0,
      segments: 1,
      finals: 0,
      words: false,
      paused: false,
      holding: false,
      lingering: false,
      audio: [],
      synthesized: false,
      told: [],
      asking: false,
      again: false,
    };
    this.interruption = open;
    this._tick(open, parts);
    return this._askBargein(open, parts);
  }

  /**
   * Asks the barge-in handler again `BARGEIN_ASK_INTERVAL_MS` from now, and so on while the segment being spoken lasts
   * and the interruption is the session's.
   *
   * @param open - The interruption.
   * @param parts - The session's parts.
   */
  private _tick(open: Interruption, parts: ReplyParts): void {
    clearTimeout(open.tick);
    open.tick = setTimeout(() => {
      open.tick = undefined;
      if (this.interruption !== open || open.segmentAt === null) return;
      this._tick(open, parts);
      this.supervise(() => this._askBargein(open, parts));
    }, BARGEIN_ASK_INTERVAL_MS);
  }

  /**
   * A segment of speech starts in an interruption after the last one ended: it is measured from now, the handler is
   * asked as it lasts, and a paused reply stops waiting for a final, since the speech goes on. A start while a segment
   * lasts changes nothing.
   *
   * @param open - The interruption.
   * @param parts - The session's parts.
   */
  private _segmentStarted(open: Interruption, parts: ReplyParts): void {
    if (open.segmentAt !== null) return;
    open.segments += 1;
    open.segmentAt = Date.now();
    clearTimeout(open.wait);
    open.wait = undefined;
    this._tick(open, parts);
  }

  /**
   * The segment being spoken ends: its speech is added to the interruption's, its timer stops, and the wait for its
   * final counts from now.
   *
   * @param open - The interruption.
   */
  private _segmentEnded(open: Interruption): void {
    if (open.segmentAt === null) return;
    open.endedAt = Date.now();
    open.spokenMs += Math.max(0, open.endedAt - open.segmentAt);
    open.segmentAt = null;
    clearTimeout(open.tick);
    open.tick = undefined;
  }

  /**
   * The interruption's speech so far, in milliseconds: its ended segments, and the one being spoken. A clock set back
   * counts as no speech.
   *
   * @param open - The interruption.
   * @returns The speech so far.
   */
  private _spokenMs(open: Interruption): number {
    return open.spokenMs + (open.segmentAt === null ? 0 : Math.max(0, Date.now() - open.segmentAt));
  }

  /**
   * Asks the barge-in handler about the interruption, with the speech measured now, the reply's text so far and the
   * duration of its audio sent, and acts on the answer: `cancel` cuts the reply (`_cutReply`), a `pause` while the
   * reply's audio flows is sent to the transport and holds that audio (in an interruption that listens on after a
   * resume, only while the user speaks), and any other answer changes nothing; a handler's `resume` leaves the decision
   * to the speech's end. One ask is in flight at a time: one asked for meanwhile follows it, with the speech measured
   * then. An answer that comes back after the floor was decided or the reply ended is not acted on. Once the answers
   * are in, an ended speech decides the floor (`_settleInterruption`).
   *
   * @param open - The interruption.
   * @param parts - The session's parts.
   * @returns Resolves once the answers are acted on; rejects when the handler throws or rejects.
   */
  private async _askBargein(open: Interruption, parts: ReplyParts): Promise<void> {
    if (open.asking) {
      open.again = true;
      return;
    }
    open.asking = true;
    try {
      do {
        open.again = false;
        const action = await parts.bargein.handleBargein({
          speechDurationMs: this._spokenMs(open),
          interruptedText: this.text,
          playedDurationMs: this.playedMs,
        });
        if (this.interruption !== open || this.current !== 'speaking') return;
        if (action.type === 'cancel') {
          this._cutReply(open, action, parts);
          return;
        }
        // After a resume, a final that comes late pauses nothing: only the user's speech holds the reply again.
        if (action.type === 'pause' && !open.holding && !(open.lingering && open.segmentAt === null)) {
          open.paused = true;
          open.holding = true;
          // A transport that plays the audio itself discards what its track held at the pause (a speaking
          // LiveKitStreamTransport's publisher does): which of the reply's words were heard is not known from here.
          if (!parts.transport.playbackUnavailableReason && typeof parts.transport.waitForPlayout === 'function' && this._currentReply.audioSent) this._currentReply.discarded = true;
          this._watchSend(() => parts.transport.sendControl({ type: 'barge_in', action }));
          this._bargedIn(open, action);
        }
      } while (open.again);
    } finally {
      open.asking = false;
    }
    this._settleInterruption(open, parts);
  }

  /**
   * Decides the floor once the interruption's speech has ended and the handler's answers are in. Speech that never
   * paused the reply ends with the reply going on (`_endInterruption`). A paused reply is cut when a final had words,
   * one that came while the handler was still answering included; it resumes (`_resumeReply`) when each segment's
   * final has come without words, as an empty final or a backchannel such as "uh huh", or when `falseInterruptionMs`
   * have passed since the speech ended with no final with words: a false interruption. A reply that resumed with a
   * final still to come (`lingering`) plays on until it ends, and a final with words that comes meanwhile cuts it.
   *
   * @param open - The interruption.
   * @param parts - The session's parts.
   * @param waited - Whether `falseInterruptionMs` have passed since the speech ended.
   */
  private _settleInterruption(open: Interruption, parts: ReplyParts, waited = false): void {
    if (this.interruption !== open || open.segmentAt !== null) return;
    if (!open.paused) this._endInterruption(open);
    else if (open.words) this._cutReply(open, { type: 'cancel' }, parts);
    else if (waited || open.finals >= open.segments) this._resumeReply(open, parts);
    else if (open.holding) {
      // The wait counts from the end of speech, however long the handler took to answer since; a clock set back
      // waits no longer than falseInterruptionMs.
      const leftMs = Math.min(this.falseInterruptionMs, Math.max(0, open.endedAt + this.falseInterruptionMs - Date.now()));
      open.wait ??= setTimeout(() => this.supervise(() => this._settleInterruption(open, parts, true)), leftMs);
    }
  }

  /**
   * Cuts the reply with the speech of an interruption (`_cancelReply`); the audio a pause held is never sent. Then the
   * endpoint detector, reset and told the user holds the floor, is told the speech that cut the reply, in the order it
   * came, as the user's turn.
   *
   * @param open - The interruption that cuts the reply.
   * @param action - The `cancel` the transport is sent: the handler's, or `{ type: 'cancel' }` when a final with words
   *   cuts a paused reply.
   * @param parts - The session's parts.
   */
  private _cutReply(open: Interruption, action: BargeinAction, parts: ReplyParts): void {
    this._cancelReply(parts, action, open);
    this._replay(open);
  }

  /**
   * Cancels the reply being spoken. The interruption whose speech cuts it, or one still open when typed text cuts it,
   * ends first: its timers stop and the audio a pause held is never sent, and what it holds for the endpoint detector
   * is the caller's to tell or drop. Then the reply's wait for its audio to play out ends, the pipeline goes
   * `interrupting`, the TTS session is cancelled, the agent's request aborted and the transport sent `barge_in` with
   * `action`, and `barge_in` is emitted with the speech of `open`, or none. The reply joins the conversation as
   * interrupted; then the endpoint detector is reset and told the user holds the floor, the pipeline returns to
   * `listening`, and the watchdog starts. A listener that stops the session ends the cut there.
   *
   * @param parts - The session's parts.
   * @param action - The `cancel` the transport is sent.
   * @param open - The interruption whose speech cuts the reply; none for typed text, which has no speech.
   * @param cause - What cut the reply when no speech did (`barge_in`'s `cause`): `'text'` for the user's typed text,
   *   `'other'` for a synthesis failure or `interrupt()`.
   */
  private _cancelReply(parts: ReplyParts, action: BargeinAction, open?: Interruption, cause: 'text' | 'other' = 'other'): Promise<void> {
    const ending = open ?? this.interruption;
    if (ending) this._closeInterruption(ending);
    // A reply waiting for its audio to play out waits no more: what is left of it is cut.
    this._stopPlayoutWait();
    this.stateTo('interrupting');
    parts.tts.cancel();
    parts.agent.abort?.();
    const sent = this._watchSend(() => parts.transport.sendControl({ type: 'barge_in', action }));
    // A listener of barge_in may have stopped the session.
    this._bargedIn(open, action, cause);
    if (this.current === 'closed') return sent;
    // The cut reply joins the conversation as interrupted; which of its words were heard is not known here.
    if (this.text) this.events.emit('conversation_item_added', { item: { role: 'assistant', text: this.text, playedText: '', interrupted: true }, createdAt: Date.now() });
    // Cast needed because TypeScript keeps `this.current` narrowed by the check above; a listener may have stopped it.
    if ((this.current as PipelineState) === 'closed') return sent;
    parts.endpoint.reset();
    this._replyEnded(parts.endpoint);
    this.stateTo('listening');
    this.resetWatchdog();
    return sent;
  }

  /**
   * Resumes a paused reply after a false interruption: the transport is sent `barge_in` with `resume`, then the audio
   * the pause held, in order, and a reply that ended during the pause ends once that audio has played
   * (`_finishReply`). When each segment's final has come, the interruption ends here, and the endpoint detector is
   * told the speech as the agent holds the floor, so a backchannel stays out of the conversation. When
   * `falseInterruptionMs` passed first, the interruption listens on for finals until the reply ends (`lingering`), and
   * what the detector is told of the speech waits with it: a final with words then cuts the reply
   * (`_settleInterruption`). The finals it waited for count as come, so speech that follows, which can pause the reply
   * again, resumes it here on its own finals.
   *
   * @param open - The interruption.
   * @param parts - The session's parts.
   */
  private _resumeReply(open: Interruption, parts: ReplyParts): void {
    if (this.interruption !== open) return;
    if (open.finals < open.segments && !open.synthesized) {
      // A final still to come can cut the reply until it ends; a reply that ended during the pause ends once the audio
      // the pause held has played, so nothing is left to cut.
      clearTimeout(open.wait);
      open.wait = undefined;
      open.finals = open.segments;
      open.lingering = true;
    }
    // The interruption ends here unless it listens on, and with a reply that ends here in any case.
    if (!open.lingering || open.synthesized) {
      this._closeInterruption(open);
      this._replay(open);
      if (this.current !== 'speaking') return;
    }
    // A lingering interruption holds nothing unless speech that started after the resume paused the reply again.
    if (!open.holding) return;
    open.holding = false;
    this._watchSend(() => parts.transport.sendControl({ type: 'barge_in', action: { type: 'resume' } }));
    this._bargedIn(open, { type: 'resume' });
    if (this.current !== 'speaking') return;
    for (const chunk of open.audio.splice(0)) this._sendReplyAudio(parts.transport, chunk);
    if (open.synthesized) this._finishReply(parts);
  }

  /**
   * Emits `barge_in`: the user's speech paused, resumed or cut the reply, or typed text cut it, as the transport was
   * just sent.
   *
   * @param open - The interruption whose speech it was; none for typed text, whose `speechDurationMs` is 0.
   * @param action - What the speech or the text did to the reply.
   * @param cause - What cut the reply when no speech did: the user's typed `'text'`, or `'other'`.
   */
  private _bargedIn(open: Interruption | undefined, action: BargeinAction, cause: 'text' | 'other' = 'other'): void {
    this.events.emit('barge_in', {
      speechDurationMs: open ? this._spokenMs(open) : 0,
      interruptedText: this.text,
      playedDurationMs: this.playedMs,
      action: action.type,
      cause: open ? 'speech' : cause,
      createdAt: Date.now(),
    });
  }

  /**
   * Ends an interruption whose speech never paused the reply, or, as the reply ends, one that listened on after a resume
   * (`lingering`): the reply goes on or has ended, and the endpoint detector is told the speech as the agent holds the
   * floor.
   *
   * @param open - The interruption.
   */
  private _endInterruption(open: Interruption): void {
    this._closeInterruption(open);
    this._replay(open);
  }

  /**
   * Ends an interruption as the session's: its timers stop. What it holds is the caller's to send, tell or drop.
   *
   * @param open - The interruption.
   */
  private _closeInterruption(open: Interruption): void {
    clearTimeout(open.tick);
    clearTimeout(open.wait);
    open.tick = undefined;
    open.wait = undefined;
    if (this.interruption === open) this.interruption = undefined;
  }

  /**
   * Tells the endpoint detector what an interruption held for it, in order, each through `supervise()`: a failure ends
   * the session, and the rest is dropped.
   *
   * @param open - The interruption.
   */
  private _replay(open: Interruption): void {
    for (const work of open.told.splice(0)) {
      if (this.current === 'closed') return;
      this.supervise(work, 'endpoint');
    }
  }

  /**
   * Sends a chunk of the reply's audio to the transport, counted in the reply's played duration.
   *
   * @param transport - The session's transport.
   * @param chunk - The chunk.
   */
  private _sendReplyAudio(transport: IStreamTransport, chunk: EncodedAudioChunk): void {
    this.playedMs += chunk.durationMs;
    const reply = this._currentReply;
    reply.audioSent = true;
    // A transport that cannot report its playout plays each chunk after the one before it, from when it was sent at the
    // earliest; a duration that is no number of milliseconds plays for none.
    const durationMs = Number.isFinite(chunk.durationMs) && chunk.durationMs > 0 ? chunk.durationMs : 0;
    reply.playsUntil = Math.max(reply.playsUntil, Date.now()) + durationMs;
    this._watchSend(() => transport.sendAudio(chunk), reply);
  }

  /**
   * Ends the reply once its audio has played: the pipeline stays `speaking` until then, so speech over the rest of the
   * reply interrupts it as over any part of it, and the agent holds the floor. A transport that reports its playout
   * (`waitForPlayout()`, as a speaking `LiveKitStreamTransport` does) says when the audio it was sent has played out; a
   * wait that rejects, as a stalled LiveKit track's does once it has discarded what it had not played, ends the reply
   * too, though what of it was heard is not known (`ReplyRecord.playoutFailed`). On any other transport the reply waits
   * for the audio's own duration (`ReplyRecord.playsUntil`), at most `maxPlayoutWaitMs`, and ends at once when that has
   * passed. A barge-in that cuts the reply, a stop and a later wait abort the wait (`_stopPlayoutWait`), and a wait that
   * settles after the reply was cut or replaced changes nothing. Then the reply ends (`_settleReply`).
   *
   * @param parts - The session's parts.
   */
  private _finishReply(parts: ReplyParts): void {
    const reply = this._currentReply;
    this._stopPlayoutWait();
    const wait = new AbortController();
    this.playoutWait = wait;
    const settle = (played: boolean): void => {
      if (wait.signal.aborted) return;
      this.playoutWait = undefined;
      if (!played) reply.playoutFailed = true;
      if (this._currentReply === reply && this.current === 'speaking') this.supervise(() => this._settleReply(parts));
    };
    let playout: Promise<void> | undefined;
    try {
      if (!parts.transport.playbackUnavailableReason) playout = parts.transport.waitForPlayout?.(wait.signal);
    } catch (err) {
      playout = Promise.reject(err);
    }
    if (playout) {
      // As in _watchSend(), Promise.resolve() also takes a promise of another realm or library.
      Promise.resolve(playout).then(
        () => settle(true),
        () => settle(false)
      );
      return;
    }
    // The transport cannot say when its audio has played: the audio it was sent plays for its own duration.
    const leftMs = Math.min(this.maxPlayoutWaitMs, reply.playsUntil - Date.now());
    if (!(leftMs > 0)) {
      this.playoutWait = undefined;
      this._settleReply(parts);
      return;
    }
    const timer = setTimeout(() => settle(true), Math.min(leftMs, MAX_TIMER_MS));
    wait.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  }

  /** Ends the wait of a reply for its audio to play out, if one is under way (`_finishReply`). */
  private _stopPlayoutWait(): void {
    const wait = this.playoutWait;
    this.playoutWait = undefined;
    wait?.abort();
  }

  /**
   * Ends a reply whose audio has played. One that a pause holds ends after the resume, once the audio the pause held has
   * played (`_resumeReply`), and not at all when it is cut; speech over it that never paused it, or whose final had not
   * come when the reply resumed (`lingering`), ends with it, told as said while the agent held the floor; then the reply
   * is done (`_replyDone`).
   *
   * @param parts - The session's parts.
   */
  private _settleReply(parts: ReplyParts): void {
    const open = this.interruption;
    if (open?.holding) {
      open.synthesized = true;
      return;
    }
    if (open) {
      this._endInterruption(open);
      // Telling the detector can fail and end the session.
      if (this.current !== 'speaking') return;
    }
    this._replyDone(parts);
  }

  /**
   * Ends the reply once its audio has played (`_finishReply`): the transport is sent `agent_done`, the reply joins the
   * conversation as played (`conversation_item_added`), or, when a wait for its playout failed or some of it may never
   * have been played (`ReplyRecord.discarded`: a pause discarded audio the transport held, or the TTS session warned),
   * as interrupted with no text known heard, the pipeline returns to `listening`, the endpoint detector is reset and
   * told the user holds the floor, and the watchdog starts. `agent_done` carries the reply's text, or none when some of
   * it may never have been played: the session can then vouch for no word of it, and a transport that writes the
   * reply's line, as `LiveKitStreamTransport` does, ends it with what it proved played itself, what its tracker holds,
   * never the whole reply.
   *
   * @param parts - The session's parts.
   */
  private _replyDone(parts: ReplyParts): void {
    const reply = this._currentReply;
    this._watchSend(() => parts.transport.sendControl({ type: 'agent_done', text: reply.discarded ? '' : this.text, durationMs: this.playedMs }));
    // A reply whose playout wait failed, or that a pause held on a transport that discards what its track held, joins as
    // a cut one does: which of its words were heard is not known.
    const heard = !reply.playoutFailed && !reply.discarded;
    if (this.text) this.events.emit('conversation_item_added', { item: { role: 'assistant', text: this.text, playedText: heard ? this.text : '', interrupted: !heard }, createdAt: Date.now() });
    // A listener may have stopped the session.
    if (this.current !== 'speaking') return;
    this.stateTo('listening');
    this.supervise(() => {
      parts.endpoint.reset();
      this._replyEnded(parts.endpoint);
    }, 'endpoint');
    this.resetWatchdog();
  }

  /**
   * Reset the watchdog timer for max turn duration. If the pipeline stays in
   * LISTENING for longer than {@link VoicePipelineConfig.maxTurnDurationMs}
   * (default 30 s) without a `turn_complete`, the watchdog gives the endpoint
   * detector a synthetic `speech_end`, so a user who walks away does not hold
   * the pipeline in LISTENING forever. A closed session gets no watchdog: a
   * listener that stopped it returns into the step that would reset it.
   */
  private resetWatchdog(): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    if (this.current === 'closed') return;
    this.watchdog = setTimeout(() => {
      if (this.current === 'listening') this.supervise(() => this.endpoint?.pushVadEvent({ type: 'speech_end', timestamp: Date.now(), source: 'vad' }), 'endpoint');
    }, this.config.maxTurnDurationMs ?? 30000);
  }

  /**
   * Starts one conversation. A call profile requires scoped adapters and an acknowledged playback transport.
   *
   * Without a call profile this method:
   * 1. Validates the orchestrator is in `'idle'` state and has its four components.
   * 2. Resets the endpoint detector with `'session'`, so a detector an earlier session used carries nothing of that
   *    session into this one, such as a wait for the late final of its last turn, then tells a detector that takes
   *    `setAgentContext()` that the agent does not hold the floor, so it reads backchannels by the agent's context
   *    from the session's first utterance.
   * 3. Asks a transport that has `readyForPlayback()` to get its playback ready, without waiting for it: a speaking
   *    `LiveKitStreamTransport` publishes its track, so the participant has subscribed before the first reply plays.
   *    A failure there fails the first reply's send, which reports it.
   * 4. Creates STT and TTS sub-sessions from the provided factories.
   * 5. Wires all event handlers (transport -> STT -> endpoint -> agent -> TTS -> transport, and a client's
   *    transcript messages -> endpoint).
   * 6. Transitions to `'listening'` and starts the watchdog timer.
   * 7. Returns a {@link VoicePipelineSession} handle.
   *
   * A sub-session that fails to start closes the session, its transport included, and rejects this call. The
   * orchestrator owns the transport's close on that path, so it tells the client first: a transport still open is
   * sent the protocol's `error` message, `{ type: 'error', code: 'provider_failure', message: 'voice pipeline failed' }`,
   * which carries none of the failure's own text, and is closed once that send has settled, or after half a second
   * when it hangs; then this call rejects with the failure. A transport that closed itself is sent nothing. A host
   * sends no reply of its own in its catch for such a failure: the transport is closing by then, and a WebSocket drops
   * what is sent to it. The throws listed below, and an endpoint detector whose reset throws, come before the session
   * takes the transport: they send nothing and close nothing, and the host answers its client itself.
   *
   * Once the session runs, an STT session that closes on its own, as one whose provider's socket drops does, ends the
   * session as the STT part's failure, as its `'error'` would: `session_error` with `source: 'stt'`, then
   * `session_ended` with `provider_failure`. A `StreamingSTTChain` with mid-utterance failover goes on through the next
   * provider in its order first, and only a close with no provider left reaches the session. The close a stop makes
   * is no failure, and neither is a close after the host ended the input on purpose: a host that calls `flush()` on
   * the STT session it holds (the object its `streamingSTT.startSession()` resolved with), as a push-to-talk stop
   * does, has asked for the provider's last final, and a provider may end its stream with `close` after it, as the
   * `StreamingSTTSession` contract has it. That close, with no frame pushed to the session since the flush, or with
   * the session reporting through `inputEnded` that the flush ended its stream, leaves the session running so the reply
   * to that final still plays; the transport's audio goes to the closed STT session no more, and the session ends when
   * the host closes it. An `'error'` after a flush is still a failure, and so is a close once a frame has gone after the
   * flush to a session that gives no such report. The orchestrator wraps the session's `flush()` on that object to see
   * the call, and puts it back as the session stops.
   *
   * @param transport - The bidirectional audio/text stream transport.
   * @param agent - The agent session adapter for turn-based conversation.
   * @param overrides - The components, and the call profile when the session is a scoped call.
   * @returns A live VoicePipelineSession object; under a call profile, the call's own session.
   *
   * @throws {Error} If the orchestrator is not in `'idle'` state.
   * @throws {Error} If a required component is missing, or a call profile's contracts are not met.
   */
  async startSession(transport: IStreamTransport, agent: IVoicePipelineAgentSession, overrides: VoicePipelineOverrides = {}): Promise<VoicePipelineSession> {
    if (this.current !== 'idle' || this.transport || this.opening) throw new Error('Cannot start session: expected idle');
    let { streamingSTT, streamingTTS } = overrides;
    const discoversProviders = !streamingSTT || !streamingTTS;
    if (discoversProviders) {
      this.opening = true;
      try {
        const { resolveStreamingProvider } = await import('./providerLoader.js');
        const context = { logger: this.logger, ...overrides.providerContext };
        const [recognition, synthesis] = await Promise.all([
          streamingSTT ? undefined : resolveStreamingProvider({ kind: 'stt', id: this.config.stt }, this.config.sttOptions, context),
          streamingTTS ? undefined : resolveStreamingProvider({ kind: 'tts', id: this.config.tts }, this.config.ttsOptions, context),
        ]);
        if (recognition?.kind === 'stt') streamingSTT = recognition.provider;
        if (synthesis?.kind === 'tts') streamingTTS = synthesis.provider;
      } finally {
        this.opening = false;
      }
    }
    if (!streamingSTT || !streamingTTS) throw new Error('Speech providers are required');
    if (this.state !== 'idle') throw new Error('Session closed during start');
    if (discoversProviders && (transport.state === 'closing' || transport.state === 'closed')) throw new Error('Transport closed during start');
    if (overrides.callProfile) {
      const call = new CallPipelineRuntime(this.config, transport, agent, streamingSTT, streamingTTS, overrides.callProfile, (err, what, target, warnUnheard, withText) => this._reportError(err, what, target, warnUnheard, withText));
      this.call = call;
      this.transport = transport;
      this.timeline = new CallAudioTimeline(transport);
      call.playbackObserver = this.timeline.playback;
      call.on('state_change', (state: PipelineState) => this.stateTo(state));
      // As without a profile, a listener that throws is reported and the listeners after it still run.
      call.on('turn_complete', (event: TurnCompleteEvent) => this._emitEach(this, 'turn_complete', event));
      // Set as the call's close goes out. The call's state reads 'closed' before that, while the session_error of a
      // failure whose 'error' listener closed the call is still to go out ahead of close.
      let ended = false;
      call.on('close', (closed: VoiceSessionEventMap['close']) => {
        ended = true;
        this.stateTo('closed');
        this._emitEach(this, 'close', closed);
      });
      // The call's session events, from its start: a host that listens here before startSession() hears it open. As
      // without a profile, a listener here that closes the call ends the event there: no listener after it gets it.
      for (const name of ['agent_state_changed', 'user_state_changed', 'user_input_transcribed', 'conversation_item_added', 'speech_created', 'barge_in', 'session_error'] as const) {
        call.on(name, (payload: unknown) => emitEach(this, name, [payload], (err, what) => this._listenerFailed(err, what, name), () => ended));
      }
      for (const name of ['gap', 'generation', 'interrupted', 'usage', 'failure', 'detached', 'reattached', 'transcript'] as const) call.on(name, (event: unknown) => this.emit(name, event));
      await call.start();
      return call;
    }
    if (!overrides.endpointDetector) throw new Error('endpointDetector is required');
    if (!overrides.bargeinHandler) throw new Error('bargeinHandler is required');
    // This session's STT session sends no final of an earlier session's turns, so a detector an earlier session used
    // waits for none.
    overrides.endpointDetector.reset('session');
    // The user holds the floor until a turn completes. Told so, a detector reads backchannels by the agent's context
    // from the session's first utterance; HeuristicEndpointDetector keeps its exact-phrase rule only for a caller that
    // reports none.
    overrides.endpointDetector.setAgentContext?.({ speaking: false });
    this.transport = transport;
    this.timeline = new CallAudioTimeline(transport);
    this.agent = agent;
    this.endpoint = overrides.endpointDetector;
    this.watch(transport, 'transport');
    transport.on('close', () => {
      this.supervise(() => this.stopSession('transport_closed'));
    });
    // As watch() does for the other parts, and recorded: the detector is the host's and outlives the session.
    this._onEndpoint(this.endpoint, 'error', () => this.reportFailure('endpoint'));
    // A track published as the session starts has its subscriber before the first reply plays. Not waited for: a
    // failure fails the first reply's send, which reports it.
    const playback = transport as Partial<IPlaybackTransport>;
    if (!transport.playbackUnavailableReason && typeof playback.readyForPlayback === 'function') {
      try {
        void Promise.resolve(playback.readyForPlayback()).catch(() => {});
      } catch {
        // As a rejection: the first reply's send reports it.
      }
    }
    try {
      this.stt = await streamingSTT.startSession({ language: this.config.language, providerOptions: this.config.sttOptions });
      if ((this.current as PipelineState) === 'closed') {
        this.stt.close();
        throw new Error('session closed during start');
      }
      this.watch(this.stt, 'stt');
      this._observeSttFlush(this.stt);
      // An STT session that closes on its own has failed as surely as one that reports 'error': a provider whose socket
      // drops can end its session with 'close' alone (a TCP reset reaches ws as close code 1006 with no 'error'), and
      // transcription would stop in silence. A StreamingSTTChain with mid-utterance failover takes the close of the
      // provider in use as that provider's failure and goes on through the next one in the user's order; only a close
      // with none left, or from a session handed over without failover, reaches here. The close a stop makes finds the
      // session closed. A close after a flush() that ended the input on purpose, with no frame pushed since, is the
      // session's own end, as the session contract has it (a final, then 'close'): the session goes on, so the reply to
      // that final still plays, and ends when the host closes it. So is a close of a session that reports its flush ended
      // the stream, whatever frames arrived since: a frame sent to a stream that has ended is no new input.
      this.stt.on('close', () => {
        if (this.current === 'closed') return;
        if (this.sttEndRequested || this.stt?.inputEnded === true) {
          this.sttEnded = true;
          return;
        }
        this.reportFailure('stt');
      });
      this.tts = await streamingTTS.startSession({ voice: this.config.voice, format: transport.playbackFormat ?? this.config.format, language: this.config.language, providerOptions: this.config.ttsOptions, expressiveness: this.config.ttsExpressiveness });
      this.watch(this.tts, 'tts');
      // A TTS session that closes on its own has failed: every later reply would go to a closed session and stay
      // speaking. The close a stop makes finds the session closed already, and so does the one after a failure.
      this.tts.on('close', () => this.reportFailure('tts'));
      if ((this.current as PipelineState) === 'closed') {
        this.stt.close();
        this.tts.close();
        throw new Error('session closed during start');
      }
    } catch (error) {
      await this.stopSession('provider_failure');
      throw error;
    }
    const stt = this.stt;
    const tts = this.tts;
    const endpoint = this.endpoint;
    const parts: ReplyParts = { transport, agent, tts, endpoint, bargein: overrides.bargeinHandler };
    this.replyParts = parts;
    // The user's speech: the STT session's speech_start, speech_end and transcripts, or a client's transcript lines
    // (_wireClientTranscripts). Each edge moves the user's state (`user_state_changed`) and goes to the endpoint
    // detector as a synthetic VAD event, and a start while the agent speaks interrupts the reply until the floor is
    // decided (`_interrupt`): the barge-in handler is asked as the speech grows, and what the detector is told of the
    // speech waits for the decision.
    const speech: SpeechEdges = {
      start: async (itemId) => {
        if (this.current === 'closed' || this.protectedPrompt === this._currentReply) return;
        this.events.userTo('speaking');
        if ((this.current as PipelineState) === 'closed') return;
        const event: VadEvent = sttSpeechEvent('speech_start', itemId);
        const open = this.interruption;
        if (open) {
          // The user speaks again before the floor is decided: the same interruption, measured across both.
          speech.tell(() => endpoint.pushVadEvent(event));
          this._segmentStarted(open, parts);
          await this._askBargein(open, parts);
        } else {
          endpoint.pushVadEvent(event);
          if (this.current === 'speaking' && this.config.bargeIn !== 'disabled') await this._interrupt(parts);
        }
      },
      end: (itemId) => {
        if (this.current === 'closed') return;
        if (this.events.user === 'speaking') this.events.userTo('listening');
        if ((this.current as PipelineState) === 'closed') return;
        const event: VadEvent = sttSpeechEvent('speech_end', itemId);
        speech.tell(() => endpoint.pushVadEvent(event));
        const open = this.interruption;
        if (!open) return;
        this._segmentEnded(open);
        this.supervise(() => this._askBargein(open, parts));
      },
      heard: (text, isFinal) => {
        const open = this.interruption;
        if (!open) return;
        if (isFinal) {
          open.finals += 1;
          // A backchannel such as "uh huh", said while the agent holds the floor, makes no claim to it.
          if (text.trim() && !endpoint.isBackchannel?.(text)) open.words = true;
        }
        this.supervise(() => this._askBargein(open, parts));
      },
      tell: (work) => {
        if (this.interruption) this.interruption.told.push(work);
        else work();
      },
    };
    transport.on('audio', (frame: AudioFrame) => {
      if (this.current === 'closed' || !this.audioEnabled || this.protectedPrompt === this._currentReply || this.sttEnded || !this._takesSpeechFrom('audio')) return;
      this.discardRecognition = false;
      // New input: a close from here on is the session's failure again, though a flush() came before, unless the session
      // reports that the flush ended its stream (read at the close). A session that does drops this frame.
      this.sttEndRequested = false;
      this.supervise(() => stt.pushAudio(frame), 'stt');
    });
    stt.on('transcript', (event: TranscriptEvent) => {
      if (this.current === 'closed' || this.protectedPrompt === this._currentReply || !this.acceptRecognition(event.itemId)) return;
      this._transcribed({ text: event.text, isFinal: event.isFinal, confidence: event.confidence, language: event.language, itemId: event.itemId, speakerId: speakerOf(event.words) });
      if ((this.current as PipelineState) === 'closed') return;
      this.supervise(() => speech.tell(() => endpoint.pushTranscript(event)), 'endpoint');
      this._watchSend(() => transport.sendControl({ type: 'transcript', text: event.text, isFinal: event.isFinal, confidence: event.confidence }));
      this.supervise(() => speech.heard(event.text, event.isFinal));
    });
    this._onEndpoint(endpoint, 'turn_complete', (event: TurnCompleteEvent) => {
      // The language of this turn's finals goes with this turn, taken or not.
      const language = this.turnLanguage;
      this.turnLanguage = undefined;
      if (this.current !== 'listening') return;
      // Who takes the turn is read before any listener runs: an owner that releases its capture in a listener cannot let
      // this turn reach the agent, and one that captures in a listener does not take it.
      const owner = this.turnOwner ?? null;
      // Re-emitted for waitForUserTurn() and for hosts that listen on the orchestrator or on the session.
      this._emitEach(this, 'turn_complete', event);
      if (this.publicSession) this._emitEach(this.publicSession, 'turn_complete', event);
      // A listener may have stopped the session: only a session still listening takes the turn.
      if ((this.current as PipelineState) !== 'listening') return;
      this._takeTurn(parts, {
        text: event.transcript,
        source: this.speechSource === 'client' ? 'client' : 'speech',
        reason: event.reason,
        durationMs: event.durationMs,
        confidence: event.confidence,
        ...(language ? { language } : {}),
      }, owner);
    });
    const playbackFormat = transport.playbackFormat;
    const ttsProvider = streamingTTS.providerId;
    let formatRefusalReported = false;
    tts.on('audio', (chunk: EncodedAudioChunk) => {
      if (this.current !== 'speaking') return;
      // A transport that plays one format alone would refuse the chunk; the session says once which provider sent what.
      if (playbackFormat && chunk.format !== playbackFormat) {
        if (!formatRefusalReported) {
          formatRefusalReported = true;
          const error = this._reportError(new Error(`the TTS provider '${ttsProvider}' sent ${chunk.format} audio, and the transport plays ${playbackFormat} only`), 'a TTS chunk the transport cannot play');
          this._sessionError(error, true, 'tts');
        }
        return;
      }
      // A pause holds the reply's audio until the reply resumes or is cut; a chunk the transport cannot play is never held.
      const open = this.interruption;
      if (open?.holding) open.audio.push(chunk);
      else this._sendReplyAudio(transport, chunk);
    });
    // A failure the TTS session goes on after, such as a socket that failed to open for a reply (Deepgram Aura) or a
    // segment that failed and was spoken again (ElevenLabs): it is reported as one the session goes on after, and the
    // reply it came in, some of whose text may never have been spoken, joins as one of which no word is known heard.
    tts.on('warning', (warning: unknown) => {
      if (this.current === 'closed') return;
      if (this.current === 'speaking') this._currentReply.discarded = true;
      const error = this._reportError(warning, 'a TTS warning');
      if (error.name === 'PartialSynthesisError') this._currentReply.failure = error;
      this._sessionError(error, true, 'tts');
      if (error.name === 'PartialSynthesisError' && this.current === 'speaking') {
        void this._cancelReply(parts, { type: 'cancel' });
      }
    });
    tts.on('flush_complete', () => {
      if (this.current !== 'speaking') return;
      const open = this.interruption;
      if (open?.holding) {
        // The reply ends once the audio the pause holds is sent and has played (`_resumeReply`), and not at all when
        // it is cut.
        open.synthesized = true;
        return;
      }
      // The reply ends once the transport has played its audio out; speech over the rest of it interrupts it.
      this._finishReply(parts);
    });
    // Each edge carries the item the transcriber named for it, so the detector pairs a speech end with that item's final.
    stt.on('speech_start', (edge?: unknown) => {
      const item = speechEdgeItem(edge);
      this.speechEdges = true;
      if (!this.acceptRecognition(item, true)) return;
      this.recognitionSpeaking = true;
      this.supervise(() => speech.start(item));
    });
    stt.on('speech_end', (edge?: unknown) => {
      const item = speechEdgeItem(edge);
      if (!this.acceptRecognition(item)) return;
      this.recognitionSpeaking = false;
      this.supervise(() => speech.end(item));
    });
    this._wireClientTranscripts(transport, endpoint, speech, parts);
    const publicSession = Object.assign(new EventEmitter(), {
      sessionId: randomUUID(),
      transport,
      close: (reason?: string) => this.stopSession(reason),
      captureTurns: (onTurn: (turn: CapturedTurn) => void) => this.captureTurns(onTurn),
    });
    // Getters, so the session reads the state of the moment rather than a copy taken here.
    Object.defineProperty(publicSession, 'state', { get: () => this.current });
    Object.defineProperty(publicSession, 'userState', { get: () => this.events.user });
    this.publicSession = publicSession as VoicePipelineSession;
    this.stateTo('listening');
    // A listener of the session's first state may have stopped it.
    if ((this.current as PipelineState) === 'closed') return this.publicSession;
    // The client hears that the session is open, under its id, with the configuration it runs.
    this._watchSend(() => transport.sendControl({ type: 'session_started', sessionId: publicSession.sessionId, config: clientConfig(this.config) }));
    this.resetWatchdog();
    return this.publicSession;
  }

  /**
   * Takes the user's turn while the session listens: a turn of speech the endpoint detector completed, or the user's
   * typed text (`_onClientText`). The turn joins the conversation as the user's item, the pipeline moves to
   * `processing` and the client is sent `agent_thinking`; then the endpoint detector hears that the agent holds the
   * floor, the agent is asked with the turn's `VoiceTurnMetadata`, and its reply speaks: each token goes to the TTS
   * session, which is flushed once the tokens end, while the reply is still the one speaking. A listener that stops the
   * session ends the turn there. `agentRequest` settles once the reply's token loop has ended.
   *
   * @param parts - The session's parts.
   * @param turn - The turn.
   * @param owner - Who takes the turn: the owner of a turn capture (`captureTurns()`), which gets it in place of the
   *   agent and the conversation, or `null` for the agent; the owner of the moment when not given.
   */
  private _takeTurn(parts: ReplyParts, turn: UserTurn, owner: TurnOwner | null = this.turnOwner ?? null): void {
    if (owner) {
      this._handTurn(owner, turn);
      return;
    }
    const { transport, agent, tts, endpoint } = parts;
    // The turn joins the conversation as the agent takes it.
    this.events.emit('conversation_item_added', {
      item: {
        role: 'user',
        text: turn.text,
        ...(turn.language ? { language: turn.language } : {}),
        source: turn.source,
        endpointReason: turn.reason,
      },
      createdAt: Date.now(),
    });
    if ((this.current as PipelineState) !== 'listening') return;
    this.stateTo('processing');
    // A listener of the change may have stopped the session: the client hears no thinking from a closed one.
    if ((this.current as PipelineState) !== 'processing') return;
    if (this.watchdog) clearTimeout(this.watchdog);
    // Sends are not waited for: a send that rejects is reported and ends neither the turn nor the session.
    this._watchSend(() => transport.sendControl({ type: 'agent_thinking' }));
    this.supervise(async () => {
      if (this.current === 'closed') return;
      // The agent holds the floor from the moment the user's turn completes, before its reply has a word: the
      // detector drops a backchannel such as "uh huh" until the reply ends or a barge-in cuts it.
      inPart('endpoint', () => endpoint.setAgentContext?.({ speaking: true }));
      const tokens = inPart('agent', () => agent.sendText(turn.text, { speakers: [], endpointReason: turn.reason, speechDurationMs: turn.durationMs, wasInterrupted: false, transcriptConfidence: turn.confidence }));
      // The reply gets its record before its audio is sent.
      this._stopPlayoutWait();
      const reply: ReplyRecord = { audioRefusalReported: false, playsUntil: 0, started: false, audioSent: false };
      this._currentReply = reply;
      this.stateTo('speaking');
      this.text = '';
      this.playedMs = 0;
      this._watchSend(() => transport.sendControl({ type: 'agent_speaking', text: '' }));
      // The agent's request is under way until the loop ends: leaving it, by its end, a break or a throw, unwinds the
      // agent's stream.
      let requestEnded!: () => void;
      this.agentRequest = new Promise<void>((resolve) => {
        requestEnded = resolve;
      });
      try {
        for await (const token of fromPart('agent', tokens)) {
          // A token of a reply that was cut, or that another reply replaced while its stream unwound, is nobody's.
          if (this.current !== 'speaking' || this._currentReply !== reply) break;
          if (!reply.started) {
            // The reply has its first word: the agent's speech is created, and the agent speaks.
            reply.started = true;
            this.events.emit('speech_created', { source: 'reply', userInitiated: false, createdAt: Date.now() });
            this.events.agentTo('speaking');
            if ((this.current as PipelineState) !== 'speaking' || this._currentReply !== reply) break;
          }
          this.text += token;
          inPart('tts', () => tts.pushTokens(token));
        }
      } finally {
        requestEnded();
      }
      // A reply that was cut, or that another reply replaced while its stream unwound, flushes nothing: the TTS session
      // it shares holds the reply speaking now, which a flush would end early.
      if (this.current === 'speaking' && this._currentReply === reply) await inPartAsync('tts', () => tts.flush());
    });
  }

  /**
   * Emits `user_input_transcribed` for a transcript with words, from the STT session or a client, and keeps the
   * language of a final for the turn it belongs to.
   *
   * @param heard - The transcript.
   */
  private _transcribed(heard: HeardTranscript): void {
    if (!heard.text.trim()) return;
    if (heard.isFinal && heard.language) this.turnLanguage = heard.language;
    this.events.emit('user_input_transcribed', transcribedEvent(heard));
  }

  /**
   * Client transcripts -> Endpoint Detector, and typed text -> a user turn, for a session without a call profile.
   *
   * A client that transcribes on its own device sends its transcripts as
   * `transcript` messages ({@link ClientTranscriptMessage}) in place of
   * audio. A session that received audio first drops them, and one that
   * received a transcript message first drops the transport's audio
   * (`_takesSpeechFrom`). Each one `isClientTranscriptMessage()` accepts
   * reaches the endpoint detector as a transcript from the STT session does,
   * and the client's lines stand in for the STT session's speech events: the
   * first line to open while none is open is a speech start (while the agent
   * speaks, an interruption of the reply, whose first answer from the
   * barge-in handler comes before the line's text; each message after it
   * asks the handler again, and the detector is told the lines' text once
   * the floor is decided, each final joined then), and the final that closes
   * the last open line is a speech end, after its text.
   *
   * The detector keeps one final without an `itemId` per turn, each replacing
   * the last, and a client makes one line per speech segment (Moonshine
   * completes a line at a pause inside a sentence), so each final reaches the
   * detector joined, in arrival order, after the finals of the turn so far,
   * and without the line's `itemId`, since its text is the turn's: a final
   * with one would be kept per item and joined again. An interim reaches it
   * as it is. The turn's finals start again when the detector completes a
   * turn and when the pipeline returns to listening, where the detector is
   * reset. A final the detector's `isBackchannel()` answers `true` for
   * reaches it on its own instead, also without the line's `itemId`, so the
   * detector drops it and reports it as `'backchannel_detected'` and the
   * turn's text stays as it was; a detector without `isBackchannel()` gets
   * every final joined.
   *
   * A line opens with its first message that has text, so an empty line that
   * never opened is nothing, and an empty final closes its line without its
   * text (an empty final would replace the detector's last final). A line
   * that gets no message for `CLIENT_LINE_TIMEOUT_MS` is closed as by an empty
   * final, so a line whose final never comes (a client session that failed, a
   * message lost in a reconnect) holds no speech open. A stop, by
   * `stopSession()` or a transport close, ends every open line and clears its
   * timer, so none fires after the session. Typed text that takes the turn
   * drops the lines open then (`_dropClientLines`): the user listens again,
   * the detector is told no end of their speech, which its reset drops, and
   * what the client still sends of them, their finals included, is dropped,
   * so the next line it opens is a speech start of its own. A
   * client's input is bounded: at most `CLIENT_MAX_OPEN_LINES` lines open, the
   * oldest giving way, as many dropped lines remembered, and a turn's joined
   * text at most `CLIENT_TURN_MAX_TEXT` characters.
   * Messages are handled one at a time, in the order they arrive, and one
   * that fails ends the session as a failure of the STT session's events
   * does. Nothing is relayed back, since the client shows its own text, and
   * once the session is closed a message is ignored. A `text_input` message
   * that `isClientTextInputMessage()` accepts, the user's typed text, is
   * handled in the same order (`_onClientText`), whatever the session takes
   * its speech from: typed text is no speech. Other client messages are not
   * this segment's.
   *
   * @param transport - The transport the client's messages arrive on.
   * @param endpoint - The detector whose turns the client's finals are joined within.
   * @param speech - What speech starting and ending does, as for the STT session's events.
   * @param parts - The session's parts, for a turn of typed text.
   */
  private _wireClientTranscripts(transport: IStreamTransport, endpoint: IEndpointDetector, speech: SpeechEdges, parts: ReplyParts): void {
    const lines: ClientLines = { open: new Map(), dropped: new Map(), finals: [], clears: 0, drops: 0 };
    this.dropClientTurn = () => { lines.drops++; this._dropClientLines(lines); lines.finals = []; };
    this.endClientLines = () => {
      for (const timer of lines.open.values()) clearTimeout(timer);
      lines.open.clear();
      for (const timer of lines.dropped.values()) clearTimeout(timer);
      lines.dropped.clear();
    };
    this._onEndpoint(endpoint, 'turn_complete', () => {
      lines.finals = [];
    });
    // `flush_complete` and a barge-in's cancel reset the detector as they return to listening.
    this.on('state_changed', (change: { to: PipelineState }) => {
      if (change.to === 'listening') lines.finals = [];
    });
    let handled: Promise<void> = Promise.resolve();
    const chain = (work: () => Promise<void>): void => {
      // As supervise() does for the STT session's events, a failure ends the session through reportFailure().
      handled = handled.then(work).catch((err: unknown) => this.reportFailure(err instanceof PartFailure ? err.source : 'session'));
    };
    const handle = (message: ClientTranscriptMessage): void => {
      // The drop count is read as the message is admitted, before it waits behind the messages ahead of it.
      const admitted = lines.drops;
      chain(() => this._onClientTranscript(message, lines, handle, endpoint, speech, admitted));
    };
    transport.on('message', (message: ClientTextMessage) => {
      if (this.current === 'closed' || this.protectedPrompt === this._currentReply) return;
      if (isClientTextInputMessage(message)) {
        // Who takes the text is read as it is admitted, before it waits behind the messages ahead of it.
        const owner = this.turnOwner ?? null;
        chain(() => this._onClientText(message.text, parts, lines, owner));
      }
      else if ((message as { type?: unknown } | null)?.type === 'text_input') this._textInputRefused(message as { text?: unknown });
      else if (isClientTranscriptMessage(message) && this._takesSpeechFrom('client')) handle(message);
    });
  }

  /**
   * Drops a `text_input` message the check refused, and says so: the drop is reported as `'error'` with the reason
   * (`textInputRefusal`) and never the text, or as one console warning when nothing listens for `'error'`, and as a
   * recoverable `session_error`; the session goes on. Silent, the user's typed message would vanish with nothing to
   * say why; the LiveKit transport reports a refused chat text itself before the session sees it, a WebSocket
   * transport does not.
   *
   * @param message - The refused message.
   */
  private _textInputRefused(message: { text?: unknown }): void {
    const error = this._reportError(new Error(`a text_input message was dropped: ${textInputRefusal(message)}`), 'a refused text_input');
    this._sessionError(error, true, 'session');
  }

  /**
   * Whether the session takes speech from `source`. A session takes its speech from one source, the first it
   * receives: its transport's audio, which the STT session transcribes, or a client's transcript messages
   * (`_wireClientTranscripts`). With both, the endpoint detector would get two sets of speech starts and ends and two
   * sets of finals, and a client's final would replace the finals the STT session's transcripts hold. What arrives from
   * the other source is dropped; the session's first drop is reported through `_reportError()`, and the rest are not.
   *
   * @param source - Where the speech arrived from: `'audio'` for a frame, `'client'` for a transcript message.
   * @returns `true` when the session takes its speech from `source`.
   */
  private _takesSpeechFrom(source: 'audio' | 'client'): boolean {
    this.speechSource ??= source;
    if (this.speechSource === source) return true;
    if (!this.speechSourceDropReported) {
      this.speechSourceDropReported = true;
      const error = this._reportError(
        new Error(
          source === 'audio'
            ? 'audio was dropped: this session takes its speech from client transcripts, which it received first'
            : 'a client transcript was dropped: this session takes its speech from audio, which it received first'
        ),
        'a second speech source'
      );
      this._sessionError(error, true, 'session');
    }
    return false;
  }

  /**
   * One checked client transcript (see `_wireClientTranscripts`).
   *
   * @param message - The client's message.
   * @param lines - The client's open lines, each with the timer that closes it,
   *   the lines typed text dropped, and the finals of the detector's current turn.
   * @param handle - Hands a message to the chain, as one from the transport.
   * @param endpoint - The session's endpoint detector.
   * @param speech - What speech starting and ending does.
   * @param admitted - The host's drop count as the message was admitted (`ClientLines.drops`).
   */
  private async _onClientTranscript(
    message: ClientTranscriptMessage,
    lines: ClientLines,
    handle: (message: ClientTranscriptMessage) => void,
    endpoint: IEndpointDetector,
    speech: SpeechEdges,
    admitted = lines.drops
  ): Promise<void> {
    if (this.current === 'closed') return;
    // Admitted before the host dropped the turn (a capture's release, `clearUserTurn()`) and taken after it: the
    // message is the dropped turn's speech, and so is what the client still sends of its line.
    if (admitted !== lines.drops) {
      if (!message.isFinal && !lines.open.has(message.itemId)) this._rememberDropped(lines, message.itemId);
      return;
    }
    const { itemId } = message;
    // A line typed text dropped: what the client still sends of it is the dropped speech's, and is dropped too, until
    // its final, or until it has had no message for CLIENT_LINE_TIMEOUT_MS.
    if (lines.dropped.has(itemId)) {
      clearTimeout(lines.dropped.get(itemId));
      lines.dropped.delete(itemId);
      if (!message.isFinal) this._rememberDropped(lines, itemId);
      return;
    }
    const text = message.text.trim();
    const opening = !lines.open.has(itemId);
    if (opening && !text) return;
    if (opening && lines.open.size >= CLIENT_MAX_OPEN_LINES) {
      // A client holds at most CLIENT_MAX_OPEN_LINES lines open: the oldest gives way.
      const oldest = lines.open.keys().next();
      if (!oldest.done) {
        clearTimeout(lines.open.get(oldest.value));
        lines.open.delete(oldest.value);
      }
    }
    // Each message gives its line CLIENT_LINE_TIMEOUT_MS more; a line that
    // gets no message in that time is closed as by an empty final.
    clearTimeout(lines.open.get(itemId));
    lines.open.set(
      itemId,
      setTimeout(() => handle({ type: 'transcript', text: '', itemId, isFinal: true }), CLIENT_LINE_TIMEOUT_MS)
    );
    if (opening && lines.open.size === 1) {
      const clears = lines.clears;
      await speech.start();
      // Cast needed because TypeScript keeps `this.current` narrowed by the
      // check above across the await; the session may have closed meanwhile.
      if ((this.current as PipelineState) === 'closed') return;
      // The line was dropped while its speech start waited (typed text, a capture's release, `clearUserTurn()`): its
      // words reach no detector, no transcript and no interruption.
      if (lines.clears !== clears) return;
    }
    if (text) {
      // The line's own text, as the client transcribed it; the detector below is told the turn's.
      this._transcribed({ text, isFinal: message.isFinal, confidence: message.confidence, language: message.language, itemId });
      if ((this.current as PipelineState) === 'closed') return;
      const event = transcriptEventFromClient(message);
      // Joined as the detector is told it: during an interruption, once the floor is decided, so a final that cut the
      // reply starts the user's turn.
      speech.tell(() => {
        let cumulative = false;
        if (message.isFinal) {
          // A backchannel the detector would drop reaches it on its own, so the detector drops and reports it; joined
          // with the turn's finals, it would be words of the turn.
          if (!endpoint.isBackchannel?.(text)) {
            // A turn's text stops growing at CLIENT_TURN_MAX_TEXT: later finals are left out.
            if (lines.finals.join(' ').length < CLIENT_TURN_MAX_TEXT) lines.finals.push(text);
            event.text = lines.finals.join(' ').slice(0, CLIENT_TURN_MAX_TEXT);
            cumulative = true;
          }
          // The text is the turn's, or a lone backchannel's, not the line's: with the line's itemId, a detector
          // that keeps finals per item would join the turn's lines a second time.
          delete event.itemId;
        }
        if (cumulative && endpoint.pushCumulativeTranscript) endpoint.pushCumulativeTranscript(event);
        else endpoint.pushTranscript(event);
      });
    }
    // An empty final closes its line with no words: an interruption counts it as a final.
    speech.heard(text, message.isFinal);
    if (message.isFinal) {
      clearTimeout(lines.open.get(itemId));
      lines.open.delete(itemId);
      if (lines.open.size === 0) speech.end();
    }
  }

  /**
   * One checked text the user typed (see `_wireClientTranscripts`): a user turn of its own, whatever the session takes
   * its speech from. A reply being spoken is cut as a `cancel` barge-in cuts it, with no speech (`_cancelReply`): an
   * interruption of it ends with it, and the audio a pause held and the speech the detector was still to hear are
   * dropped; a reply cut before its first word adds no assistant item, and `barge_in` carries an empty
   * `interruptedText`. `_takeTurn` leaves `processing` within the turn of the event loop that takes a turn, so no
   * message finds the session there; the `processing` branch is a guard, which aborts the agent's request with no
   * `barge_in`. Then, once the agent's request for the cut reply has ended (`agentRequest`), or `TEXT_TURN_UNWIND_MS`
   * after the cut when it has not (`_unwound`), the text is taken; a reply that took the floor meanwhile, from a turn
   * of the user's speech, is cut in its turn, since the text interrupts whatever the agent says, as LiveKit Agents'
   * text input does. The session, listening, drops the client's open transcript lines (`_dropClientLines`), so the
   * user listens again and what the client still sends of them is dropped, resets the endpoint detector, dropping
   * what it holds of the user's speech, with that speech's language and the client's finals joined for it, and takes
   * the text as the user's turn (`_takeTurn`): no `turn_complete` and no `user_input_transcribed`, `source: 'text'`,
   * `endpointReason: 'manual'`, no speech and full confidence. A text that finds the session closed, or in no state
   * that takes a turn, is dropped.
   *
   * @param text - The text, as `isClientTextInputMessage()` accepted it.
   * @param parts - The session's parts.
   * @param lines - The client's transcript lines, which go with the dropped speech, with the finals joined for it.
   * @param owner - The owner of a turn capture that held the turns as the text was admitted, or `null`.
   */
  private async _onClientText(text: string, parts: ReplyParts, lines: ClientLines, owner: TurnOwner | null): Promise<void> {
    // The owner that held the turns as the text was admitted takes it: one released while the text waits (behind other
    // messages, or for a cut reply to unwind) gets nothing (`_handTurn`), and the text does not fall back to the agent.
    // A capture begun during the wait takes a text no owner held.
    for (;;) {
      // A text whose capture has released, before it was taken or while it waited, cuts nothing and reaches no one: a
      // prompt or a reply that started meanwhile plays on.
      if (owner && this.turnOwner !== owner) return;
      if (this.protectedPrompt === this._currentReply) return;
      if (this.current === 'speaking') this._cancelReply(parts, { type: 'cancel' }, undefined, 'text');
      else if (this.current === 'processing') {
        parts.agent.abort?.();
        this._replyEnded(parts.endpoint);
        this.stateTo('listening');
        this.resetWatchdog();
      } else if (this.current !== 'listening') return;
      // An agent answers one request at a time: the text's starts once the cut reply's has ended, or once the bound has
      // passed, so a stream that does not end after abort() holds no later message of the client's.
      await this._unwound(this.agentRequest);
      // A reply that took the floor while the wait ran is cut in its turn, and the text waits for its request the same way.
      if (this.current === 'listening') break;
    }
    this._dropClientLines(lines);
    // A listener of the user's state may have stopped the session.
    if ((this.current as PipelineState) !== 'listening') return;
    inPart('endpoint', () => parts.endpoint.reset());
    this.turnLanguage = undefined;
    lines.finals = [];
    this._takeTurn(parts, { text, source: 'text', reason: 'manual', durationMs: 0, confidence: 1 }, owner ?? this.turnOwner ?? null);
  }

  /**
   * Drops the client's open transcript lines as typed text takes the turn (`_onClientText`), which drops the speech
   * they hold: their timers are cleared, so none closes a line with an empty final while the text's reply speaks, and
   * each is remembered as dropped (`_rememberDropped`), so what the client still sends of it, its final among them, is
   * dropped too and never reaches the endpoint detector or an interruption of the text's reply. With no line open, the
   * next line the client opens is a speech start of its own, which interrupts the text's reply as speech over a reply
   * does. The user, speaking while the lines were open, listens again (`user_state_changed`). The endpoint detector is
   * told no end of the speech: one that found a final ending a sentence held would complete the dropped speech as the
   * turn at once, and the text would be lost; the reset that follows drops what it holds instead.
   *
   * @param lines - The client's transcript lines.
   */
  private _dropClientLines(lines: ClientLines): void {
    if (lines.open.size === 0) return;
    lines.clears++;
    for (const [itemId, timer] of lines.open) {
      clearTimeout(timer);
      this._rememberDropped(lines, itemId);
    }
    lines.open.clear();
    if (this.events.user === 'speaking') this.events.userTo('listening');
  }

  /**
   * Remembers a line typed text dropped until it has had no message for `CLIENT_LINE_TIMEOUT_MS`; at most
   * `CLIENT_MAX_OPEN_LINES` are remembered, the oldest giving way.
   *
   * @param lines - The client's transcript lines.
   * @param itemId - The dropped line's `itemId`.
   */
  private _rememberDropped(lines: ClientLines, itemId: string): void {
    clearTimeout(lines.dropped.get(itemId));
    lines.dropped.delete(itemId);
    if (lines.dropped.size >= CLIENT_MAX_OPEN_LINES) {
      const oldest = lines.dropped.keys().next();
      if (!oldest.done) {
        clearTimeout(lines.dropped.get(oldest.value));
        lines.dropped.delete(oldest.value);
      }
    }
    lines.dropped.set(itemId, setTimeout(() => lines.dropped.delete(itemId), CLIENT_LINE_TIMEOUT_MS));
  }

  /**
   * Waits for the agent's request for a cut reply to end, at most `TEXT_TURN_UNWIND_MS`. An agent answers one request
   * at a time, and one whose stream does not end after `abort()` must not hold the client's later messages: once the
   * bound has passed the next request goes to the agent anyway. An agent that refuses it as one still active
   * (`AgentSessionVoiceAdapter` does) fails the session as the agent's failure, and a token the stale stream still
   * yields never reaches the next reply (`_takeTurn`).
   *
   * @param request - The request to wait for (`agentRequest`).
   */
  private _unwound(request: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, TEXT_TURN_UNWIND_MS);
    });
    return Promise.race([request, bound]).finally(() => clearTimeout(timer));
  }

  /**
   * Hands an event to each of `target`'s listeners for it, in order, through {@link emitEach}: a listener that throws
   * or rejects is reported (`_listenerFailed`) and the listeners after it still run. A listener that stops the session
   * ends any event but `close` there, as it ends a session event ({@link SessionEvents}): the listeners after it get
   * nothing, so no `turn_complete` follows `close`.
   *
   * @param target - The orchestrator or the session it returned.
   * @param event - The event to hand on.
   * @param args - What each listener is handed.
   */
  private _emitEach(target: EventEmitter, event: string, ...args: unknown[]): void {
    emitEach(target, event, args, (err, what) => this._listenerFailed(err, what, event), () => event !== 'close' && this.current === 'closed');
  }

  /**
   * Reports a failure as `'error'` when something listens for it, and otherwise as a console warning: an `'error'`
   * that nothing listens for would throw. As `emit('error')` hands a failure, it goes first to the `errorMonitor`
   * listeners, whether or not anything listens for `'error'`, and then to each `'error'` listener in order, except
   * that a listener that throws or rejects is written as a console warning, with the failure it was handed, and the
   * listeners after it still run: the failures are reported from an async event handler or a promise's rejection
   * handler, where a listener's throw or rejection would become an unhandled rejection, and `emit()` does not hand back
   * what a listener returns.
   *
   * @param err - The failure; anything other than an `Error` is wrapped in one. Its text, and that of what a listener
   *   throws, comes from `describeReason()`, which gives text for any value: a reason `String()` cannot print (an
   *   object without a prototype, a revoked proxy) is named by its type, where building the report would throw.
   * @param what - What failed, for the console warning.
   * @param target - Whose listeners get the failure: the orchestrator, or the session it returned.
   * @param warnUnheard - Whether a failure that nothing listens for as `'error'` is written as a console warning; a
   *   report that another report writes the warning for passes `false`, and its `errorMonitor` listeners still get it.
   * @param withText - Whether a console warning carries the failure's text, and that of what an `'error'` listener
   *   throws; `false` for a listener of a session event that failed, whose own error can quote the event it was handed,
   *   such as a transcript, and which a warning then names by its type alone (`kindOf()`). The listeners get the failure
   *   as it is either way.
   * @returns The `Error` the listeners were handed, for `session_error`.
   */
  private _reportError(err: unknown, what: string, target: EventEmitter = this, warnUnheard = true, withText = true): Error {
    const error = isError(err) ? err : new Error(describeReason(err));
    const told = (reason: unknown): string => (withText ? describeReason(reason) : kindOf(reason));
    const warnListenerFailed = (thrown: unknown): void => {
      if (this.logger) {
        try { this.logger.warn('A voice error listener failed'); } catch { /* Ignore logger failures. */ }
        return;
      }
      console.warn(`[voice-pipeline-orchestrator] ${what}:`, told(error), `(an 'error' listener failed: ${told(thrown)})`);
    };
    const handToListeners = (event: string | symbol): void => {
      for (const listener of target.rawListeners(event)) {
        try {
          const result: unknown = (listener as (error: Error) => unknown).call(target, error);
          // As in _emitEach(), Promise.resolve() also takes a promise of another realm or library.
          Promise.resolve(result).catch(warnListenerFailed);
        } catch (thrown) {
          warnListenerFailed(thrown);
        }
      }
    };
    handToListeners(EventEmitter.errorMonitor);
    if (target.listenerCount('error') === 0) {
      if (warnUnheard) {
        if (this.logger) {
          try { this.logger.warn(`Voice pipeline: ${what}`); } catch { /* Ignore logger failures. */ }
        } else console.warn(`[voice-pipeline-orchestrator] ${what}:`, told(error));
      }
      return error;
    }
    handToListeners('error');
    return error;
  }

  /**
   * Makes a transport send that the orchestrator does not wait for. A send that rejects, as one does on a WebSocket
   * that is closing or a LiveKit room that is disconnecting, or that throws, is reported once through `_reportError()`
   * and ends nothing; a send that resolves is left as it is. Unhandled, the rejection would end the process: Node
   * raises an unhandled rejection as an uncaught exception by default.
   *
   * A refused control message is reported each time. Of a reply's audio chunks only the first refused is reported: a
   * transport that does not publish audio, as `LiveKitStreamTransport` without a publisher does not, refuses every chunk
   * of every reply.
   *
   * A closed session sends nothing: `session_ended`, which the stop sends itself, is the last message its client gets,
   * though a listener that stopped the session returns into a step that would send more.
   *
   * @param send - Calls `sendControl()` or `sendAudio()`; it is called at once, unless the session has closed.
   * @param reply - For an audio chunk, the reply it belongs to (`_currentReply` when it was sent).
   */
  private _watchSend(send: () => Promise<void>, reply?: ReplyRecord): Promise<void> {
    if (this.current === 'closed') return Promise.resolve();
    let sent: Promise<void>;
    try {
      // Promise.resolve() also takes a transport whose send returns no promise, as a plain JavaScript one may.
      sent = Promise.resolve(send());
    } catch (err) {
      sent = Promise.reject(err);
    }
    return sent.catch((err: unknown) => {
      if (reply) {
        // The rest of a reply's refusals are not reported. Each reply keeps its own record, so the first refusal of
        // an earlier reply is reported even when it settles after a later reply's.
        if (reply.audioRefusalReported) return;
        reply.audioRefusalReported = true;
      }
      this._sessionError(this._reportError(err, 'a transport send failed'), true, 'transport');
    });
  }

  /** Cancels synthesis without closing recognition or the physical media path. */
  async cancelSynthesis(): Promise<void> {
    if (this.call) await this.call.cancelSynthesis();
    else this.tts?.cancel();
  }

  /**
   * Drains only the scoped closing generation; without a call profile it does nothing. Under a call profile it follows
   * `cancelSynthesis()` and accepts only final transcripts of the closing generation until it resolves. It flushes the
   * STT session; the close of one whose `inputEnded` reports that this flush ended its stream, during the drain or
   * after it, is that end and fails nothing.
   *
   * @param signal - Aborting it rejects the drain.
   */
  async drainRecognition(signal: AbortSignal): Promise<void> {
    if (this.call) await this.call.drainRecognition(signal);
  }

  /** Clears pending output independently from recognition. */
  async clearCallPlayback(): Promise<void> {
    await this.call?.clearPlayback();
  }

  /**
   * Terminal stop. Call-profile cleanup rejects if its native fence or disposal is incomplete.
   *
   * Without a call profile the session moves to `'closed'` and emits `'close'` at once, with the reason and, after a
   * failure, the failure's `Error`; then it aborts the agent's request, closes the STT and TTS sessions, resets the
   * endpoint detector and removes the listeners the session added to it, and closes the transport, unless the transport
   * has closed itself: a transport still open is sent `session_ended` first (the `error` message instead, on a
   * failure before the session opened; see `startSession()`) and closed once that send has settled, or
   * after half a second when it hangs, since a transport closed with a send in flight can drop it. The promise rejects when one of those
   * throws. An interruption of the reply under way ends with the session: its timers stop, and the audio and speech
   * it holds are neither sent nor told; so does a reply's wait for its audio to play out. No session event is emitted
   * after `'close'`. Safe to call more than once: a later call returns the first one's outcome.
   *
   * @param reason - Optional human-readable reason for diagnostics; `'closed'` in the `close` event when omitted.
   */
  stopSession(reason?: string): Promise<void> {
    if (this.call) return this.call.close(reason);
    if (this.current === 'closed') return this.stopping ?? Promise.resolve();
    if (this.stopping) return this.stopping;
    this.stateTo('closed');
    if (this.watchdog) clearTimeout(this.watchdog);
    this.endClientLines?.();
    // An interruption's timers go with the session, and nothing it holds is sent or told.
    if (this.interruption) this._closeInterruption(this.interruption);
    this._stopPlayoutWait();
    // A failure whose 'error' listener stopped the session has its session_error before close.
    this._sendFailureEvents();
    // The session's events end here: the away timer stops, and nothing is emitted after close.
    this.events.close();
    const closed: VoiceSessionEventMap['close'] = { reason: reason ?? 'closed', ...(this.failure ? { error: this.failure } : {}), createdAt: Date.now() };
    this._emitEach(this, 'close', closed);
    if (this.publicSession) this._emitEach(this.publicSession, 'close', closed);
    const failures: unknown[] = [];
    const transport = this.transport;
    let ended: Promise<void> | undefined;
    for (const close of [
      () => this.agent?.abort?.(),
      () => this.restoreSttFlush?.(),
      () => this.stt?.close(),
      () => this.tts?.close(),
      () => this.endpoint?.reset(),
      () => this._releaseEndpoint(),
      // A transport that closed itself is not closed again; the WebSocket transport would read 'closing' ever after.
      () => {
        if (!transport || transport.state === 'closed') return;
        // A session that opened tells its client why it ends, and one that failed before it opened sends the protocol's
        // error message, content-free as the session's 'error' is: the host's own reply in its catch of startSession()
        // would find the transport closing. The transport closes below, once that send has settled.
        const last: ServerTextMessage | undefined = this.publicSession
          ? reason === undefined
            ? { type: 'session_ended' }
            : { type: 'session_ended', reason }
          : reason === 'provider_failure'
            ? { type: 'error', code: 'provider_failure', message: 'voice pipeline failed' }
            : undefined;
        if (last && transport.state === 'open') {
          let sending: Promise<void>;
          try {
            sending = Promise.resolve(transport.sendControl(last));
          } catch (err) {
            // A send that throws has settled too: the transport closes at once.
            sending = Promise.reject(err);
          }
          ended = sending.then(
            () => undefined,
            () => undefined
          );
          // A failed send is reported as _watchSend() reports one; _watchSend() itself sends nothing once closed.
          sending.catch((err: unknown) => {
            this._reportError(err, 'a transport send failed');
          });
        }
      },
    ]) {
      try {
        close();
      } catch (error) {
        failures.push(error);
      }
    }
    // The transport closes once the client has its session_ended, or after SESSION_ENDED_SEND_MS when the send hangs: a
    // WebSocket's send resolves when its callback fires, and a transport closed before that can drop the message.
    const closeTransport = async (): Promise<void> => {
      // A transport that reported its own close has no client left to wait for: it is closed at once, as before.
      if (ended && reason !== 'transport_closed') {
        const sent = ended;
        // The bound's timer goes when the send settles, so a stopped session leaves no timer behind.
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, SESSION_ENDED_SEND_MS);
          (timer as { unref?: () => void }).unref?.();
          void sent.then(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      if (!transport || transport.state === 'closed') return;
      try {
        transport.close(1000, reason);
      } catch (error) {
        failures.push(error);
      }
    };
    this.stopping = closeTransport().then(() => {
      if (failures.length) throw new Error('cleanup incomplete');
    });
    return this.stopping;
  }

  /**
   * Wait for the next user turn to complete: the accepted endpoint event, or a rejection when shutdown wins.
   *
   * Resolves with the first {@link TurnCompleteEvent} the orchestrator re-emits after this call, so that graph
   * nodes (via VoiceTransportAdapter) can `await` user input without managing raw EventEmitter subscriptions.
   * Rejects with `Error('session closed')` when the session is already closed, or closes before a turn completes.
   *
   * @returns A Promise that resolves with the completed turn event.
   *
   * @example
   * ```typescript
   * const turn = await orchestrator.waitForUserTurn();
   * console.log('User said:', turn.transcript);
   * console.log('Reason:', turn.reason);
   * ```
   */
  waitForUserTurn(): Promise<TurnCompleteEvent> {
    if (this.current === 'closed') return Promise.reject(new Error('session closed'));
    return new Promise((resolve, reject) => {
      const clean = (): void => {
        this.off('turn_complete', turn);
        this.off('close', close);
      };
      const turn = (event: TurnCompleteEvent): void => {
        clean();
        resolve(event);
      };
      const close = (): void => {
        clean();
        reject(new Error('session closed'));
      };
      this.once('turn_complete', turn);
      this.once('close', close);
    });
  }

  /**
   * Sends graph output through the same profile-specific producer path.
   *
   * Without a call profile, a string or each token of an `AsyncIterable<string>` goes to the TTS session's
   * `pushTokens()`, then `flush()` signals the end of the utterance. The session sends its TTS session's audio only
   * while it is `speaking`: the prompt's first word pushed then is `speech_created` with `source: 'say'`, and a prompt
   * pushed at another time creates none. Under a call profile the text is a reply of its own: a new generation,
   * synthesized into acknowledged playback while the call is listening.
   *
   * @param text - A complete string, or an async iterable of string tokens.
   *
   * @throws {Error} If there is no active TTS session (i.e. session not started or already stopped), or, under a call
   *   profile, if the call is not listening.
   *
   * @example
   * ```typescript
   * // Plain string
   * await orchestrator.pushToTTS('Hello, how can I help?');
   *
   * // Streaming tokens from an LLM
   * await orchestrator.pushToTTS(llm.streamTokens(prompt));
   * ```
   */
  async pushToTTS(text: string | AsyncIterable<string>): Promise<void> {
    if (this.call) return this.call.speak(text);
    if (!this.tts || this.current === 'closed') throw new Error('No active TTS session');
    // The host's own speech is created at its first word, with source 'say', as the call runtime's speak() creates it.
    // The session sends its TTS session's audio only while it speaks: a word pushed then goes out with the reply's
    // audio, and a prompt pushed at another time creates no speech, since none of it reaches the transport.
    let created = false;
    const create = (): void => {
      if (created || this.current !== 'speaking') return;
      created = true;
      this.events.emit('speech_created', { source: 'say', userInitiated: true, createdAt: Date.now() });
    };
    if (typeof text === 'string') {
      create();
      this.tts.pushTokens(text);
    } else {
      for await (const token of text) {
        create();
        this.tts.pushTokens(token);
      }
    }
    await this.tts.flush();
  }

  /**
   * Speaks a standalone host prompt and waits for the pipeline to give up its floor. Under a call profile the call
   * speaks it as a prompt of its own generation, and `allowInterruptions: false` keeps the user's speech from cutting
   * it there too.
   */
  async say(text: string, options?: { allowInterruptions?: boolean }): Promise<void> {
    if (this.call) {
      if (text.trim()) await this.call.speak(text, options);
      return;
    }
    const parts = this.replyParts;
    if (this.current !== 'listening' || !parts) throw new Error('Voice session is not listening');
    if (!text.trim()) return;
    const reply: ReplyRecord = { audioRefusalReported: false, playsUntil: 0, started: true, audioSent: false, prompt: true };
    this._currentReply = reply;
    this.protectedPrompt = options?.allowInterruptions === false ? reply : undefined;
    this.text = text;
    this.playedMs = 0;
    let settle!: () => void;
    let fail!: (error: Error) => void;
    const finished = new Promise<void>((resolve, reject) => { settle = resolve; fail = reject; });
    const changed = ({ to }: { to: PipelineState }) => {
      if (to !== 'listening' && to !== 'closed') return;
      const failure = reply.failure ?? (to === 'closed' ? this.failure : undefined);
      if (failure) fail(failure);
      else settle();
    };
    this.on('state_changed', changed);
    try {
      parts.endpoint.setAgentContext?.({ speaking: true });
      this.stateTo('speaking');
      if (this.state !== 'speaking' || this._currentReply !== reply) return;
      this.events.agentTo('speaking');
      if (this.state !== 'speaking' || this._currentReply !== reply) return;
      this._watchSend(() => parts.transport.sendControl({ type: 'agent_speaking', text: '' }));
      const synthesis = this.pushToTTS(text).catch(() => {
        reply.failure ??= new Error('Voice prompt synthesis failed');
        if (this.state === 'speaking' && this._currentReply === reply) void this._cancelReply(parts, { type: 'cancel' });
        throw reply.failure;
      });
      await Promise.race([synthesis.then(() => finished), finished]);
    } finally {
      this.off('state_changed', changed);
      if (this.protectedPrompt === reply) this.protectedPrompt = undefined;
    }
  }

  /**
   * Cuts the active response: one that is speaking is cancelled and the cut control reaches the transport before this
   * resolves; one still being prepared (`processing`) is abandoned before it speaks, its agent request aborted, and the
   * session listens again. A prompt that holds the floor (`say(text, { allowInterruptions: false })`) is left as it is
   * while it is prepared.
   */
  async interrupt(): Promise<void> {
    if (this.call) return this.call.interruptOutput();
    const parts = this.replyParts;
    if (!parts) return;
    if (this.current === 'speaking') { await this._cancelReply(parts, { type: 'cancel' }); return; }
    if (this.current === 'processing' && this.protectedPrompt !== this._currentReply) {
      parts.agent.abort?.();
      this._replyEnded(parts.endpoint);
      this.stateTo('listening');
      this.resetWatchdog();
    }
  }

  /**
   * Takes the session's completed user turns for one owner, as an IVR gather does; under a call profile, the call's.
   * Until `release()`, each turn the endpoint detector completes and each typed text goes to `onTurn` and never to the
   * agent or the conversation; `turn_complete` and transcripts are still emitted. A response the agent is preparing or
   * speaking is cut as the capture begins; a host prompt (`say()`) is not. `release()` gives the turns back and drops
   * what was heard toward a turn not yet complete, so a final that comes late does not reach the agent. A final is told
   * from new speech by an item named for that speech while the capture held it, or by the speech start that new speech
   * brings: a transcriber that reports neither, or names an item first in the late final itself, gives no boundary, and
   * its final for speech said during the capture that comes after the next audio frame is taken as new speech.
   *
   * @param onTurn - Gets each captured turn. A throw is reported as a listener's is: the `'error'` listeners and
   *   `session_error` get the thrown value as it is, a console warning when nothing listens names its type alone, and
   *   the session goes on.
   * @returns The capture.
   * @throws {Error} When the session is not started or has closed, or while another owner holds the turns.
   */
  captureTurns(onTurn: (turn: CapturedTurn) => void): TurnCapture {
    if (this.call) return this.call.captureTurns(onTurn);
    if (this.current === 'closed' || !this.replyParts) throw new Error('Voice session is not started');
    if (this.turnOwner) throw new Error('The turns of this session are already captured');
    const owner: TurnOwner = { onTurn };
    this.turnOwner = owner;
    // A response to an earlier turn would speak over the owner's prompt.
    if (this.current === 'processing' || (this.current === 'speaking' && !this._currentReply.prompt)) void this.interrupt().catch(() => {});
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        if (this.turnOwner !== owner) return;
        this.turnOwner = undefined;
        if (this.current === 'closed') return;
        // What was heard toward a turn is dropped, as clearUserTurn() drops it: speech over a prompt, kept back while
        // its floor is decided, is never replayed to the detector, and a prompt that speech paused goes on, since the
        // end of that speech is no longer taken.
        this.clearUserTurn();
        // A final that comes late for speech heard during the capture carries no item to tell it from new speech: with
        // a transcriber that reports speech edges, recognition waits for the next speech start.
        if (this.speechEdges) this.waitForSpeechStart = true;
      },
    };
  }

  /**
   * Hands a captured turn to its owner while it still holds the turns: a turn of a capture released meanwhile goes to
   * no one.
   *
   * @param owner - The owner the turn was routed to.
   * @param turn - The turn.
   */
  private _handTurn(owner: TurnOwner, turn: UserTurn): void {
    if (this.turnOwner !== owner) return;
    try {
      const result: unknown = owner.onTurn(capturedTurn(turn));
      // An async owner's rejection is reported as its throw is; Promise.resolve() also takes a promise of another realm.
      Promise.resolve(result).catch((err: unknown) => this._listenerFailed(err, 'a turn capture', 'turn_capture'));
    } catch (err) {
      // Named by the error's type alone: it can quote the turn.
      this._listenerFailed(err, 'a turn capture', 'turn_capture');
    }
  }

  /** Drops the detector's pending turn and any pending client transcript lines. */
  clearUserTurn(): void {
    this._dropHeard();
    const open = this.interruption;
    if (open && this.replyParts) {
      open.told.length = 0;
      open.finals = open.segments;
      open.lingering = false;
      this._resumeReply(open, this.replyParts);
    }
  }

  /**
   * Drops what the recognizer and the endpoint detector hold toward the user's turn, and the client's open transcript
   * lines: a final that comes later for speech heard so far is dropped, and the next turn starts with new speech.
   */
  private _dropHeard(): void {
    this.discardRecognition = true;
    this.waitForSpeechStart ||= this.recognitionSpeaking;
    this.recognitionSpeaking = false;
    for (const item of this.heardRecognitionItems) {
      this.clearedRecognitionItems.add(item);
      if (this.clearedRecognitionItems.size > 256) this.clearedRecognitionItems.delete(this.clearedRecognitionItems.values().next().value!);
    }
    this.heardRecognitionItems.clear();
    // A backup the recognizer fails over to later replays none of the dropped speech, which it would report as new. A
    // recognizer that throws here keeps its replay; the drop goes on.
    try {
      this.stt?.dropReplay?.();
    } catch {
      // The failover's replay stays as it was.
    }
    this.dropClientTurn?.();
    this.turnLanguage = undefined;
    this.endpoint?.reset();
    if (this.events.user === 'speaking') this.events.userTo('listening');
  }

  private acceptRecognition(item?: string, starts = false): boolean {
    if (!this.audioEnabled || this.discardRecognition || (item !== undefined && this.clearedRecognitionItems.has(item))) return false;
    if (starts) this.waitForSpeechStart = false;
    if (this.waitForSpeechStart) return false;
    if (item !== undefined) {
      this.heardRecognitionItems.add(item);
      if (this.heardRecognitionItems.size > 256) this.heardRecognitionItems.delete(this.heardRecognitionItems.values().next().value!);
    }
    return true;
  }

  /** Announces a successful recognition failover without forwarding provider error text. */
  reportRecognitionFailover(): void {
    // Speech edges are the provider's: the backup reports its own, if any, and a wait for a start it may never send
    // would drop every final it gives.
    this.speechEdges = false;
    this.waitForSpeechStart = false;
    const speaking = this.recognitionSpeaking;
    this.recognitionSpeaking = false;
    // Speech the old provider started and never ended is over for the user's state, as its end would have made it
    // (a gather's first-input timer runs again); a backup that hears the speech reports its own start.
    if (speaking && this.current !== 'closed' && this.events.user === 'speaking') this.events.userTo('listening');
    if (this.current !== 'closed') this._sessionError(new Error('Streaming recognition changed provider'), true, 'stt');
  }

  /** Enables or disables recognition of incoming transport audio. */
  setAudioEnabled(enabled: boolean): void {
    if (this.current === 'closed' || this.audioEnabled === enabled) return;
    this.audioEnabled = enabled;
    if (!enabled) {
      this.discardRecognition = true;
      this.clearUserTurn();
      this.events.userTo('listening');
    }
    if (this.current === 'listening') this.events.agentTo(enabled ? 'listening' : 'idle');
  }

  /**
   * Transient loss on the stable logical transport. The authenticated binding calls this before replacement.
   *
   * @param reason - Why the physical transport was lost, for diagnostics.
   * @param transportEpoch - The epoch being detached; another epoch's detach is ignored.
   * @throws {Error} Without a call profile.
   */
  async detach(reason: string, transportEpoch: number): Promise<void> {
    if (!this.call) throw new Error('call profile required');
    await this.call.detach(reason, transportEpoch);
  }

  /**
   * The binding already checked scope/call/participant/grant; this method checks worker and epoch continuity.
   *
   * @param generation - The same worker and inference generations with a strictly newer transport epoch.
   * @throws {Error} Without a call profile, when the call is not detached, or when the generation does not continue it.
   */
  async reattach(generation: VoiceGeneration): Promise<void> {
    if (!this.call) throw new Error('call profile required');
    await this.call.reattach(generation);
  }
}

// ============================================================================
// Call runtime (the opt-in call profile)
// ============================================================================

/**
 * One scoped call: the private runtime behind `overrides.callProfile`, kept apart from the injected path. Every
 * result is checked against the call's scope, call, recognition turn and fences, so a stale or foreign one is dropped
 * or ends the call; a turn, an interruption, a detach and a reattach each advance a fence before new work starts.
 */
class CallPipelineRuntime extends EventEmitter implements VoicePipelineSession {
  readonly sessionId = randomUUID();
  private current: PipelineState = 'idle';
  private identity: AudioIdentity;
  private turnSequence = 0;
  private stt?: ScopedStreamingSTTSession;
  private tts?: StreamingTTSSession;
  private fan?: AudioFanout;
  private queue?: PlaybackQueue;
  /** Hears each reply's chunks as its playback queue queues, plays and clears them: the session's audio timeline. */
  playbackObserver?: PlaybackObserver;
  private meter: TtsUsageMeter;
  private detached = false;
  /** Set while a generation changes; input, turns, transcripts and synthesis arriving meanwhile are dropped or refused. */
  private changing = false;
  private closing?: Promise<void>;
  private transition: Promise<void> = Promise.resolve();
  private response?: Promise<void>;
  /** The responses of cut replies the call stopped waiting for at `abortGraceMs` (`unwound`): no later wait waits for them. */
  private readonly givenUp = new WeakSet<Promise<void>>();
  private vadWork: Promise<void> = Promise.resolve();
  private vadBusy = false;
  private transcriptWork: Promise<void> = Promise.resolve();
  private transcriptPending = 0;
  /** Successive speech, from the durations of VAD-classified frames; silence clears it. */
  private speechMs = 0;
  private vadSequence = 0;
  private inputSequence = 0;
  private inputDurationMs = 0;
  private inputDrain?: Promise<void>;
  private muted = false;
  private synthesisRequests = 0;
  private stopping = false;
  private draining = false;
  private recognitionDrained = false;
  /** The call's session events ({@link VoiceSessionEventMap}), which the orchestrator emits as well. */
  private readonly events: SessionEvents;
  /** The language of the current turn's last final transcript, for the user's conversation item. */
  private turnLanguage?: string;
  /**
   * The text of the reply or prompt being spoken, for `barge_in` and an interrupted conversation item; empty while
   * none is, as while the call processes a turn.
   */
  private replyText = '';
  /** Whether a reply or a prompt is being spoken: an interruption cuts it. */
  private replying = false;
  /** What the call is preparing or speaking: the agent's reply to a turn, or a host prompt (`speak()`). */
  private speaking?: 'reply' | 'say';
  /**
   * The hold of the prompt spoken with `allowInterruptions: false` that is prepared and spoken now: the user's speech
   * does not cut it. Each such prompt has a hold of its own, so a cut prompt that settles late clears no later one's,
   * and `interrupt()` drops the hold of the prompt it cuts.
   */
  private floorHold?: object;
  /** The owner of the user turns while a gather captures them (`captureTurns()`); the agent takes them otherwise. */
  private turnOwner?: TurnOwner;
  /**
   * Set by a capture released while the call prepared or spoke a reply or a prompt: the recognition of that turn holds
   * speech heard during the capture, and moves to a new turn once the call listens again (`stateTo`). A move to a new
   * turn (`advance`) clears it.
   */
  private fenceOwed = false;
  /**
   * Set while the call resets its input after a reply or a prompt has played, a change that keeps the generation and
   * the recognition turn: a capture released then still owes the move to a new turn (`fenceOwed`).
   */
  private keepsTurn = false;
  /** The first failure the call ended on, for its `close` event. */
  private failure?: Error;
  /**
   * The failures whose `session_error` has yet to go out, each with the part it came from, in order
   * (`sendFailureEvents`): a failure whose `'error'` listener closes the call has its `session_error` before `close`.
   */
  private readonly failureEvents: FailureEvent[] = [];
  /** How long an interruption, a detach and a close wait for a cut reply's agent response to end (`unwound`). */
  private readonly abortGraceMs: number;
  /** The typed texts being taken, one after another, each after the one before it (`queueText`). */
  private textWork: Promise<void> = Promise.resolve();
  /** How many typed texts are being taken or wait to be: at most one and `MAX_WAITING_TEXTS`. */
  private textsPending = 0;
  /** Wakes the typed texts waiting for the generation change under way to complete (`whenChanged`). */
  private readonly changeWaiters: Array<() => void> = [];

  /**
   * @param report - Reports a failure to the listeners of `target`, the orchestrator's by default, as the orchestrator
   *   reports its own (`'error'`, or a console warning with no listener), and gives the `Error` it handed them.
   */
  constructor(private readonly config: VoicePipelineConfig, readonly transport: IStreamTransport, private readonly agent: IVoicePipelineAgentSession, private readonly sttProvider: IStreamingSTT, private readonly ttsProvider: IStreamingTTS, private readonly profile: CallPipelineProfile, private readonly report: (err: unknown, what: string, target?: EventEmitter, warnUnheard?: boolean, withText?: boolean) => Error) {
    super();
    this.events = new SessionEvents(() => [this], (err, what, event) => this.listenerFailed(err, what, event), config.userAwayTimeoutMs);
    this.identity = copyAudioIdentity(profile.identity);
    this.meter = new TtsUsageMeter(this.identity.scopeId, this.identity.callId, profile.maxSynthesisRequests);
    if (config.diarization) throw new Error('call-profile diarization unavailable');
    if (!agent.abort || ![profile.minSpeechMs, profile.maxTextCharacters, profile.maxSynthesisRequests].every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error('invalid call profile');
    // NaN or Infinity is no time to wait, and a negative number is no duration; zero waits for no stream.
    const abortGraceMs = profile.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS;
    if (!Number.isFinite(abortGraceMs) || abortGraceMs < 0) throw new Error('invalid call profile');
    this.abortGraceMs = abortGraceMs;
    const playback = transport as Partial<IPlaybackTransport>;
    if (playback.playbackUnavailableReason) throw new Error(playback.playbackUnavailableReason);
    if (!playback.waitForPlayback || !playback.clearPlayback) throw new Error('acknowledged playback required');
  }

  get state(): PipelineState {
    return this.current;
  }

  /** What the user is doing now, as the call's last `user_state_changed` reported it. */
  get userState(): VoiceUserState {
    return this.events.user;
  }

  /**
   * Moves the call to `state`; the agent's state follows as without a call profile: listening as the call listens,
   * thinking as it processes a turn or readies a prompt (`speak`), speaking from the first word of a reply or a prompt
   * (`synthesize`), an interruption keeping the state it came from.
   *
   * @param state - The new state.
   */
  private stateTo(state: PipelineState): void {
    if (state === this.current) return;
    this.current = state;
    // A listener that moves the call on, as a close does, ends the change there, as in the orchestrator's stateTo().
    emitEach(this, 'state_change', [state], (err, what) => this.listenerFailed(err, what, 'state_change'), () => this.events.isClosed || this.current !== state);
    if (this.current !== state) return;
    if (state === 'listening') this.events.agentTo('listening');
    else if (state === 'processing') this.events.agentTo('thinking');
    // A capture released while the call spoke: what was heard during it goes with the turn the call leaves.
    if (this.current === 'listening' && this.fenceOwed) this.fenceTurn();
  }

  /**
   * Hands an event to this session's listeners through {@link emitEach}: a listener that throws or rejects is
   * reported, and the listeners after it still run. A listener that closes the call ends any event but `close` there,
   * as in the orchestrator's `_emitEach()`.
   *
   * @param event - The event.
   * @param args - What each listener is handed.
   */
  private emitEach(event: string, ...args: unknown[]): void {
    emitEach(this, event, args, (err, what) => this.listenerFailed(err, what, event), () => event !== 'close' && this.current === 'closed');
  }

  /**
   * A listener of one of the call's events threw or rejected: it is reported as the orchestrator's `'error'` and as a
   * recoverable `session_error`, except that a `session_error` listener's own failure raises no `session_error`.
   *
   * @param err - What the listener threw or rejected with.
   * @param what - What failed.
   * @param event - The event the listener was handed.
   */
  private listenerFailed(err: unknown, what: string, event: string): void {
    // As without a call profile, the console warning names the error's type alone: it can quote the event.
    const error = this.report(err, what, undefined, true, false);
    if (event !== 'session_error') this.sessionError(error, true, 'session');
  }

  /**
   * Emits `session_error` on this session, which the orchestrator emits as well.
   *
   * @param error - The failure.
   * @param recoverable - `true` when the call goes on.
   * @param source - The part it came from.
   */
  sessionError(error: Error, recoverable: boolean, source: VoiceSessionErrorSource): void {
    this.events.emit('session_error', { error, recoverable, source, createdAt: Date.now() });
  }

  /**
   * Emits the `session_error` of each failure the call ends on that has not had one yet, in order: as the failure is
   * reported (`fail`), or as a close that one of the failure's `'error'` listeners makes ends the call before that.
   */
  private sendFailureEvents(): void {
    for (const { error, source } of this.failureEvents.splice(0)) this.sessionError(error, false, source);
  }

  private matches(event: AudioIdentity): boolean {
    return event?.scopeId === this.identity.scopeId && event.callId === this.identity.callId && event.turnId === this.identity.turnId && !!event.generation && sameVoiceGeneration(event.generation, this.identity.generation);
  }

  private live(generation: Readonly<VoiceGeneration>): boolean {
    return !this.stopping && this.current !== 'closed' && !this.detached && sameVoiceGeneration(generation, this.identity.generation);
  }

  /**
   * The call fails: `onFailure` and `failure` with the content-free code, as before; the session's `errorMonitor`
   * listeners get the content-free `Error('voice call failed (<code>)')`, whether or not it has an `'error'` listener,
   * then its `'error'` listeners, when it has any, and nothing is written when it has none; `session_error` carries
   * the same object with the part it came from, before the call closes (unless `managerOwned`), though one of those
   * listeners closes the call (`sendFailureEvents`).
   *
   * @param code - The content-free failure code.
   * @param source - The part that failed.
   */
  private fail(code: 'provider_failure' | 'transport_failure' | 'budget_exhausted', source: VoiceSessionErrorSource = 'session'): void {
    if (this.current === 'closed') return;
    this.profile.onFailure(code);
    this.emit('failure', { scopeId: this.identity.scopeId, callId: this.identity.callId, code });
    const error = new Error(`voice call failed (${code})`);
    this.failure ??= error;
    this.failureEvents.push({ error, source });
    this.report(error, 'the call failed', this, false);
    this.sendFailureEvents();
    if (!this.profile.managerOwned) void this.close(code).catch(() => { this.profile.onFailure('cleanup_incomplete'); });
  }

  private watch(emitter: EventEmitter, source: VoiceSessionErrorSource): void {
    emitter.on('error', () => this.fail('provider_failure', source));
  }

  /**
   * Takes the call's completed user turns for one owner, as an IVR gather does: until `release()`, each turn the
   * endpoint detector completes and each typed text goes to `onTurn`, never to the agent or the conversation, and the
   * recognition then moves to a new turn; `turn_complete` and transcripts are still emitted. The agent's reply being
   * prepared or spoken is cut as the capture begins; a host prompt (`speak()`) is not. `release()` gives the turns back
   * and moves the recognition to a new turn, at once while the call listens and once it listens again while it prepares
   * or speaks a reply or a prompt, so a final that comes late for speech heard during the capture is dropped.
   *
   * @param onTurn - Gets each captured turn. A throw is reported as a listener's is: the `'error'` listeners and
   *   `session_error` get the thrown value as it is, a console warning when nothing listens names its type alone, and
   *   the call goes on.
   * @returns The capture.
   * @throws {Error} When the call is stopping or closed, or while another owner holds the turns.
   */
  captureTurns(onTurn: (turn: CapturedTurn) => void): TurnCapture {
    // A call still starting (`idle`) has no turns to capture yet.
    if (this.stopping || this.current === 'closed' || this.current === 'idle') throw new Error('Voice session is not started');
    if (this.turnOwner) throw new Error('The turns of this session are already captured');
    const owner: TurnOwner = { onTurn };
    this.turnOwner = owner;
    const cut = (): void => {
      if (this.turnOwner === owner && (this.current === 'processing' || this.current === 'speaking') && this.speaking === 'reply') {
        // A cut whose fence fails leaves the call unable to listen: it fails, as the other cuts' failures do.
        void this.interrupt('other').catch(() => this.fail('provider_failure'));
      }
    };
    // A turn the agent is taking may still be changing its generation, which interrupt() waits out: its reply is cut
    // as soon as the change completes, before the agent is asked.
    if (this.changing) void this.whenChanged().then(cut);
    else cut();
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        if (this.turnOwner !== owner) return;
        this.turnOwner = undefined;
        // While the call prepares or speaks, speech heard during the capture is in the turn of that reply or prompt,
        // whose generation must not change under it: the move waits for the call to listen. While a generation change
        // is under way, no input is taken, and the change has moved the recognition on already; the input reset after a
        // reply or prompt has played keeps the turn (`keepsTurn`), so the move is still owed.
        if (this.current === 'listening') this.fenceTurn();
        else if ((!this.changing || this.keepsTurn) && (this.current === 'processing' || this.current === 'speaking')) this.fenceOwed = true;
      },
    };
  }

  /**
   * Moves the recognition to a new turn while the call listens, as a turn the agent takes does, without asking the
   * agent: what the recognizer holds of the last turn is dropped, and its events no longer match the call.
   */
  private fenceTurn(): void {
    if (this.stopping || this.current !== 'listening' || this.detached || this.changing) return;
    this.changing = true;
    // The language a final of the turn it leaves gave goes with that turn.
    this.turnLanguage = undefined;
    const generation = this.advance();
    this.response = (async () => {
      await this.profile.onGeneration(generation);
      await this.resetInput();
      this.changed();
    })().catch((err: unknown) => {
      // The change ends with its failure, so nothing waits on it for a call the failure leaves open.
      if (this.changing) this.changed();
      if (this.live(generation)) this.fail('provider_failure', err instanceof PartFailure ? err.source : 'session');
    });
  }

  /** Advances the inference generation and the recognition turn; nothing of the previous generation can speak. */
  private advance(): VoiceGeneration {
    const generation = { ...this.identity.generation, inferenceGeneration: this.identity.generation.inferenceGeneration + 1 };
    this.identity = copyAudioIdentity({ ...this.identity, turnId: `turn-${++this.turnSequence}`, generation });
    this.fenceOwed = false;
    this.speechMs = 0;
    this.vadSequence = 0;
    this.emit('generation', generation);
    return generation;
  }

  private async resetInput(): Promise<void> {
    this.fan?.reset();
    await this.fan?.drain();
    await this.stt?.reset(this.identity);
  }

  /** Opens the scoped STT session, wires the call and fences its first generation; a failure closes the call. */
  async start(): Promise<void> {
    this.watch(this.profile.vadSession, 'vad');
    this.watch(this.profile.audioEndpointDetector, 'endpoint');
    const playback = this.transport as IPlaybackTransport;
    let ready = !playback.readyForPlayback;
    let failedDuringReadiness = false;
    this.transport.on('error', () => {
      if (!ready) failedDuringReadiness = true;
      else this.fail('transport_failure', 'transport');
    });
    this.transport.on('close', () => {
      // The readiness barrier reports startup failure before closing the call.
      if (!ready) { failedDuringReadiness = true; return; }
      if (this.current === 'closed') return;
      if (this.profile.managerOwned) this.fail('transport_failure', 'transport');
      else void this.close('transport_closed').catch(() => this.profile.onFailure('cleanup_incomplete'));
    });
    try {
      await playback.readyForPlayback?.();
      if (failedDuringReadiness) throw new Error('transport closed during playback setup');
      ready = true;
    } catch (error) {
      this.fail('transport_failure', 'transport');
      await this.close('transport_failure');
      throw error;
    }
    if (this.stopping) {
      await this.close();
      throw new Error('session closed during start');
    }
    try {
      const stt = await this.sttProvider.startSession({ language: this.config.language, providerOptions: this.config.sttOptions, call: this.identity });
      this.watch(stt, 'stt');
      const scoped = stt as Partial<ScopedStreamingSTTSession>;
      if (!scoped.pushAudioScoped || !scoped.reset) {
        stt.close();
        throw new Error('scoped STT required');
      }
      this.stt = stt as ScopedStreamingSTTSession;
      if (this.current === 'closed') {
        stt.close();
        throw new Error('session closed during start');
      }
      this.fan = new AudioFanout({
        identity: () => this.identity,
        stt: async (frame) => {
          this.inputSequence = frame.sequence;
          this.inputDurationMs = frame.samples.length / 16;
          await this.stt!.pushAudioScoped(frame);
        },
        vad: this.profile.vadSession,
        endpoint: this.profile.audioEndpointDetector,
        maxFrames: this.profile.maxInputFrames,
        maxSamples: this.profile.maxInputSamples,
        afterFrame: () => this.vadWork,
        onGap: (event) => {
          this.emit('gap', event);
          void this.interrupt().catch(() => this.fail('provider_failure'));
        },
      });
      stt.on('transcript', (event: ScopedTranscriptEvent) => {
        // While stopping, only a drain's finals of the closing generation are accepted.
        if (!this.matches(event) || this.current === 'closed' || (this.stopping ? !this.draining || !event.isFinal : this.detached || this.changing)) return;
        if (++this.transcriptPending > 32) {
          this.transcriptPending--;
          this.fail('provider_failure', 'stt');
          return;
        }
        this.transcriptWork = this.transcriptWork.then(async () => {
          if (!this.matches(event) || this.current === 'closed' || (this.stopping ? !this.draining || !event.isFinal : this.detached || this.changing)) return;
          this.emit('transcript', event);
          this.transcribed(event);
          if (!this.stopping) await this.profile.audioEndpointDetector.pushTranscript(event);
          if (this.matches(event) && (this.current as PipelineState) !== 'closed') await this.send({ type: 'transcript', text: event.text, isFinal: event.isFinal, confidence: event.confidence }, event.generation);
        }).catch(() => this.fail('provider_failure')).finally(() => { this.transcriptPending--; });
      });
      stt.on('stt:gap', (event: { lostMs: number }) => this.fan?.gap('provider', event.lostMs));
      stt.on('close', () => {
        // The recognition drain's flush asked the stream to end: the close of a session that reports so is that end.
        if (this.stopping && stt.inputEnded === true) return;
        if (!this.changing && this.current !== 'closed') this.fail('provider_failure', 'stt');
      });
      this.profile.vadSession.on('vad', (event: VadFrameEvent) => {
        if (!this.matches(event) || this.detached || this.changing || this.current === 'closed' || event.sequence <= this.vadSequence) return;
        // One VAD event per admitted frame, for that frame, with the frame's own duration.
        if (this.vadBusy || event.sequence !== this.inputSequence || event.durationMs !== this.inputDurationMs || event.source !== 'vad' || !Number.isFinite(event.durationMs) || event.durationMs <= 0 || event.durationMs > this.profile.maxInputSamples / 16) {
          this.fail('provider_failure', 'vad');
          return;
        }
        this.vadSequence = event.sequence;
        this.speechMs = event.speech ? this.speechMs + this.inputDurationMs : 0;
        // The user speaks from as much successive speech as interrupts the agent, until a frame of silence.
        if (event.speech ? this.speechMs >= this.profile.minSpeechMs : this.events.user === 'speaking') this.events.userTo(event.speech ? 'speaking' : 'listening');
        this.vadBusy = true;
        this.vadWork = this.profile.audioEndpointDetector.pushVadEvent(event).then(() => {
          if (this.matches(event) && this.speechMs >= this.profile.minSpeechMs && ['processing', 'speaking'].includes(this.current) && !this.floorHold) {
            void this.interrupt('speech').catch(() => this.fail('provider_failure'));
          }
        }).catch(() => this.fail('provider_failure', 'endpoint')).finally(() => { this.vadBusy = false; });
      });
      this.profile.audioEndpointDetector.on('turn_complete', (event: ScopedTurnCompleteEvent) => this.acceptTurn(event));
      this.transport.on('audio', (frame: AudioFrame) => {
        if (this.stopping || this.muted || this.detached || this.changing || this.current === 'closed') return;
        try {
          if (frame.generation && !sameVoiceGeneration(frame.generation, this.identity.generation)) return;
          this.fan!.offer(frame);
          if (!this.inputDrain) this.inputDrain = this.fan!.drain().catch(() => this.fail('provider_failure')).finally(() => { this.inputDrain = undefined; });
        } catch {
          this.fail('provider_failure');
        }
      });
      this.transport.on('gap', (event: { lostMs?: number; droppedMs?: number }) => {
        if (!this.detached && this.current !== 'closed') this.fan?.gap('transport', event.lostMs ?? event.droppedMs ?? 0);
      });
      // Client messages are an allowlist: typed text, and the controls mute, unmute and stop. Anything else ends the call.
      this.transport.on('message', (message: { type?: string; action?: { type?: string }; text?: unknown }) => {
        if (message?.type === 'text_input') {
          // Typed text is a user turn (`takeText`), taken in order; a text the check refuses is dropped with a warning,
          // and the call goes on.
          if (isClientTextInputMessage(message)) this.queueText(message.text);
          else this.textInputRefused(textInputRefusal(message));
          return;
        }
        if (message?.type !== 'control' || !['mute', 'unmute', 'stop'].includes(message.action?.type ?? '')) {
          this.fail('transport_failure', 'transport');
          return;
        }
        if (message.action!.type === 'stop') {
          if (!this.profile.managerOwned) void this.close('client_stop').catch(() => this.profile.onFailure('cleanup_incomplete'));
        } else {
          this.muted = message.action!.type === 'mute';
          if (this.muted) void this.interrupt().catch(() => this.fail('provider_failure'));
        }
      });
      await this.profile.onGeneration({ ...this.identity.generation });
      await this.resetInput();
      if ((this.current as PipelineState) === 'closed') throw new Error('session closed during start');
      this.stateTo('listening');
    } catch (error) {
      await this.close('provider_failure');
      throw error;
    }
  }

  private async send(message: ServerTextMessage, generation: Readonly<VoiceGeneration>): Promise<void> {
    if (!this.live(generation)) return;
    // The logical binding carries this fence on its wire envelope without widening ServerTextMessage.
    await this.transport.sendControl(Object.assign({}, message, { scopeId: this.identity.scopeId, callId: this.identity.callId, generation: { ...generation } }));
  }

  /**
   * Emits `user_input_transcribed` for a transcript with words, and keeps the language of a final for its turn.
   *
   * @param event - The scoped transcript.
   */
  private transcribed(event: ScopedTranscriptEvent): void {
    if (!event.text.trim()) return;
    if (event.isFinal && event.language) this.turnLanguage = event.language;
    this.events.emit(
      'user_input_transcribed',
      transcribedEvent({ text: event.text, isFinal: event.isFinal, confidence: event.confidence, language: event.language, itemId: event.itemId, speakerId: speakerOf(event.words) })
    );
  }

  private acceptTurn(event: ScopedTurnCompleteEvent): void {
    if (this.stopping || !this.matches(event) || this.detached || this.changing || this.current !== 'listening') return;
    const language = this.turnLanguage;
    this.turnLanguage = undefined;
    // Who takes the turn is read before any listener runs, as without a call profile.
    const owner = this.turnOwner ?? null;
    this.emitEach('turn_complete', event);
    if ((this.current as PipelineState) !== 'listening' || this.detached || this.changing) return;
    this.takeTurn(event, { text: event.transcript, source: 'speech', reason: event.reason, durationMs: event.durationMs, confidence: event.confidence, ...(language ? { language } : {}) }, owner);
  }

  /**
   * Queues a checked `text_input` behind the texts before it, to be taken in order (`takeText`): at most
   * `MAX_WAITING_TEXTS` wait behind the one being taken, and one more is dropped and reported (`textInputRefused`). A
   * text whose taking fails fails the call; the texts after it are still taken.
   *
   * @param text - The text, as `isClientTextInputMessage()` accepted it.
   */
  private queueText(text: string): void {
    if (this.textsPending > MAX_WAITING_TEXTS) {
      this.textInputRefused(`${MAX_WAITING_TEXTS} texts already wait for the generation to change`);
      return;
    }
    this.textsPending++;
    // Who takes the text is read as it is admitted, before it waits behind the texts ahead of it or a generation change.
    const owner = this.turnOwner ?? null;
    this.textWork = this.textWork
      .then(() => this.takeText(text, owner))
      .catch(() => this.fail('provider_failure'))
      .finally(() => {
        this.textsPending--;
      });
  }

  /**
   * Drops a `text_input` message, and says why: as the orchestrator's `'error'` with `reason` and never the text, which
   * can be anything the user typed, or as one console warning when nothing listens for `'error'`, and as a recoverable
   * `session_error`; the call goes on.
   *
   * @param reason - Why: the check's refusal (`textInputRefusal`), the texts already waiting, or the call's detach.
   */
  private textInputRefused(reason: string): void {
    const error = this.report(new Error(`a text_input message was dropped: ${reason}`), 'a refused text_input');
    this.sessionError(error, true, 'session');
  }

  /**
   * Takes the user's typed text, a `text_input` message, as a turn of its own: no `turn_complete`, a user item with
   * `source: 'text'` and `endpointReason: 'manual'`, and the agent asked with no speech and full confidence. Texts are
   * taken one after another, in the order they arrived (`queueText`). A text that comes while the call processes a
   * turn or speaks interrupts it first, through `interrupt()` and its generation fence: `barge_in` reports a reply or
   * a prompt being spoken, with `speechDurationMs: 0`, and a turn the agent has yet to answer is aborted with none. One
   * that finds the generation changing, as the text before it or the user's speech left it, waits for the change to
   * complete (`whenChanged`) and is then taken, so texts typed in quick succession each cut the turn before them and
   * the agent answers the last. A text that comes while the call stops, or once it has closed, is dropped, and so is
   * one whose interruption leaves the call other than listening. One that finds the call detached, as when the media
   * path is lost while the text interrupts the reply, is dropped and reported as a refused text is
   * (`textInputRefused`): the user typed it, and the call goes on once it is reattached. A muted call takes typed text.
   *
   * The owner of a turn capture that held the turns as the text was admitted takes it, or no one once it has released;
   * a capture begun while the text waited takes a text no owner held.
   *
   * @param text - The text, as `isClientTextInputMessage()` accepted it.
   * @param owner - The capture's owner as the text was admitted, or `null`.
   */
  private async takeText(text: string, owner: TurnOwner | null): Promise<void> {
    for (;;) {
      if (this.stopping || this.current === 'closed') return;
      // A text whose capture has released, before it was taken or while it waited, interrupts nothing: a prompt or a
      // reply that started meanwhile plays on.
      if (owner && this.turnOwner !== owner) return;
      if (this.detached) {
        this.textInputRefused('the call is detached');
        return;
      }
      if (this.changing) {
        await this.whenChanged();
        continue;
      }
      if (this.current === 'processing' || this.current === 'speaking') {
        await this.interrupt('text');
        continue;
      }
      if (this.current !== 'listening') return;
      const taker = owner ?? this.turnOwner ?? null;
      // A text whose capture has released reaches no one, and moves no turn.
      if (taker && this.turnOwner !== taker) return;
      this.takeTurn(this.identity, { text, source: 'text', reason: 'manual', durationMs: 0, confidence: 1 }, taker);
      return;
    }
  }

  /**
   * Resolves once the generation change under way has completed (`changed`), at once when none is under way. Typed
   * texts wait here (`takeText`).
   */
  private whenChanged(): Promise<void> {
    if (!this.changing) return Promise.resolve();
    return new Promise<void>((resolve) => this.changeWaiters.push(resolve));
  }

  /**
   * The generation change under way has completed: input, turns, transcripts and synthesis are taken again, and the
   * typed texts that waited for it go on.
   */
  private changed(): void {
    this.changing = false;
    this.keepsTurn = false;
    for (const wake of this.changeWaiters.splice(0)) wake();
  }

  /**
   * Waits for the agent's response of a cut reply to end, at most `abortGraceMs`. `interrupt()`, `detach()` and
   * `close()` wait here after `abort()`: an agent whose stream does not end after it (a stalled model stream, an
   * `abort()` that does nothing) must not hold the call, which once waited for it without bound and dropped every
   * later turn, spoken or typed, while a close hung. A response still running when the bound passes is left to end on
   * its own, which its stale generation keeps from speaking, and reported as a warning: `'error'` naming the bound and
   * no word of the reply, or a console warning when nothing listens, and a recoverable `session_error` from the agent.
   * The next request then goes to the agent while the stale one may still be open; an agent that refuses it as one
   * still active, as `AgentSessionVoiceAdapter` does, fails the call as the agent's failure. A response the call has
   * stopped waiting for is waited for no more, and warned of once: a detach, an interruption and a close that follow
   * one another each find it given up already.
   *
   * @param response - The response to wait for (`response`), or none.
   */
  private async unwound(response: Promise<void> | undefined): Promise<void> {
    if (!response || this.givenUp.has(response)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ended = await Promise.race([
      response.then(
        () => true,
        () => true
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.min(this.abortGraceMs, MAX_TIMER_MS));
      }),
    ]).finally(() => clearTimeout(timer));
    if (ended || this.givenUp.has(response)) return;
    this.givenUp.add(response);
    const error = this.report(new Error('the agent stream of the cut reply did not end within abortGraceMs of abort(); the call goes on without it'), 'a stalled agent stream');
    this.sessionError(error, true, 'agent');
  }

  /**
   * Takes a user turn while the call listens: a turn the endpoint detector completed (`acceptTurn`), or typed text
   * (`takeText`). The turn joins the conversation as the user's item; then the call moves to `processing`, advances
   * the inference generation and the recognition turn, waits for `onGeneration` and resets the input sessions, sends
   * `agent_thinking` and asks the agent, whose reply it speaks (`synthesize`). A listener that moves the call on ends
   * the turn there.
   *
   * @param identity - The recognition turn the user's turn ends: the endpoint detector's event, or the call's identity
   *   as it takes typed text. The reply carries its scope, call and turn with the new generation.
   * @param turn - The turn.
   * @param owner - Who takes the turn: the owner of a turn capture (`captureTurns()`), which gets it in place of the
   *   agent and the conversation, after which the recognition moves to a new turn; or `null` for the agent; the owner of
   *   the moment when not given.
   */
  private takeTurn(identity: AudioIdentity, turn: UserTurn, owner: TurnOwner | null = this.turnOwner ?? null): void {
    if (owner) {
      if (this.turnOwner === owner) {
        try {
          const result: unknown = owner.onTurn(capturedTurn(turn));
          // An async owner's rejection is reported as its throw is.
          Promise.resolve(result).catch((err: unknown) => this.listenerFailed(err, 'a turn capture', 'turn_capture'));
        } catch (err) {
          this.listenerFailed(err, 'a turn capture', 'turn_capture');
        }
      }
      this.fenceTurn();
      return;
    }
    this.speaking = 'reply';
    // The turn joins the conversation as the agent takes it.
    this.events.emit('conversation_item_added', {
      item: { role: 'user', text: turn.text, ...(turn.language ? { language: turn.language } : {}), source: turn.source, endpointReason: turn.reason },
      createdAt: Date.now(),
    });
    if ((this.current as PipelineState) !== 'listening' || this.detached || this.changing) return;
    this.stateTo('processing');
    // A listener of the agent's move to thinking may have closed the call: a closed call takes the turn no further.
    if ((this.current as PipelineState) !== 'processing') return;
    this.changing = true;
    const generation = this.advance();
    const outputIdentity = copyAudioIdentity({ ...identity, generation });
    this.response = (async () => {
      await this.profile.onGeneration(generation);
      await this.resetInput();
      this.changed();
      if (!this.live(generation)) return;
      await this.send({ type: 'agent_thinking' }, generation);
      if (!this.live(generation)) return;
      const metadata: VoiceTurnMetadata = { speakers: [], endpointReason: turn.reason, speechDurationMs: turn.durationMs, wasInterrupted: false, transcriptConfidence: turn.confidence, identity: outputIdentity };
      await this.synthesize(inPart('agent', () => this.agent.sendText(turn.text, metadata)), outputIdentity, 'reply');
    })().catch((err: unknown) => {
      if (this.live(generation)) this.fail('provider_failure', err instanceof PartFailure ? err.source : 'session');
    });
  }

  /**
   * Speaks one reply of `identity`'s generation through a new pull-contract TTS session and acknowledged playback;
   * `agent_done` goes out only once synthesis is complete, its final usage is reported and playback is acknowledged.
   * Its first word is `speech_created` (`source`) and makes the agent speak; once acknowledged, it joins the
   * conversation as played. A `'warning'` of the TTS session, a failure it goes on after such as a socket that failed
   * to open for the reply, is reported as the orchestrator's `'error'` and a recoverable `session_error` of the TTS
   * part, as without a call profile; some of the reply's text may then never have been spoken, so it joins as
   * interrupted, its `playedText` the prefix its acknowledged playback proves, and `agent_done` carries that text.
   */
  private async synthesize(tokens: AsyncIterable<string>, identity: AudioIdentity, source: 'reply' | 'say'): Promise<void> {
    const generation = identity.generation;
    if (++this.synthesisRequests > this.profile.maxSynthesisRequests) {
      this.fail('budget_exhausted');
      throw new Error('synthesis request bound');
    }
    const requestId = randomUUID();
    const tts = await inPartAsync('tts', () => this.ttsProvider.startSession({ voice: this.config.voice, format: this.transport.playbackFormat ?? this.config.format, providerOptions: this.config.ttsOptions, expressiveness: this.config.ttsExpressiveness, call: { ...identity, requestId } }));
    tts.on('error', () => {
      if (this.live(generation)) this.fail('provider_failure', 'tts');
    });
    if (!this.live(generation)) {
      tts.cancel();
      tts.close();
      await this.profile.fenceInference({ ...generation });
      return;
    }
    this.tts = tts;
    if (!tts.setAudioSink || !tts.writeTokens) throw new Error('awaited TTS producer required');
    const queue = new PlaybackQueue(this.transport as IPlaybackTransport, generation, this.profile.playback, this.playbackObserver);
    this.queue = queue;
    let finalUsage = false;
    let flushed = false;
    let warned = false;
    let text = '';
    tts.on('usage', (event: StreamingTTSUsageEvent) => {
      try {
        if (event.requestId !== requestId || event.turnId !== identity.turnId || !sameVoiceGeneration(event.generation, generation)) throw new Error('foreign synthesis request');
        this.meter.record(event);
        if (event.final && event.status === 'completed') finalUsage = true;
        this.emit('usage', event);
      } catch {
        this.fail('provider_failure', 'tts');
      }
    });
    // A pull-contract producer hands every chunk to its sink; one emitted as audio breaks the contract.
    tts.on('audio', () => {
      if (this.live(generation)) this.fail('provider_failure', 'tts');
    });
    tts.on('flush_complete', () => {
      if (this.live(generation)) flushed = true;
    });
    // A failure the TTS session goes on after: some of the reply's text may never have been spoken.
    tts.on('warning', (warning: unknown) => {
      if (!this.live(generation)) return;
      warned = true;
      const error = this.report(warning, 'a TTS warning');
      this.sessionError(error, true, 'tts');
    });
    tts.on('close', () => {
      if (this.tts === tts && this.live(generation) && !flushed) this.fail('provider_failure', 'tts');
    });
    tts.setAudioSink(async (chunk) => {
      if (!this.live(generation) || this.changing || chunk.scopeId !== identity.scopeId || chunk.callId !== identity.callId) throw new Error('stale synthesis');
      await played(queue, queue.enqueue(chunk));
    });
    this.stateTo('speaking');
    this.replyText = '';
    this.replying = true;
    await this.send({ type: 'agent_speaking', text: '' }, generation);
    let started = false;
    // A reply's tokens are the agent's, so a failure of their stream names the agent. A prompt's are the host's own
    // stream, read as it is: its failure is the host's, which the session reports as its own and `speak()` rejects with.
    for await (const token of source === 'reply' ? fromPart('agent', tokens) : tokens) {
      if (!this.live(generation)) return;
      if (!started) {
        // The first word: the speech is created, and the agent speaks.
        started = true;
        this.events.emit('speech_created', { source, userInitiated: source === 'say', createdAt: Date.now() });
        this.events.agentTo('speaking');
        if (!this.live(generation)) return;
      }
      text += token;
      this.replyText = text;
      if (text.length > this.profile.maxTextCharacters) {
        this.fail('budget_exhausted');
        throw new Error('text admission bound');
      }
      // Checked above: a session without writeTokens() never reaches the loop.
      await inPartAsync('tts', () => tts.writeTokens!(token));
    }
    if (!this.live(generation)) return;
    await inPartAsync('tts', () => tts.flush());
    await played(queue, queue.drain());
    if (!this.live(generation)) return;
    if (!flushed || !finalUsage) throw new PartFailure('tts');
    this.tts = undefined;
    tts.close();
    this.queue = undefined;
    // The reply played to its end, its whole playback acknowledged: it joins the conversation as heard now, and no later
    // barge-in, as one while agent_done goes out, reports its text. One its TTS session warned of may have lost some of
    // its text: it joins as interrupted, with the contiguous prefix of acknowledged segments as its played text.
    this.replying = false;
    this.replyText = '';
    const heard = warned ? queue.playedText : text;
    if (text) this.events.emit('conversation_item_added', { item: { role: 'assistant', text, playedText: heard, interrupted: warned }, createdAt: Date.now() });
    if (!this.live(generation)) return;
    await this.send({ type: 'agent_done', text: heard, durationMs: queue.stats().playedMs }, generation);
    if (!this.live(generation)) return;
    this.changing = true;
    this.keepsTurn = true;
    await this.resetInput();
    this.changed();
    if (this.live(generation)) this.stateTo('listening');
  }

  /**
   * Cuts the reply or the prompt the call is preparing or speaking, as the host's `interrupt()` does, and waits until
   * the call listens again; nothing when it listens already. A reply or a prompt still changing its generation as it
   * is prepared is cut once the change completes, before it speaks. A cut that cannot complete fails the call
   * (`provider_failure`) and rejects.
   */
  async interruptOutput(): Promise<void> {
    while (this.changing && !this.stopping && this.current !== 'closed') await this.whenChanged();
    if (this.current !== 'processing' && this.current !== 'speaking') return;
    try {
      await this.interrupt('other');
    } catch (error) {
      // A cut that cannot complete its transition (a refused fence, a clear the transport rejects) leaves the call
      // changing its generation: it fails the call, as every other cut's failure does, so the call's cleanup runs and
      // nothing waits on the change. The host's cut rejects with the failure.
      this.fail('provider_failure');
      throw error;
    }
  }

  /**
   * Speaks graph output as a reply of its own generation. It waits out a generation change under way, as the one a
   * captured turn starts; the call must then be listening.
   */
  async speak(text: string | AsyncIterable<string>, options?: { allowInterruptions?: boolean }): Promise<void> {
    // A prompt waits out a generation change under way, as one that follows a turn a capture took.
    while (this.changing && !this.stopping && this.current !== 'closed') await this.whenChanged();
    if (this.stopping || this.current !== 'listening' || this.detached || this.changing) throw new Error('session not ready');
    this.speaking = 'say';
    if (options?.allowInterruptions === false) {
      const hold = {};
      this.floorHold = hold;
      try {
        await this.speakPrompt(text);
      } finally {
        if (this.floorHold === hold) this.floorHold = undefined;
      }
      return;
    }
    await this.speakPrompt(text);
  }

  /** Speaks a prompt as a reply of its own generation (`speak()`), once the call listens. */
  private async speakPrompt(text: string | AsyncIterable<string>): Promise<void> {
    this.stateTo('processing');
    // A listener of the agent's move to thinking may have closed the call: a closed call speaks no prompt.
    if ((this.current as PipelineState) !== 'processing') return;
    this.changing = true;
    const generation = this.advance();
    const identity = copyAudioIdentity(this.identity);
    const tokens = typeof text === 'string' ? (async function* () { yield text; })() : text;
    const work = (async () => {
      await this.profile.onGeneration(generation);
      await this.resetInput();
      this.changed();
      if (this.live(generation)) await this.synthesize(tokens, identity, 'say');
    })();
    this.response = work.catch((err: unknown) => {
      if (this.live(generation)) this.fail('provider_failure', err instanceof PartFailure ? err.source : 'session');
    });
    await work;
  }

  /**
   * Advances the generation synchronously, cancels the playback queue, aborts the agent and cancels synthesis, then
   * waits for the old generation's inference fence and for the cut reply's response to end, at most `abortGraceMs`
   * (`unwound`), and resets input before the call listens again. A reply or a prompt being spoken joins the
   * conversation as interrupted, with the played text the cancelled queue holds; when the user's speech or typed text
   * interrupted it, `barge_in` says so first.
   *
   * @param cause - `'speech'` when the user's speech interrupts the agent; `'text'` when the user's typed text does,
   *   which reports `barge_in`, with no speech, only for a reply or a prompt being spoken; `'other'` for a mute, a gap
   *   or a detach.
   */
  private interrupt(cause: 'speech' | 'text' | 'other' = 'other'): Promise<void> {
    if (this.current === 'closed' || this.changing) return this.transition;
    const interrupted = copyAudioIdentity(this.identity);
    const old = { ...this.identity.generation };
    // advance() clears the measure of the speech that interrupts; typed text is no speech.
    const speechDurationMs = cause === 'speech' ? this.speechMs : 0;
    this.changing = true;
    const generation = this.advance();
    // The prompt being cut gives up its floor: a prompt that follows before the cut one settles is cut by speech as
    // its own `allowInterruptions` says. The cut prompt's own release still clears only its hold.
    this.floorHold = undefined;
    this.stateTo('interrupting');
    this.profile.onInterrupted(interrupted);
    this.emit('interrupted', interrupted);
    // The playback queue is cancelled before anything is read from it: the cancel aborts the wait for the chunk in its
    // slot and forgets the chunk, so a receipt that comes while the host writes the fence advances neither the played
    // text below nor the room's agent line, which the transport cuts as the clear reaches it, and the interrupted item
    // and the line hold the same text. The clear is awaited in the transition; a clear that fails before then rejects
    // nothing unhandled.
    const queue = this.queue;
    this.queue = undefined;
    const cleared = queue?.cancel();
    cleared?.catch(() => {});
    if (cause === 'speech' || (cause === 'text' && this.replying)) {
      // Speech while the call processes a turn cuts no reply: the text of the last one, which played, is not reported.
      this.events.emit('barge_in', { speechDurationMs, interruptedText: this.replying ? this.replyText : '', playedDurationMs: queue?.stats().playedMs ?? 0, action: 'cancel', cause, createdAt: Date.now() });
    }
    if (this.replying) {
      this.replying = false;
      const text = this.replyText;
      this.replyText = '';
      // The played text is the contiguous prefix of the sentence segments whose last frame the transport acknowledged
      // (the text boundaries the TTS chunks carry), as the cancelled queue holds it: empty while none is proven, never a
      // guess from bytes sent.
      if (text) this.events.emit('conversation_item_added', { item: { role: 'assistant', text, playedText: queue?.playedText ?? '', interrupted: true }, createdAt: Date.now() });
    }
    this.agent.abort?.();
    const tts = this.tts;
    this.tts = undefined;
    tts?.cancel();
    tts?.close();
    const response = this.response;
    this.transition = (async () => {
      await this.profile.onGeneration(generation);
      await Promise.all([cleared, this.profile.fenceInference(old)]);
      await this.unwound(response);
      await this.resetInput();
      this.changed();
      if (this.current !== 'closed') this.stateTo('listening');
    })();
    return this.transition;
  }

  /** Holds input and interrupts the current epoch's work; the call stays open and emits no `close`. */
  async detach(_reason: string, transportEpoch: number): Promise<void> {
    if (this.current === 'closed' || transportEpoch !== this.identity.generation.transportEpoch) return;
    this.detached = true;
    await this.transition;
    // A response opening a provider has its own generation guard; fence it before a replacement can speak, waiting at
    // most abortGraceMs for one whose agent stream does not end.
    if (this.changing) {
      await this.unwound(this.response);
      this.changed();
    }
    await this.interrupt();
    this.emit('detached', { ...this.identity });
  }

  /** Continues a detached call on a strictly newer transport epoch of the same worker and inference generation. */
  async reattach(generation: VoiceGeneration): Promise<void> {
    const old = this.identity.generation;
    if (!this.detached || this.current === 'closed' || this.changing || generation.workerGeneration !== old.workerGeneration || generation.inferenceGeneration !== old.inferenceGeneration || generation.transportEpoch <= old.transportEpoch) throw new Error('reattach refused');
    this.identity = copyAudioIdentity({ ...this.identity, generation });
    await this.profile.onGeneration({ ...generation });
    await this.resetInput();
    this.detached = false;
    this.emit('reattached', { ...this.identity });
  }

  /** Freeze new work while keeping the closing recognition generation intact. */
  async cancelSynthesis(): Promise<void> {
    this.stopping = true;
    this.agent.abort?.();
    const tts = this.tts;
    this.tts = undefined;
    tts?.cancel();
    tts?.close();
  }

  /** Separate playback cancellation from recognition drain and physical teardown. */
  async clearPlayback(): Promise<void> {
    await this.queue?.cancel();
    this.queue = undefined;
  }

  /** Only final recognition from the captured closing generation is accepted during this bounded drain. */
  async drainRecognition(signal: AbortSignal): Promise<void> {
    if (this.recognitionDrained) return;
    if (!this.stopping) throw new Error('recognition drain before stop');
    signal.throwIfAborted();
    this.draining = true;
    let rejectAbort: (() => void) | undefined;
    try {
      const cancelled = new Promise<never>((_resolve, reject) => {
        rejectAbort = () => reject(new Error('recognition drain cancelled'));
        signal.addEventListener('abort', rejectAbort, { once: true });
      });
      await Promise.race([(async () => {
        await this.inputDrain;
        await this.fan?.drain();
        await this.stt?.flush();
        await this.transcriptWork;
      })(), cancelled]);
      this.recognitionDrained = true;
    } finally {
      this.draining = false;
      if (rejectAbort) signal.removeEventListener('abort', rejectAbort);
    }
  }

  /**
   * Purge callers omit drain; disposal fences every generation after content acceptance is closed. The call announces
   * its close once: a close made while it goes out, as by a listener of `close` that makes sure the session stopped,
   * shares the first close's cleanup, and one made after a cleanup that failed runs the cleanup again and emits nothing.
   */
  close(reason?: string): Promise<void> {
    if (this.closing) return this.closing;
    this.stopping = true;
    this.draining = false;
    // A typed text waiting for a generation change finds the call stopping, and is dropped.
    for (const wake of this.changeWaiters.splice(0)) wake();
    const old = { ...this.identity.generation };
    // Only close() moves the call to closed, so a call that reads closed has announced its close already.
    if (this.current !== 'closed') {
      this.stateTo('closed');
      this.detached = true;
      // A failure whose 'error' listener closed the call has its session_error before close.
      this.sendFailureEvents();
      // The call's events end here: the away timer stops, and nothing is emitted after close.
      this.events.close();
      this.emitEach('close', { reason: reason ?? 'closed', ...(this.failure ? { error: this.failure } : {}), createdAt: Date.now() });
      // A listener that closed the call again while its close went out started the cleanup: this close has its outcome.
      // Cast needed because TypeScript keeps `this.closing` narrowed by the check above; a listener may have set it.
      const started = this.closing as Promise<void> | undefined;
      if (started) return started;
    }
    this.closing = (async () => {
      await this.cancelSynthesis();
      await this.clearPlayback();
      this.stt?.close();
      await this.profile.fenceInference(old);
      // A cut whose fence or input reset failed has failed the call already (each caller of interrupt() reports its
      // rejection), so the close waits for the cut to settle and goes on: the call's parts and transport are released.
      await this.transition.catch(() => undefined);
      // A cut reply's agent stream that does not end holds the close at most abortGraceMs.
      await this.unwound(this.response);
      await this.transcriptWork;
      await this.vadWork;
      if (this.fan) await this.fan.dispose();
      else {
        await this.profile.vadSession.dispose();
        await this.profile.audioEndpointDetector.dispose();
      }
      this.advance();
      this.transport.close(1000, 'session closed');
    })().catch((error) => {
      this.closing = undefined;
      throw error;
    });
    return this.closing;
  }
}
