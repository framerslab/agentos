/**
 * @fileoverview Call recordings settled by reading the carrier's recording resource: what the Twilio and Plivo
 * providers share to implement `ICallControl.startRecording` and `stopRecording`. Neither carrier is asked for a
 * recording webhook (the contract gives no callback URL), so once a recording is stopped, its call has ended, or it
 * reached the carrier's limit, the provider reads the recording from the carrier's REST API, with its own credentials,
 * until the carrier reports the file saved or failed, or the save wait runs out. Nothing a webhook carries settles a
 * recording.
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

/** What a carrier answers to a recording's start. */
export interface PolledRecordingStart {
  /** The carrier's id for the recording. */
  recordingId: string;
  /** What the carrier names the recording by besides its id. */
  reference?: string;
  /** The longest the carrier records it, in milliseconds: after that, the carrier has stopped it whether or not the call goes on. */
  maxDurationMs?: number;
}

/** The carrier's side of a recording settled by reading its resource. */
export interface PolledRecordingCarrier {
  /** Sends the carrier's start command; resolves once the carrier accepts it. */
  start(providerCallId: string, channels: 'mono' | 'dual'): Promise<PolledRecordingStart>;
  /** Sends the carrier's stop command for the recording. */
  stop(recording: PolledRecordingRef): Promise<void>;
  /**
   * Reads the recording once. `signal` aborts a read that outlasts {@link POLLED_RECORDING_READ_TIMEOUT_MS} or whose
   * recording settled. A read that throws counts as pending: the next read tries again.
   */
  read(recording: PolledRecordingRef, signal: AbortSignal): Promise<PolledRecordingReading>;
}

/** How long a recording waits for its file once its stop request was sent, its call ended, or it reached the carrier's limit. */
export const POLLED_RECORDING_SAVE_TIMEOUT_MS = 300_000;

/** The waits before each read of a recording; the last repeats until the save wait runs out. */
export const POLLED_RECORDING_READ_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000];

/** How long one read may take: one that takes longer is aborted and counts as pending, and the next read follows. */
export const POLLED_RECORDING_READ_TIMEOUT_MS = 10_000;

/** How many finished recordings a stop still finds by id. */
const FINISHED_RECORDINGS_KEPT = 256;

/** A call's place, held while its recording's start command is sent. */
interface StartingSlot {
  readonly starting: true;
  /** When the call ended, if it ended while the start was sent. */
  endedAt?: number;
  /** Gives the start up once the wait from the call's end runs out. */
  expiry?: ReturnType<typeof setTimeout>;
  /** Rejects the start. */
  expire?: (error: Error) => void;
}

