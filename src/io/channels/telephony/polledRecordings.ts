/**
 * @fileoverview Call recordings settled by reading the carrier's recording resource: what the Twilio and Plivo
 * providers share to implement `ICallControl.startRecording` and `stopRecording`. Neither carrier is asked for a
 * recording webhook (the contract gives no callback URL), so once a recording is stopped, or its call has ended, the
 * provider reads the recording from the carrier's REST API, with its own credentials, until the carrier reports the
 * file saved or failed, or the save wait runs out. Nothing a webhook carries settles a recording.
 *
 * @module @framers/agentos/io/channels/telephony/polledRecordings
 */

import type { CallRecordingArtifact, CallRecordingHandle } from './ICallControl.js';

/** One read of a carrier's recording resource. */
export type PolledRecordingReading =
  | { state: 'pending' }
  | { state: 'saved'; durationMs: number; contentType: string; uri: string }
  | { state: 'failed'; reason: string };

/** A recording the carrier accepted: the call, the carrier's id for it, and the carrier's own reference when it gives one. */
export interface PolledRecordingRef {
  readonly providerCallId: string;
  readonly recordingId: string;
  /** What the carrier names the recording by besides its id (Plivo's file URL, which stops that recording alone). */
  readonly reference?: string;
}

/** The carrier's side of a recording settled by reading its resource. */
export interface PolledRecordingCarrier {
  /** Sends the carrier's start command; resolves once the carrier accepts it, with its id for the recording. */
  start(providerCallId: string, channels: 'mono' | 'dual'): Promise<{ recordingId: string; reference?: string }>;
  /** Sends the carrier's stop command for the recording. */
  stop(recording: PolledRecordingRef): Promise<void>;
  /** Reads the recording once. A read that throws counts as pending: the next read tries again. */
  read(recording: PolledRecordingRef): Promise<PolledRecordingReading>;
}

/** How long a recording waits for its file once it was stopped or its call ended. */
export const POLLED_RECORDING_SAVE_TIMEOUT_MS = 300_000;

/** The waits before each read of a stopped recording; the last repeats until the save wait runs out. */
export const POLLED_RECORDING_READ_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000];

/** How many finished recordings a stop still finds by id. */
const FINISHED_RECORDINGS_KEPT = 256;

/** A call's place, held while its recording's start command is sent. */
interface StartingSlot {
  readonly starting: true;
  /** Whether the call ended while the start was sent. */
  ended: boolean;
}

/** A recording the carrier accepted, until its file is saved or it fails. */
interface RunningRecording {
  readonly starting: false;
  readonly ref: PolledRecordingRef;
  readonly handle: CallRecordingHandle;
  /** Whether the call ended: the carrier stopped the recording, and a stop sends nothing. */
  ended: boolean;
  /** The stop command under way or sent, once one was. */
  stopping?: Promise<void>;
  settled: boolean;
  /** Whether reads of the recording have begun. */
  reading: boolean;
  deadline?: ReturnType<typeof setTimeout>;
  nextRead?: ReturnType<typeof setTimeout>;
  resolve(artifact: CallRecordingArtifact): void;
  reject(error: Error): void;
}

/** A timer that keeps no process alive. */
function backgroundTimer(run: () => void, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(run, ms);
  (timer as { unref?: () => void }).unref?.();
  return timer;
}

/**
 * The recordings a provider runs, one per call at a time, settled by reading the carrier's recording resource.
 *
 * A recording's handle settles once a read finds its file saved (with the file's URL, its length and its type), or
 * rejects when a read finds it failed, or when it is not saved within {@link POLLED_RECORDING_SAVE_TIMEOUT_MS} of its
 * stop command being sent or its call ending. Reads begin once the stop command is accepted or the call has ended,
 * after the waits of {@link POLLED_RECORDING_READ_DELAYS_MS}.
 */
