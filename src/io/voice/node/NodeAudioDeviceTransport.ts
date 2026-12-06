/**
 * @module voice/node/NodeAudioDeviceTransport
 *
 * A voice session's transport on the machine's own microphone and speaker, through a {@link NodeAudioBackend}: what
 * the microphone hears goes to the session as 16 kHz mono frames, and the agent's PCM chunks go to the speaker.
 *
 * The transport keeps the agent's audio in its own queue and writes it to the backend a little at a time, at most
 * `leadMs` ahead of the speaker, so a barge-in acts on what has not been written: `cancel` drops the queue and stops
 * the speaker; `pause` stops writing (what was written, at most `leadMs`, plays out) and `resume` writes again.
 * `waitForPlayout()` resolves once the queue is empty and the backend has drained, which keeps the session `speaking`
 * until the user has heard the reply.
 */
import { EventEmitter } from 'node:events';
import { inspectPcm16 } from '../../voice-pipeline/audioFormat.js';
import type { AudioFrame, EncodedAudioChunk, IStreamTransport, ServerTextMessage } from '../../voice-pipeline/types.js';
import type { WakeWordDetection, WakeWordProvider } from '../../speech/types.js';
import type { NodeAudioBackend } from './backends.js';

/** Options of {@link NodeAudioDeviceTransport}. */
export interface NodeAudioDeviceTransportOptions {
  /**
   * The rate the microphone's frames reach the session at.
   * @defaultValue 16000
   */
  sampleRate?: number;
  /**
   * How far ahead of the speaker the transport writes the agent's audio, in milliseconds: the most of a reply that
   * still plays after a pause.
   * @defaultValue 200
   */
  leadMs?: number;
  /**
   * A wake word: while it is armed (from the start, and after each `armWake()`), the microphone's frames go to the
   * provider alone, never to the session, until it detects its word or `disarmWake()` opens the microphone; the
   * transport emits `'wake'` on a detection and hands the session the frames that follow.
   */
  wake?: WakeWordProvider;
  /**
   * The most of the agent's audio the transport holds unwritten, in milliseconds: past it, `sendAudio()` waits for the
   * speaker to take some, so synthesis faster than playback does not grow the queue without bound.
   * @defaultValue 10000
   */
  maxQueuedMs?: number;
}

/** A block of the agent's audio waiting to be written. */
interface QueuedAudio { pcm: Int16Array; sampleRate: number }

let nextId = 0;

/** The most frames waiting for the wake word's detector, about a second at the default frame size. */
const MAX_WAKE_BACKLOG = 50;

/**
 * The machine's microphone and speaker as a voice session's transport.
 *
 * | Event | Payload | When |
 * |---|---|---|
 * | `'audio'` | `AudioFrame` | A frame from the microphone, 16 kHz mono by default, timed from the moment capture started; none while a wake word is armed. |
 * | `'wake'` | `WakeWordDetection` | The armed wake word was heard; frames reach the session from the next one. |
 * | `'control'` | `ServerTextMessage` | A message of the session's for its user (its state, a transcript), for a program to show. |
 * | `'error'` | `Error` | The backend failed. |
 * | `'close'` | none | The transport closed. |
 */
export class NodeAudioDeviceTransport extends EventEmitter implements IStreamTransport {
  readonly id = `node-audio-${++nextId}`;
  readonly playbackFormat = 'pcm' as const;
  private current: 'connecting' | 'open' | 'closing' | 'closed' = 'connecting';
  private readonly sampleRate: number;
  private readonly leadMs: number;
  private readonly queue: QueuedAudio[] = [];
  private paused = false;
  /** When what the transport has written ends on the wall clock, in milliseconds. */
  private writtenEnd = 0;
  private pumpTimer: ReturnType<typeof setTimeout> | undefined;
  private writing = false;
  /** Advanced by each cancel, so a write that was in flight when it came is the last of the cancelled reply. */
  private epoch = 0;
  /** The backend write in flight, which a cancel waits for before it stops the speaker. */
  private inflight: Promise<void> | undefined;
  /** Cancels still stopping the speaker; while any is, nothing is written: a chunk of the next reply waits for the stops. */
  private clearing = 0;
  private capturedSamples = 0;
  /** When the microphone started, as a Unix epoch millisecond time: frame times are counted from it. */
  private captureOrigin = 0;
  private readonly maxQueuedMs: number;
  /** A write that failed while a playout wait was due: the wait rejects with it. */
  private playoutError: Error | undefined;
  private readonly idle = new Set<() => void>();
  private readonly wake?: WakeWordProvider;
  private armed: boolean;
  /** The wake word's detections, one at a time, in the order the frames came. */
  private detecting: Promise<void> = Promise.resolve();
  /** Frames on the detection chain not yet settled: while any is, a new frame queues behind them, so none overtakes. */
  private backlog = 0;
  /** Advanced by each `disarmWake()`: a frame queued for the detector before it is dropped, whatever its detection says. */
  private wakeEpoch = 0;