/** A recording the carrier accepted, until its file is saved or it fails. */
interface RunningRecording {
  readonly starting: false;
  readonly ref: PolledRecordingRef;
  readonly handle: CallRecordingHandle;
  /** Whether the recording stopped without a stop request (its call ended, or it reached the carrier's limit): a stop sends nothing. */
  ended: boolean;
  /** The outcome of the stop request under way, for every stop waiting on it. */
  attempt?: Promise<CallRecordingArtifact>;
  settled: boolean;
  /** Whether reads of the recording run. */
  reading: boolean;
  /** Counts runs of reads: a read of an earlier run settles nothing and schedules nothing. */
  readRun: number;
  /** Aborts the read in flight. */
  readAbort?: AbortController;
  deadline?: ReturnType<typeof setTimeout>;
  nextRead?: ReturnType<typeof setTimeout>;
  /** Ends the recording when it reaches the carrier's limit. */
  limit?: ReturnType<typeof setTimeout>;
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
 * stop request being sent, its call ending, or its reaching the carrier's limit. Reads begin at that moment, after the
 * waits of {@link POLLED_RECORDING_READ_DELAYS_MS}, and nothing is read while a recording runs.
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
   * @throws When a recording is already running on the call, as the carrier's start command fails, or when the call
   *   ends and the start command is still unanswered once the save wait from the end runs out.
   */
  async start(input: { providerCallId: string; channels?: 'mono' | 'dual' }): Promise<CallRecordingHandle> {
    if (input.channels !== undefined && input.channels !== 'mono' && input.channels !== 'dual') throw new TypeError('channels must be mono or dual');
    if (typeof input.providerCallId !== 'string' || !input.providerCallId) throw new TypeError('a call id is required');
    const callId = input.providerCallId;
    if (this.running.has(callId)) throw new Error('A recording is already running on this call');
    // The call's place is held before the request, so a second start while the first is sent is refused.
    const slot: StartingSlot = { starting: true };
    this.running.set(callId, slot);
    let accepted: PolledRecordingStart;
    try {
      accepted = await new Promise<PolledRecordingStart>((resolve, reject) => {
        slot.expire = reject;
        this.carrier.start(callId, input.channels ?? 'mono').then(resolve, reject);
      });
    } catch (error) {
      if (slot.expiry !== undefined) clearTimeout(slot.expiry);
      if (this.running.get(callId) === slot) this.running.delete(callId);
      throw error;
    }
    if (slot.expiry !== undefined) clearTimeout(slot.expiry);
    const recording = this.track({ providerCallId: callId, recordingId: accepted.recordingId, ...(accepted.reference !== undefined ? { reference: accepted.reference } : {}) });
    if (this.running.get(callId) === slot) this.running.set(callId, recording);
    if (slot.endedAt !== undefined) {
      // The call ended while the start was sent, so the carrier has stopped the recording: its file is awaited for what is
      // left of the wait from the call's end.
      this.recordingEnded(recording, POLLED_RECORDING_SAVE_TIMEOUT_MS - (Date.now() - slot.endedAt));
    } else if (typeof accepted.maxDurationMs === 'number' && Number.isFinite(accepted.maxDurationMs) && accepted.maxDurationMs > 0) {
      recording.limit = backgroundTimer(() => this.recordingEnded(recording), accepted.maxDurationMs);
    }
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
   * its recording, so its file is awaited and read. A recording whose start is still being sent is awaited from the
   * call's end on.
   */
  callEnded(providerCallId: string): void {
    const running = this.running.get(providerCallId);
    if (!running) return;
    if (running.starting) {
      if (running.endedAt !== undefined) return;
      running.endedAt = Date.now();
      // A start still unanswered once the wait from the call's end runs out is given up, and frees the call.
      running.expiry = backgroundTimer(() => running.expire?.(this.notSaved()), POLLED_RECORDING_SAVE_TIMEOUT_MS);
      return;
    }
    this.recordingEnded(running);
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
      readRun: 0,
      resolve,
      reject,
    };
    return recording;
  }

  /** The recording stopped without a stop request: its call ended, or it reached the carrier's limit. Its file is awaited and read. */
  private recordingEnded(recording: RunningRecording, waitMs: number = POLLED_RECORDING_SAVE_TIMEOUT_MS): void {
    if (recording.settled) return;
    recording.ended = true;
    if (recording.limit !== undefined) {
      clearTimeout(recording.limit);
      recording.limit = undefined;
    }
    this.awaitSave(recording, waitMs);
    this.beginReads(recording);
  }

  /** Sends a running recording's stop request once, and waits for its file. */
  private stopRecording(recording: RunningRecording): Promise<CallRecordingArtifact> {
    // A recording that finished, or that stopped on its own (its call ended, or the carrier's limit), only waits for its file.
    if (recording.settled || recording.ended) return recording.handle.completed;
    if (!recording.attempt) {
      // The wait for the file and its reads start as the request is sent: a request that never answers holds the call's
      // recording no longer than the wait, and a file the carrier saved is found whether or not the request answers.
      this.awaitSave(recording);
      this.beginReads(recording);
      const attempt: Promise<CallRecordingArtifact> = this.carrier.stop(recording.ref).then(
        () => recording.handle.completed,
        (error: unknown) => this.stopRefused(recording, attempt, error),
      );
      recording.attempt = attempt;
      attempt.catch(() => undefined);
    }
    // The stop settles with the recording, whether or not its request ever answers.
    return Promise.race([recording.attempt, recording.handle.completed]);
  }

  /**
   * A stop request the carrier refused, or that failed. The recording may have ended on its own (its call ended unseen
   * by this provider), so its file is read once: a file saved or failed settles it. Otherwise it is still running: its
   * reads and its wait stop, the stop rejects with the request's error, and a later stop sends the request again.
   */
  private async stopRefused(recording: RunningRecording, attempt: Promise<CallRecordingArtifact>, error: unknown): Promise<CallRecordingArtifact> {
    if (recording.attempt === attempt) recording.attempt = undefined;
    if (recording.settled || recording.ended) return recording.handle.completed;
    this.pauseReads(recording);
    const reading = await this.readOnce(recording);
    if (!recording.settled && !recording.ended && reading.state !== 'pending') this.settleFrom(recording, reading);
    if (recording.settled || recording.ended) return recording.handle.completed;
    throw error;
  }

