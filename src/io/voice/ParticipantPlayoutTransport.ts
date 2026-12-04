import { randomUUID } from 'node:crypto';
import { LiveKitStreamTransport, type LiveKitStreamTransportOptions } from '../voice-pipeline/LiveKitStreamTransport.js';
import type { EncodedAudioChunk, ServerTextMessage, VoiceGeneration } from '../voice-pipeline/types.js';

const MAX_PENDING_BYTES = 1_048_576;
const MAX_PENDING_CHUNKS = 64;

/** Supplies ordered acknowledgements for an unscoped session using participant playout. */
export class ParticipantPlayoutTransport extends LiveKitStreamTransport {
  private readonly callId: string;
  private readonly fence: VoiceGeneration;
  private sequence = 0;
  private pendingBytes = 0;
  private pendingChunks = 0;
  private controller = new AbortController();
  private tail: Promise<void> = Promise.resolve();
  private controlBarrier?: Promise<void>;
  private failed = false;

  /** Creates a playback identity owned by this room transport. */
  constructor(options: LiveKitStreamTransportOptions & { publisher: NonNullable<LiveKitStreamTransportOptions['publisher']> }) {
    const callId = randomUUID();
    const fence = { workerGeneration: 1, inferenceGeneration: 1, transportEpoch: 1 };
    super({ ...options, publisher: { ...options.publisher, scopeId: callId, callId, generation: () => fence } });
    this.callId = callId;
    this.fence = fence;
    this.once('close', () => this.controller.abort());
  }

  /** Backpressures the room publisher with one outstanding receipt at a time. */
  override sendAudio(chunk: EncodedAudioChunk): Promise<void> {
    if (this.state !== 'open') return Promise.reject(new Error('Room playback is closed'));
    const bytes = chunk.audio.byteLength;
    if (this.pendingChunks >= MAX_PENDING_CHUNKS || this.pendingBytes + bytes > MAX_PENDING_BYTES) {
      this.failed = true;
      return Promise.reject(new Error('Room playback queue is full'));
    }
    const generation = { ...this.fence };
    const signal = this.controller.signal;
    const sequence = ++this.sequence;
    this.pendingChunks++;
    this.pendingBytes += bytes;
    const sending = this.tail.then(async () => {
      if (signal.aborted) return;
      await super.sendAudio({ ...chunk, generation, sequence, scopeId: this.callId, callId: this.callId });
      await super.waitForPlayback(generation, sequence, signal);
    }).catch((error: unknown) => {
      if (!signal.aborted) {
        this.failed = true;
        throw error;
      }
    }).finally(() => {
      this.pendingChunks--;
      this.pendingBytes -= bytes;
    });
    this.tail = sending.catch(() => {});
    return sending;
  }

  /** Waits for the last queued packet and its acknowledgement. */
  override async waitForPlayout(signal?: AbortSignal): Promise<void> {
    await this.tail;
    if (this.failed) {
      this.failed = false;
      if (!signal?.aborted) this.markPlayoutFailed();
      throw new Error('Room playback did not finish');
    }
  }

  /** Clears pending audio and fences stale receipts before the next packet. */
  override async sendControl(message: ServerTextMessage): Promise<void> {
    const waitsForReceipt = this.playout === 'participant';
    if (message.type !== 'barge_in' || (message.action.type !== 'cancel' && !(waitsForReceipt && message.action.type === 'pause'))) {
      if (this.controlBarrier) await this.controlBarrier;
      return super.sendControl(message);
    }
    const generation = { ...this.fence };
    this.controller.abort();
    this.controller = new AbortController();
    this.failed = false;
    const beforeControl = this.controlBarrier;
    const clear = waitsForReceipt ? super.clearPlayback(generation) : super.sendControl(message);
    this.fence.inferenceGeneration++;
    const cleared = Promise.all([this.tail, clear, beforeControl]).then(async () => {
      if (waitsForReceipt) await super.sendControl(message);
    });
    const barrier = cleared.catch(() => {});
    this.controlBarrier = barrier;
    this.tail = barrier;
    try {
      await cleared;
    } finally {
      if (this.controlBarrier === barrier) this.controlBarrier = undefined;
    }
  }
}