export class PolledCallRecordings {
  /** The recording on each call, or the call's place while its start is sent. */
  private readonly running = new Map<string, StartingSlot | RunningRecording>();

  /** Finished recordings by call and id, the most recent {@link FINISHED_RECORDINGS_KEPT}, so a late stop gives their outcome. */
  private readonly finished = new Map<string, CallRecordingHandle>();

  /**
   * @param carrier - The carrier's commands and its recording read.
   * @param label - The carrier's name, in error messages.
   */
  constructor(private readonly carrier: PolledRecordingCarrier, private readonly label: string) {}

  /**
   * Starts recording the call.
   *
   * @param input - The call, and `'mono'` (the default) or `'dual'`.
   * @returns The recording's handle, once the carrier accepts the start command.
   * @throws {TypeError} Before any request, for another `channels` value or an empty call id.
   * @throws When a recording is already running on the call, or as the carrier's start command fails.
   */
  async start(input: { providerCallId: string; channels?: 'mono' | 'dual' }): Promise<CallRecordingHandle> {
    if (input.channels !== undefined && input.channels !== 'mono' && input.channels !== 'dual') throw new TypeError('channels must be mono or dual');
    if (typeof input.providerCallId !== 'string' || !input.providerCallId) throw new TypeError('a call id is required');
    const callId = input.providerCallId;
    if (this.running.has(callId)) throw new Error('A recording is already running on this call');
    // The call's place is held before the request, so a second start while the first is sent is refused.
    const slot: StartingSlot = { starting: true, ended: false };
    this.running.set(callId, slot);
    let accepted: { recordingId: string; reference?: string };
    try {
      accepted = await this.carrier.start(callId, input.channels ?? 'mono');
    } catch (error) {
      if (this.running.get(callId) === slot) this.running.delete(callId);
      throw error;
    }
    const recording = this.track({ providerCallId: callId, ...accepted });
    if (this.running.get(callId) === slot) this.running.set(callId, recording);
    // A call that ended while the start was sent has already stopped the recording: its file is awaited at once.
    if (slot.ended) this.callEnded(callId);
    return recording.handle;
  }

  /**
   * Stops a recording {@link start} began on the call, as its handle's `stop()` does. A finished recording gives its
   * outcome again.
   *
   * @throws When the call has no recording with that id, or as the handle's `stop()` does.
   */
  stop(input: { providerCallId: string; recordingId: string }): Promise<CallRecordingArtifact> {
    const running = this.running.get(input.providerCallId);
    if (running && !running.starting && running.ref.recordingId === input.recordingId) return this.stopRecording(running);
    const finished = this.finished.get(this.finishedKey(input.providerCallId, input.recordingId));
    if (finished) return finished.completed;
    return Promise.reject(new Error('There is no recording with this id on the call'));
  }

  /**
   * Tells the recordings that a call ended (a verified end webhook, or a hangup the provider sent): the carrier stopped
   * its recording, so its file is awaited and read.
   */
  callEnded(providerCallId: string): void {
    const running = this.running.get(providerCallId);
    if (!running) return;
    if (running.starting) {
      running.ended = true;
      return;
    }
    running.ended = true;
    this.awaitSave(running);
    this.beginReads(running);
  }

  /** A running recording and its handle. */
  private track(ref: PolledRecordingRef): RunningRecording {
    let resolve!: (artifact: CallRecordingArtifact) => void;
    let reject!: (error: Error) => void;
    const completed = new Promise<CallRecordingArtifact>((onSaved, onFailed) => {
      resolve = onSaved;
      reject = onFailed;
    });
    // A handle nobody awaits reports no unhandled rejection.
    completed.catch(() => undefined);
    const recording: RunningRecording = {
      starting: false,
      ref,
      handle: {
        recordingId: ref.recordingId,
        completed,
        stop: () => this.stopRecording(recording),
      },
      ended: false,
      settled: false,
      reading: false,
      resolve,
      reject,
    };
    return recording;
  }

