import { EventEmitter } from 'node:events';
import {
  copyAudioIdentity, sameVoiceGeneration,
  type AudioFrame, type AudioIdentity, type IStreamingSTT, type ScopedAudioFrame,
  type ScopedStreamingSTTSession, type StreamingSTTConfig, type StreamingSTTSession, type StreamingSTTUsageEvent, type TranscriptEvent,
} from './types.js';

/** Recognition provider whose sessions expose the scoped input contract. */
export interface ScopedStreamingSTTProvider extends IStreamingSTT {
  startSession(config?: StreamingSTTConfig): Promise<ScopedStreamingSTTSession>;
}

interface ScopedStreamingSTTOptions extends Pick<StreamingSTTConfig, 'language' | 'providerOptions'> {
  /** Identifies a native stream deliberately stopped by an external generation fence. */
  isRetired?(native: StreamingSTTSession): boolean;
}

/** Opens one recognition stream per input identity and discards results from replaced streams. */
export function scopeStreamingSTT(provider: IStreamingSTT, { isRetired, ...options }: ScopedStreamingSTTOptions = {}): ScopedStreamingSTTProvider {
  return {
    providerId: provider.providerId,
    get isStreaming() { return provider.isStreaming; },
    async startSession(config) {
      if (!config?.call) throw new Error('scoped recognition identity required');
      const identity = copyAudioIdentity(config.call);
      const session = new ScopedRecognition((call) => provider.startSession({ ...options, ...config, call }), identity, isRetired);
      await session.reset(identity);
      return session;
    },
  };
}

function matches(a: AudioIdentity, b: AudioIdentity): boolean {
  return a.scopeId === b.scopeId && a.callId === b.callId && a.turnId === b.turnId && sameVoiceGeneration(a.generation, b.generation);
}

class ScopedRecognition extends EventEmitter implements ScopedStreamingSTTSession {
  private active?: { native: StreamingSTTSession; identity: AudioIdentity; detach(): void; ended: boolean };
  private transition = Promise.resolve();
  private closed = false;

  constructor(private readonly open: (identity: AudioIdentity) => Promise<StreamingSTTSession>, private readonly initial: AudioIdentity,
    private readonly isRetired: (native: StreamingSTTSession) => boolean = () => false) {
    super();
  }

  get inputEnded(): boolean {
    const native = this.active?.native;
    return !!native && (this.isRetired(native) || native.inputEnded === true);
  }

  async reset(next: AudioIdentity): Promise<void> {
    const identity = copyAudioIdentity(next);
    if (identity.scopeId !== this.initial.scopeId || identity.callId !== this.initial.callId) throw new Error('foreign recognition identity');
    const work = this.transition.then(async () => {
      if (this.closed) throw new Error('recognition closed');
      const previous = this.active;
      if (previous && matches(previous.identity, identity) && !this.inputEnded && !previous.ended) return;
      this.active = undefined;
      if (previous) {
        previous.detach();
        try { if (!previous.ended && !previous.native.inputEnded) await previous.native.flush(); }
        finally { previous.native.close(); }
      }
      if (this.closed) throw new Error('recognition closed');
      const native = await this.open(identity);
      if (this.closed) { native.close(); throw new Error('recognition closed'); }
      this.attach(native, identity);
    });
    this.transition = work.catch(() => {});
    await work;
  }

  private attach(native: StreamingSTTSession, identity: AudioIdentity): void {
    const transcript = (event: TranscriptEvent & Partial<AudioIdentity>): void => {
      if (this.active !== entry || this.isRetired(native) || (event.scopeId !== undefined && event.scopeId !== identity.scopeId) ||
        (event.callId !== undefined && event.callId !== identity.callId) || (event.turnId !== undefined && event.turnId !== identity.turnId) ||
        (event.generation !== undefined && !sameVoiceGeneration(event.generation, identity.generation))) return;
      this.emit('transcript', { ...event, ...identity });
    };
    const error = () => { if (this.active === entry && !this.isRetired(native) && this.listenerCount('error')) this.emit('error', new Error('recognition failed')); };
    const close = () => {
      if (this.active !== entry || entry.ended) return;
      entry.ended = true;
      if (!this.isRetired(native)) this.emit('close');
    };
    const forward = new Map(['speech_start', 'speech_end', 'stt:gap'].map((name) => [name, (...args: unknown[]) => {
      if (this.active === entry && !this.isRetired(native)) this.emit(name, ...args);
    }] as const));
    const entry = { native, identity, ended: false, detach: () => {
      native.off('transcript', transcript);
      native.off('error', error);
      native.off('close', close);
      for (const [name, listener] of forward) native.off(name, listener);
      native.on('error', () => {});
    } };
    this.active = entry;
    native.on('transcript', transcript);
    native.on('error', error);
    native.on('close', close);
    // A replaced stream can report its last metered work as its socket closes.
    const usage = (event: StreamingSTTUsageEvent) => this.emit('usage', event);
    native.on('usage', usage);
    native.once('close', () => native.off('usage', usage));
    for (const [name, listener] of forward) native.on(name, listener);
  }

  async pushAudioScoped(frame: ScopedAudioFrame): Promise<void> {
    await this.transition;
    const active = this.active;
    if (!active || !matches(frame, active.identity)) throw new Error('stale scoped audio');
    if (this.isRetired(active.native)) return;
    if (active.ended) throw new Error('stale scoped audio');
    active.native.pushAudio(frame);
  }

  pushAudio(frame: AudioFrame): void {
    const active = this.active;
    if (!active) throw new Error('recognition unavailable');
    if (this.isRetired(active.native)) return;
    if (active.ended) throw new Error('recognition unavailable');
    active.native.pushAudio(frame);
  }

  async flush(): Promise<void> {
    await this.transition;
    if (this.active && !this.active.ended) await this.active.native.flush();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const active = this.active;
    this.active = undefined;
    active?.detach();
    active?.native.close();
    if (!active?.ended) this.emit('close');
  }
}
