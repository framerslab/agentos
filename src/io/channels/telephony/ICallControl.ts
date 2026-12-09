/**
 * @fileoverview The call control contract: what a voice call provider or a call's transport can do to a live call
 * beyond starting and ending it (answer, reject, transfer, hold, record, send keys, detect a machine), each named in
 * `capabilities` so a flow checks before it asks.
 *
 * @module @framers/agentos/io/channels/telephony/ICallControl
 */

import type { AnswerCallInput, RejectCallInput } from './IVoiceCallProvider.js';

/** One thing a provider or a transport can do to a live call. */
export type CallControlCapability = 'answer' | 'reject' | 'transfer' | 'hold' | 'record' | 'dtmf' | 'machine-detection';

/** A finished recording: its id, its length and where its audio is. The audio and its URI are content: never log them. */
export interface CallRecordingArtifact {
  /** The provider's id for the recording. */
  recordingId: string;
  /** The recording's length in milliseconds. */
  durationMs: number;
  /** The audio's media type (`audio/wav`, `audio/mpeg`, ...). */
  contentType: string;
  /** The audio itself, or where it can be fetched. */
  source: { bytes: Uint8Array } | { uri: string };
}

/** A recording under way. */
export interface CallRecordingHandle {
  /** The provider's id for the recording. */
  readonly recordingId: string;
  /**
   * Settles once the recording is finalized and its audio is available, however it stopped (a `stop()`, the call's
   * end); rejects when it fails or does not finalize in time.
   */
  readonly completed: Promise<CallRecordingArtifact>;
  /** Stops the recording; a second call stops nothing more. Settles as {@link completed} does. */
  stop(): Promise<CallRecordingArtifact>;
}

/**
 * The control of live calls a provider or a transport offers. `capabilities` names what it implements; a method whose
 * capability is not named is absent or refuses, so a flow checks `capabilities` first and takes another path.
 */
export interface ICallControl {
  /** What this provider or transport implements. */
  readonly capabilities: ReadonlySet<CallControlCapability>;
  /**
   * Answers an inbound call, with the media stream to open when `mediaStreamUrl` is set. It takes the input
   * `IVoiceCallProvider.answerCall` takes, so a provider that answers inbound calls implements both with one method.
   */
  answerCall?(input: AnswerCallInput): Promise<void>;
  /** Refuses an inbound call. It takes the input `IVoiceCallProvider.rejectCall` takes, with an optional reason. */
  rejectCall?(input: RejectCallInput & { reason?: 'busy' | 'rejected' }): Promise<void>;
  /** Hands the call to another number or SIP address, ending the agent's part in it (a cold transfer). */
  transferCall?(input: { providerCallId: string; to: string; mode: 'cold'; ringingTimeoutMs?: number; playDialtone?: boolean; callerId?: string }): Promise<void>;
  /** Puts the caller on hold, with music when `audioUrl` names it. */
  holdCall?(input: { providerCallId: string; audioUrl?: string }): Promise<void>;
  /** Takes the caller off hold. */
  resumeCall?(input: { providerCallId: string }): Promise<void>;
  /** Starts recording the call. */
  startRecording?(input: { providerCallId: string; channels?: 'mono' | 'dual' }): Promise<CallRecordingHandle>;
  /** Stops a recording and settles with its artifact, as the recording's handle does. */
  stopRecording?(input: { providerCallId: string; recordingId: string }): Promise<CallRecordingArtifact>;
  /** Sends keys to the far end, as a caller pressing them would. Keys can be a PIN: never log them. */
  sendDtmf?(input: { providerCallId: string; digits: string }): Promise<void>;
  /** Asks the provider to tell a person from an answering machine; its verdict arrives as a call event. */
  requestMachineDetection?(input: { providerCallId: string }): Promise<void>;
}

/**
 * Whether a provider or a transport offers call control: it carries `capabilities`, a set read structurally (a `has`
 * method and an iterator that yields names), so a read-only wrapper of a set or a set of another realm counts as one,
 * and a map, whose iterator yields pairs, does not.
 *
 * @param value - The provider or the transport.
 * @returns `true` when it has `capabilities` as a set of names.
 */
export function isCallControl(value: unknown): value is ICallControl {
  if (typeof value !== 'object' || value === null) return false;
  const capabilities = (value as { capabilities?: unknown }).capabilities;
  if (typeof capabilities !== 'object' || capabilities === null
    || typeof (capabilities as { has?: unknown }).has !== 'function'
    || typeof (capabilities as { [Symbol.iterator]?: unknown })[Symbol.iterator] !== 'function') return false;
  try {
    for (const name of capabilities as Iterable<unknown>) if (typeof name !== 'string') return false;
    return true;
  } catch {
    return false;
  }
}