  /** Sends a running recording's stop command once, then waits for its file; a failed command lets a later stop retry. */
  private stopRecording(recording: RunningRecording): Promise<CallRecordingArtifact> {
    // A recording that finished, or whose call ended (the carrier stopped it), only waits for its file.
    if (recording.settled || recording.ended) return recording.handle.completed;
    if (!recording.stopping) {
      // The wait for the file starts as the command is sent: a command that never answers holds the call's recording
      // no longer than the wait.
      this.awaitSave(recording);
      const stopping = this.carrier.stop(recording.ref);
      recording.stopping = stopping;
      stopping.then(
        () => this.beginReads(recording),
        () => {
          // A refused or failed command leaves the recording running: its wait goes, and a later stop sends it again.
          if (recording.stopping !== stopping) return;
          recording.stopping = undefined;
          if (!recording.ended && !recording.reading && recording.deadline !== undefined) {
            clearTimeout(recording.deadline);
            recording.deadline = undefined;
          }
        },
      );
    }
    // The stop settles with the recording, whether or not the stop command ever answers; a command that fails before
    // the recording completes rejects it, and a later stop sends the command again.
    return Promise.race([recording.stopping.then(() => recording.handle.completed), recording.handle.completed]);
  }

  /** Starts the wait for the file, once. */
  private awaitSave(recording: RunningRecording): void {
    if (recording.settled || recording.deadline !== undefined) return;
    recording.deadline = backgroundTimer(
      () => this.settle(recording, { error: new Error(`The ${this.label} recording was not saved in time`) }),
      POLLED_RECORDING_SAVE_TIMEOUT_MS,
    );
  }

  /** Reads the recording until a read finds it saved or failed, or the wait for its file settles it. */
  private beginReads(recording: RunningRecording): void {
    if (recording.settled || recording.reading) return;
    recording.reading = true;
    const readAfter = (attempt: number): void => {
      const delay = POLLED_RECORDING_READ_DELAYS_MS[Math.min(attempt, POLLED_RECORDING_READ_DELAYS_MS.length - 1)]!;
      recording.nextRead = backgroundTimer(() => {
        recording.nextRead = undefined;
        void this.carrier.read(recording.ref)
          .catch((): PolledRecordingReading => ({ state: 'pending' }))
          .then((reading) => {
            if (recording.settled) return;
            if (reading.state === 'saved') {
              this.settle(recording, {
                artifact: { recordingId: recording.ref.recordingId, durationMs: reading.durationMs, contentType: reading.contentType, source: { uri: reading.uri } },
              });
            } else if (reading.state === 'failed') {
              this.settle(recording, { error: new Error(`${this.label} reported the recording failed: ${reading.reason}`) });
            } else {
              readAfter(attempt + 1);
            }
          });
      }, delay);
    };
    readAfter(0);
  }

  /** Settles a recording's handle, once, and frees its call for another recording. */
  private settle(recording: RunningRecording, outcome: { artifact: CallRecordingArtifact } | { error: Error }): void {
    if (recording.settled) return;
    recording.settled = true;
    if (recording.deadline !== undefined) clearTimeout(recording.deadline);
    if (recording.nextRead !== undefined) clearTimeout(recording.nextRead);
    const { providerCallId, recordingId } = recording.ref;
    if (this.running.get(providerCallId) === recording) this.running.delete(providerCallId);
    this.finished.set(this.finishedKey(providerCallId, recordingId), recording.handle);
    if (this.finished.size > FINISHED_RECORDINGS_KEPT) this.finished.delete(this.finished.keys().next().value!);
    if ('artifact' in outcome) recording.resolve(outcome.artifact);
    else recording.reject(outcome.error);
  }

  /** The key of a finished recording: its call and its id. */
  private finishedKey(providerCallId: string, recordingId: string): string {
    return `${providerCallId}\u0000${recordingId}`;
  }
}