  /** Starts the wait for the file, once. */
  private awaitSave(recording: RunningRecording, waitMs: number = POLLED_RECORDING_SAVE_TIMEOUT_MS): void {
    if (recording.settled || recording.deadline !== undefined) return;
    recording.deadline = backgroundTimer(() => this.settle(recording, { error: this.notSaved() }), Math.max(0, waitMs));
  }

  /** Reads the recording until a read finds it saved or failed, or the wait for its file settles it. */
  private beginReads(recording: RunningRecording): void {
    if (recording.settled || recording.reading) return;
    recording.reading = true;
    const run = ++recording.readRun;
    const readAfter = (attempt: number): void => {
      const delay = POLLED_RECORDING_READ_DELAYS_MS[Math.min(attempt, POLLED_RECORDING_READ_DELAYS_MS.length - 1)]!;
      recording.nextRead = backgroundTimer(() => {
        recording.nextRead = undefined;
        void this.readOnce(recording).then((reading) => {
          if (recording.settled || recording.readRun !== run) return;
          if (reading.state === 'pending') readAfter(attempt + 1);
          else this.settleFrom(recording, reading);
        });
      }, delay);
    };
    readAfter(0);
  }

  /** Stops the reads and the wait of a recording that is still running. */
  private pauseReads(recording: RunningRecording): void {
    recording.reading = false;
    recording.readRun += 1;
    if (recording.nextRead !== undefined) clearTimeout(recording.nextRead);
    recording.nextRead = undefined;
    recording.readAbort?.abort();
    recording.readAbort = undefined;
    if (recording.deadline !== undefined) clearTimeout(recording.deadline);
    recording.deadline = undefined;
  }

  /** One read, bounded by {@link POLLED_RECORDING_READ_TIMEOUT_MS}: a read that fails or takes longer is pending. */
  private readOnce(recording: RunningRecording): Promise<PolledRecordingReading> {
    const controller = new AbortController();
    recording.readAbort = controller;
    const timer = backgroundTimer(() => controller.abort(), POLLED_RECORDING_READ_TIMEOUT_MS);
    const aborted = new Promise<PolledRecordingReading>((resolve) => {
      controller.signal.addEventListener('abort', () => resolve({ state: 'pending' }), { once: true });
    });
    const read = Promise.resolve()
      .then(() => this.carrier.read(recording.ref, controller.signal))
      .catch((): PolledRecordingReading => ({ state: 'pending' }));
    return Promise.race([read, aborted]).finally(() => {
      clearTimeout(timer);
      if (recording.readAbort === controller) recording.readAbort = undefined;
    });
  }

  /** Settles a recording from a read that found its file saved or failed. */
  private settleFrom(recording: RunningRecording, reading: Exclude<PolledRecordingReading, { state: 'pending' }>): void {
    if (reading.state === 'saved') {
      this.settle(recording, {
        artifact: { recordingId: recording.ref.recordingId, durationMs: reading.durationMs, contentType: reading.contentType, source: { uri: reading.uri } },
      });
    } else {
      this.settle(recording, { error: new Error(`${this.label} reported the recording failed: ${reading.reason}`) });
    }
  }

  /** Settles a recording's handle, once, and frees its call for another recording. */
  private settle(recording: RunningRecording, outcome: { artifact: CallRecordingArtifact } | { error: Error }): void {
    if (recording.settled) return;
    recording.settled = true;
    recording.reading = false;
    recording.readRun += 1;
    for (const timer of [recording.deadline, recording.nextRead, recording.limit]) {
      if (timer !== undefined) clearTimeout(timer);
    }
    recording.readAbort?.abort();
    const { providerCallId, recordingId } = recording.ref;
    if (this.running.get(providerCallId) === recording) this.running.delete(providerCallId);
    this.finished.set(this.finishedKey(providerCallId, recordingId), recording.handle);
    if (this.finished.size > FINISHED_RECORDINGS_KEPT) this.finished.delete(this.finished.keys().next().value!);
    if ('artifact' in outcome) recording.resolve(outcome.artifact);
    else recording.reject(outcome.error);
  }

  /** The error of a recording not saved within the save wait. */
  private notSaved(): Error {
    return new Error(`The ${this.label} recording was not saved in time`);
  }

  /** The key of a finished recording: its call and its id. */
  private finishedKey(providerCallId: string, recordingId: string): string {
    return `${providerCallId}\u0000${recordingId}`;
  }
}
