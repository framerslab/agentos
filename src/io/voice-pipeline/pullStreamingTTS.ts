import { EventEmitter } from 'node:events';
import { readWavPcm } from '../hearing/pieces/wav.js';
import {
  copyAudioIdentity, sameVoiceGeneration, type AudioIdentity, type EncodedAudioChunk, type IStreamingTTS,
  type StreamingTTSConfig, type StreamingTTSSession, type StreamingTTSUsageEvent,
} from './types.js';

/** Call-profile synthesis session with awaited token admission and audio delivery. */
export interface PullStreamingTTSSession extends StreamingTTSSession {
  setAudioSink(sink: (chunk: EncodedAudioChunk) => Promise<void>): void;
  writeTokens(tokens: string): Promise<void>;
}

/** Synthesis provider with a pull-contract session. */
export interface PullStreamingTTSProvider extends IStreamingTTS {
  startSession(config?: StreamingTTSConfig): Promise<PullStreamingTTSSession>;
}

/** Adapts one streaming synthesis request to bounded PCM16 playback and identity-bound usage. */
export function pullStreamingTTS(provider: IStreamingTTS, defaults: Pick<StreamingTTSConfig, 'voice' | 'format'> = {}): PullStreamingTTSProvider {
  return {
    providerId: provider.providerId,
    async startSession(config) {
      if (!config?.call?.requestId) throw new Error('scoped synthesis identity required');
      if ((config.format ?? defaults.format ?? 'pcm') !== 'pcm') throw new Error('scoped synthesis requires PCM');
      const call = { ...copyAudioIdentity(config.call), requestId: config.call.requestId };
      const native = await provider.startSession({ ...defaults, ...config, call, format: 'pcm' });
      return new PullSynthesis(native, provider.providerId, call, config.sampleRate ?? 16000);
    },
  };
}

const MAX_BUFFERED_SAMPLES_SECONDS = 2;
const MAX_TEXT_CHARACTERS = 65_536;

class PullSynthesis extends EventEmitter implements PullStreamingTTSSession {
  private sink?: (chunk: EncodedAudioChunk) => Promise<void>;
  private output = Promise.resolve();
  private buffered = 0;
  private acceptedCharacters = 0;
  private acceptingCharacters = 0;
  private generatedSamples = 0;
  private status: StreamingTTSUsageEvent['status'] = 'running';
  private closed = false;
  private failure?: Error;

  constructor(private readonly native: StreamingTTSSession, private readonly providerId: string,
    private readonly call: AudioIdentity & { requestId: string }, private sampleRate: number) {
    super();
    if (native.setAudioSink && native.writeTokens) native.setAudioSink((chunk) => this.admit(chunk));
    else native.on('audio', this.onAudio);
    native.on('warning', this.onWarning);
    native.on('error', this.onError);
    native.on('close', this.onClose);
  }

  setAudioSink(sink: (chunk: EncodedAudioChunk) => Promise<void>): void { this.sink = sink; }

  pushTokens(tokens: string): void { void this.writeTokens(tokens).catch(() => {}); }

  async writeTokens(tokens: string): Promise<void> {
    this.check();
    if (!this.sink) throw new Error('synthesis audio sink required');
    if (this.acceptedCharacters + this.acceptingCharacters + tokens.length > MAX_TEXT_CHARACTERS) throw new Error('synthesis text bound');
    this.acceptingCharacters += tokens.length;
    try {
      if (this.native.setAudioSink && this.native.writeTokens) await this.native.writeTokens(tokens);
      else this.native.pushTokens(tokens);
      this.acceptedCharacters += tokens.length;
    } catch { this.fail(); }
    finally { this.acceptingCharacters -= tokens.length; }
    await this.output;
    this.check();
  }

  async flush(): Promise<void> {
    if (this.status === 'completed') return;
    this.check();
    try { await this.native.flush(); await this.output; }
    catch { this.fail(); }
    this.check();
    this.finish('completed');
    this.emit('flush_complete');
  }

  cancel(): void {
    if (this.status !== 'running') return;
    this.finish('cancelled');
    this.native.cancel();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.finish('cancelled');
    this.native.off('audio', this.onAudio);
    this.native.off('warning', this.onWarning);
    this.native.off('error', this.onError);
    this.native.off('close', this.onClose);
    this.native.on('error', () => {});
    this.native.close();
    this.emit('close');
  }

  private readonly onAudio = (chunk: EncodedAudioChunk): void => { void this.admit(chunk).catch(() => this.fail()); };
  private readonly onWarning = (): void => { if (this.status === 'running') this.emit('warning', new Error('synthesis warning')); };
  private readonly onError = (): void => { this.fail(); };
  private readonly onClose = (): void => { this.fail(); };

  private async admit(chunk: EncodedAudioChunk): Promise<void> {
    if (this.status !== 'running') return;
    if ((chunk.scopeId !== undefined && chunk.scopeId !== this.call.scopeId) || (chunk.callId !== undefined && chunk.callId !== this.call.callId) ||
      (chunk.generation !== undefined && !sameVoiceGeneration(chunk.generation, this.call.generation))) {
      throw new Error('foreign synthesis audio');
    }
    if (chunk.format !== 'pcm' || chunk.audio.byteLength > 768000) throw new Error('invalid synthesis audio');
    let { audio, sampleRate } = chunk;
    if (chunk.container === 'wav') {
      const wav = readWavPcm(audio);
      if (wav.channels !== 1) throw new Error('synthesis requires mono audio');
      sampleRate = wav.sampleRate;
      const samples = wav.samples[0]!;
      audio = Buffer.alloc(samples.length * 2);
      for (let index = 0; index < samples.length; index++) {
        audio.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[index]! * 32768))), index * 2);
      }
    } else if (chunk.container && chunk.container !== 'raw') throw new Error('invalid synthesis audio');
    const samples = audio.byteLength / 2;
    if (!Number.isSafeInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000 || !Number.isSafeInteger(samples) || !samples ||
      (this.generatedSamples && sampleRate !== this.sampleRate)) throw new Error('invalid synthesis audio');
    this.sampleRate = sampleRate;
    this.generatedSamples += samples;
    if (this.buffered + samples > MAX_BUFFERED_SAMPLES_SECONDS * sampleRate) throw new Error('synthesis audio queue bound');
    const sink = this.sink;
    if (!sink) throw new Error('synthesis audio sink required');
    this.buffered += samples;
    const next = this.output.then(async () => {
      if (this.status !== 'running') return;
      await sink({ ...chunk, ...this.call, audio, sampleRate, container: 'raw', durationMs: samples * 1000 / sampleRate });
    });
    this.output = next.catch(() => this.fail()).finally(() => { this.buffered -= samples; });
    await next;
  }

  private check(): void {
    if (this.failure) throw this.failure;
    if (this.closed || this.status !== 'running') throw new Error('synthesis closed');
  }

  private fail(): void {
    if (this.status !== 'running') return;
    this.failure = new Error('synthesis failed');
    this.finish('failed');
    this.native.cancel();
    if (this.listenerCount('error')) this.emit('error', this.failure);
  }

  private finish(status: Exclude<StreamingTTSUsageEvent['status'], 'running'>): void {
    if (this.status !== 'running') return;
    this.status = status;
    const event: StreamingTTSUsageEvent = { ...this.call, providerId: this.providerId, acceptedCharacters: this.acceptedCharacters,
      generatedSamples: this.generatedSamples, sampleRate: this.sampleRate, status, final: true };
    this.emit('usage', event);
  }
}