  constructor(private readonly backend: NodeAudioBackend, options: NodeAudioDeviceTransportOptions = {}) {
    super();
    this.sampleRate = options.sampleRate ?? 16_000;
    this.leadMs = Math.max(20, options.leadMs ?? 200);
    this.maxQueuedMs = Math.max(this.leadMs, options.maxQueuedMs ?? 10_000);
    this.wake = options.wake;
    this.armed = options.wake !== undefined;
  }

  /** Whether the wake word is armed: the session hears nothing until it is detected. */
  get wakeArmed(): boolean { return this.armed; }

  /** Arms the wake word again: the session hears nothing until it is next detected. A transport without one ignores it. */
  armWake(): void {
    if (!this.wake || this.armed) return;
    this.wake.reset?.();
    this.armed = true;
  }

  /**
   * Opens the microphone without the wake word, as a turn opened by hand does: the frames that follow reach the session
   * at once, and the frames still waiting for the detector, heard before, are dropped. `armWake()` arms the word again.
   * A transport without one, or whose word is not armed, ignores it.
   */
  disarmWake(): void {
    if (!this.wake || !this.armed) return;
    this.armed = false;
    // The frames on the chain were heard before the turn opened; the next frames do not wait behind a slow detector.
    this.wakeEpoch += 1;
    this.backlog = 0;
    this.detecting = Promise.resolve();
  }

  /** Where the transport is: opening, open, closing or closed. */
  get state(): 'connecting' | 'open' | 'closing' | 'closed' { return this.current; }

  /** Starts the microphone; the transport is open once it has. */
  async open(): Promise<void> {
    if (this.current !== 'connecting') return;
    this.captureOrigin = Date.now();
    await this.backend.startCapture((pcm) => this.heard(pcm), {
      sampleRate: this.sampleRate,
      // The microphone is lost: the session is told and the transport closes, so the session ends rather than listen to nothing.
      onError: (error) => { this.fail(error); this.close(); },
    });
    if (this.current === 'connecting') this.current = 'open';
  }

  /** Queues a PCM16 chunk (raw or WAV) for the speaker. */
  async sendAudio(chunk: EncodedAudioChunk): Promise<void> {
    if (this.current !== 'open') throw new Error('NodeAudioDeviceTransport: not open');
    const view = inspectPcm16(chunk);
    const pcm = new Int16Array(view.samples);
    for (let i = 0; i < pcm.length; i += 1) pcm[i] = view.pcm.readInt16LE(i * 2);
    this.queue.push({ pcm, sampleRate: view.sampleRate });
    this.pump();
    // Backpressure: while more than maxQueuedMs waits unwritten, the caller waits for the speaker to take some.
    while (this.current === 'open' && this.queuedMs() > this.maxQueuedMs) {
      await new Promise<void>((resolve) => { this.idle.add(resolve); });
      // wake() lets each waiter go once and forgets it, so a finished wait holds nothing.
    }
  }

  /** The agent's audio waiting to be written, in milliseconds. */
  private queuedMs(): number {
    return this.queue.reduce((sum, block) => sum + (block.pcm.length * 1000) / block.sampleRate, 0);
  }

  /** A barge-in acts on the speaker; any other message is emitted as `'control'` for the program to show. */
  async sendControl(message: ServerTextMessage): Promise<void> {
    if (message.type === 'barge_in') {
      const action = message.action.type;
      if (action === 'cancel') await this.clear();
      else if (action === 'pause') this.paused = true;
      else if (action === 'resume') { this.paused = false; this.pump(); }
      return;
    }
    this.emit('control', message);
  }

  /**
   * Resolves once every queued chunk has been written and the backend has drained, or when `signal` aborts. Rejects
   * when a write to the speaker failed, since what of the reply played is then not known.
   */
  async waitForPlayout(signal?: AbortSignal): Promise<void> {
    while (!signal?.aborted && this.current === 'open') {
      const failed = this.playoutError;
      if (failed) { this.playoutError = undefined; throw failed; }
      if (this.queue.length === 0 && !this.writing) {
        await this.backend.drain(signal);
        if (this.queue.length === 0 && !this.writing) return;
        continue;
      }
      await new Promise<void>((resolve) => {
        const done = (): void => { this.idle.delete(done); signal?.removeEventListener('abort', done); resolve(); };
        this.idle.add(done);
        signal?.addEventListener('abort', done, { once: true });
      });
    }
  }

  /** Stops the microphone and the speaker and frees the devices. */
  close(): void {
    if (this.current === 'closing' || this.current === 'closed') return;
    this.current = 'closing';
    this.queue.length = 0;
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    this.epoch += 1;
    this.wakeWaits();
    // A write in flight lands first, so the release frees whatever it opened.
    const inflight = this.inflight?.catch(() => {}) ?? Promise.resolve();
    void inflight.then(() => this.backend.release()).catch((error: unknown) => this.fail(error)).finally(() => {
      this.current = 'closed';
      this.emit('close');
    });
  }

