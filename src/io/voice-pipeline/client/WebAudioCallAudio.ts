/// <reference lib="dom" />
/**
 * @module voice-pipeline/client/WebAudioCallAudio
 *
 * A page's microphone and speaker for a call client, on the Web Audio API: the stream heard through
 * `AudioWorkletCapture` (its worklet module served by the page), converted to the call's rate and to PCM16; the agent's
 * chunks converted to the context's rate and scheduled one after another as buffer sources, each reported played when
 * its source has ended, and dropped at once by a clear.
 *
 * The context must be running for anything to play: a page resumes it in a user gesture (a click on its call button)
 * before it connects. While it is suspended no chunk ends, so none is reported played, and the call's playback waits
 * run out rather than count audio nobody heard.
 */
import { AudioWorkletCapture } from '../../hearing/AudioWorkletCapture.js';
import { LinearResampler, floatToPcm16, pcm16ToFloat, resampleBlock } from './resample.js';
import type { VoiceCallAudio, VoiceCallAudioChunk } from './VoiceCallClient.js';

/** Options of {@link WebAudioCallAudio}. */
export interface WebAudioCallAudioOptions {
  /** The page's audio context; the page resumes it in a user gesture before the call connects. */
  context: AudioContext;
  /** The audio to send: a microphone's stream, or a mix the page made. */
  stream: MediaStream;
  /** Where the page serves `capture-worklet.js`, the module beside `AudioWorkletCapture` in the package's `dist`. */
  captureModuleUrl: string;
  /**
   * Samples per captured block at the context's rate, as `AudioWorkletCapture` takes it.
   * @defaultValue 2048
   */
  blockSize?: number;
}

/** One scheduled chunk: its key, its source, when it ends on the context's clock, and how it settles. */
interface ScheduledChunk {
  key: string;
  source: AudioBufferSourceNode;
  end: number;
  settle(played: boolean): void;
}

/** The Web Audio microphone and speaker of a `VoiceCallClient`. */
export class WebAudioCallAudio implements VoiceCallAudio {
  private capture: AudioWorkletCapture | undefined;
  private readonly scheduled = new Set<ScheduledChunk>();
  /** When the last scheduled chunk ends, on the context's clock. */
  private nextStart = 0;

  constructor(private readonly options: WebAudioCallAudioOptions) {}

  /**
   * Starts hearing the stream: each captured block converted to `sampleRate` and to PCM16, and handed to `onFrame`.
   * A started capture is left as it is.
   */
  async startCapture(sampleRate: number, onFrame: (pcm: Int16Array) => void): Promise<void> {
    if (this.capture) return;
    const capture = new AudioWorkletCapture({
      context: this.options.context,
      stream: this.options.stream,
      moduleUrl: this.options.captureModuleUrl,
      blockSize: this.options.blockSize,
    });
    let resampler: LinearResampler | undefined;
    capture.onBlock((samples, rate) => {
      if (!resampler || resampler.inputRate !== rate) resampler = new LinearResampler(rate, sampleRate);
      const converted = resampler.push(samples);
      if (converted.length > 0) onFrame(floatToPcm16(converted));
    });
    this.capture = capture;
    try {
      await capture.start();
    } catch (error) {
      if (this.capture === capture) this.capture = undefined;
      capture.stop();
      throw error;
    }
  }

  /** Stops hearing the stream; nothing captured after it is handed on. */
  stopCapture(): void {
    this.capture?.stop();
    this.capture = undefined;
  }

  /**
   * Schedules the chunk after the chunks already scheduled; resolves `true` once its source has ended, `false` when a
   * clear of its key drops it first.
   */
  play(chunk: VoiceCallAudioChunk): Promise<boolean> {
    const { context } = this.options;
    // The whole chunk at the context's rate, its duration kept, so a run of chunks plays for as long as it was sent.
    const samples = resampleBlock(pcm16ToFloat(chunk.pcm), chunk.sampleRate, context.sampleRate);
    if (samples.length === 0) return Promise.resolve(true);
    const buffer = context.createBuffer(1, samples.length, context.sampleRate);
    buffer.getChannelData(0).set(samples);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const start = Math.max(context.currentTime, this.nextStart);
    const end = start + buffer.duration;
    this.nextStart = end;
    return new Promise<boolean>((resolve) => {
      const entry: ScheduledChunk = {
        key: chunk.key,
        source,
        end,
        settle: (played) => {
          if (!this.scheduled.delete(entry)) return;
          source.onended = null;
          if (!played) {
            try { source.stop(); } catch { /* A source that has not started, or has ended, has nothing to stop. */ }
          }
          source.disconnect();
          resolve(played);
        },
      };
      source.onended = () => entry.settle(true);
      this.scheduled.add(entry);
      source.start(start);
    });
  }

  /** Drops every scheduled chunk of `key`, playing or waiting; each resolves `false`. */
  clear(key: string): void {
    for (const entry of [...this.scheduled]) if (entry.key === key) entry.settle(false);
    let last = 0;
    for (const entry of this.scheduled) last = Math.max(last, entry.end);
    this.nextStart = last;
  }

  /** Stops the capture and drops every scheduled chunk. */
  close(): void {
    this.stopCapture();
    for (const entry of [...this.scheduled]) entry.settle(false);
    this.nextStart = 0;
  }
}