  /** Drops the queue and stops the speaker. */
  private async clear(): Promise<void> {
    this.epoch += 1;
    // A failure of the cut reply is not the next reply's.
    this.playoutError = undefined;
    this.clearing += 1;
    this.queue.length = 0;
    this.paused = false;
    if (this.pumpTimer) { clearTimeout(this.pumpTimer); this.pumpTimer = undefined; }
    // A write still in flight lands first, so the speaker's stop drops it with the rest.
    await this.inflight?.catch(() => {});
    this.writtenEnd = 0;
    try { await this.backend.stopPlayback(); } catch (error) { this.fail(error); }
    this.clearing -= 1;
    this.wakeWaits();
    // A chunk of the next reply that came while the speaker stopped is written once every stop has finished.
    if (this.clearing === 0) this.pump();
  }

  /** Writes queued audio up to `leadMs` ahead of the speaker, then comes back when there is room for more. */
  private pump(): void {
    if (this.writing || this.clearing > 0 || this.current !== 'open') return;
    if (this.pumpTimer) { clearTimeout(this.pumpTimer); this.pumpTimer = undefined; }
    this.writing = true;
    const epoch = this.epoch;
    void (async () => {
      try {
        while (!this.paused && this.queue.length > 0 && this.current === 'open' && epoch === this.epoch) {
          const now = Date.now();
          const ahead = Math.max(0, this.writtenEnd - now);
          if (ahead >= this.leadMs) {
            this.pumpTimer = setTimeout(() => { this.pumpTimer = undefined; this.pump(); }, Math.max(5, ahead - this.leadMs / 2));
            return;
          }
          const head = this.queue[0]!;
          const room = Math.max(1, Math.floor(((this.leadMs - ahead) * head.sampleRate) / 1000));
          const piece = head.pcm.subarray(0, Math.min(room, head.pcm.length));
          if (piece.length === head.pcm.length) this.queue.shift(); else head.pcm = head.pcm.subarray(piece.length);
          const write = this.backend.play(piece, head.sampleRate);
          this.inflight = write;
          try { await write; } finally { if (this.inflight === write) this.inflight = undefined; }
          if (epoch !== this.epoch) return;
          this.writtenEnd = Math.max(this.writtenEnd, Date.now()) + (piece.length * 1000) / head.sampleRate;
        }
      } catch (error) {
        // A write of a reply a cancel has already cut is nobody's failure: the next reply's queue and wait stay as they are.
        if (epoch === this.epoch) {
          // A failed write loses the rest of the reply: the queue is dropped and the playout wait is told.
          this.queue.length = 0;
          this.playoutError = new Error('NodeAudioDeviceTransport: a write to the speaker failed');
          this.fail(error);
        }
      } finally {
        this.writing = false;
        this.wakeWaits();
      }
    })();
  }

  /** A microphone frame, as the session takes it. */
  private heard(pcm: Int16Array): void {
    if (this.current !== 'open' || pcm.length === 0) return;
    const samples = Float32Array.from(pcm, (s) => s / 0x8000);
    const frame: AudioFrame = { samples, sampleRate: this.sampleRate, timestamp: this.captureOrigin + (this.capturedSamples * 1000) / this.sampleRate };
    this.capturedSamples += pcm.length;
    if ((!this.armed && this.backlog === 0) || !this.wake) { this.emit('audio', frame); return; }
    // A detector slower than the microphone would hold frames without bound: past MAX_WAKE_BACKLOG, a frame heard
    // before the word is dropped, as the word's own frames are.
    if (this.armed && this.backlog >= MAX_WAKE_BACKLOG) return;
    const wake = this.wake;
    const epoch = this.wakeEpoch;
    this.backlog += 1;
    // Frames are listened to one at a time, and a frame that comes while earlier ones wait goes behind them, so no
    // frame overtakes another on its way to the session. A frame queued before a `disarmWake()` is dropped.
    this.detecting = this.detecting.then(async () => {
      try {
        if (this.current !== 'open' || epoch !== this.wakeEpoch) return;
        if (!this.armed) { this.emit('audio', frame); return; }
        let detection: WakeWordDetection | null;
        try { detection = await wake.detect(samples, this.sampleRate); } catch (error) { if (epoch === this.wakeEpoch) this.fail(error); return; }
        if (detection && epoch === this.wakeEpoch && this.armed && this.current === 'open') {
          this.armed = false;
          this.emit('wake', detection);
        }
      } finally { if (epoch === this.wakeEpoch) this.backlog -= 1; }
    });
  }

  /** Lets every waiter look again, once: each is forgotten as it is let go. */
  private wakeWaits(): void {
    const waiters = [...this.idle];
    this.idle.clear();
    for (const resolve of waiters) resolve();
  }

  /** Reports a backend failure, with no audio or text in it, to whoever listens; with no listener yet it is not thrown. */
  private fail(error: unknown): void {
    if (this.listenerCount('error') === 0) return;
    this.emit('error', new Error(`NodeAudioDeviceTransport: the audio backend failed${error instanceof Error ? `: ${error.message}` : ''}`));
  }
}
