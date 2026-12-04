import { VoiceEventEmitter } from '../voice-pipeline/VoiceEventEmitter.js';
import type { EndpointAgentContext, IEndpointDetector, TranscriptEvent, TurnCompleteEvent, VadEvent } from '../voice-pipeline/types.js';

/** Holds final transcripts for explicit commit, or delegates automatic endpoint detection. */
export class ManualEndpointDetector extends VoiceEventEmitter implements IEndpointDetector {
  private finals = new Map<string | number, TranscriptEvent>();
  private sequence = 0;
  private characters = 0;
  private start?: number;
  private ended?: number;
  private lastEdge?: VadEvent;

  /** Optionally follows a transcriber's end-of-speech edge or a configured detector. */
  constructor(private detection: 'manual' | 'stt' | IEndpointDetector = 'manual') {
    super();
    this.attach();
  }

  private attach(): void {
    const detection = this.detection;
    if (typeof detection !== 'string') {
      detection.on('turn_complete', (turn: TurnCompleteEvent) => {
        if (this.detection !== detection) return;
        const transcript = turn.transcript || this.transcript();
        this.resetPending();
        if (transcript) this.emit('turn_complete', { ...turn, transcript });
      });
      detection.on('error', (error: Error) => {
        if (this.detection === detection) this.emit('error', error);
      });
    }
  }

  /** Switches a failed automatic detector to a replacement with the current turn's finalized input. */
  useFallback(fallback: IEndpointDetector): void {
    if (this.detection === fallback) return;
    const previous = this.detection;
    this.detection = fallback;
    if (typeof previous !== 'string') previous.reset();
    this.attach();
    for (const result of this.finals.values()) fallback.pushTranscript(result);
    if (this.lastEdge) fallback.pushVadEvent(this.lastEdge);
  }

  /** The underlying automatic detector's mode, when supplied. */
  get mode(): IEndpointDetector['mode'] {
    return typeof this.detection === 'string' ? 'heuristic' : this.detection.mode;
  }

  /** Tracks speech timing and forwards the event to the configured detector. */
  pushVadEvent(event: VadEvent): void {
    if (event.type !== 'silence') this.lastEdge = event;
    if (event.type === 'speech_start') {
      this.start ??= event.timestamp;
      this.ended = undefined;
    }
    if (typeof this.detection !== 'string') {
      this.detection.pushVadEvent(event);
    } else if (this.detection === 'stt' && event.type === 'speech_end' && event.source === 'stt') {
      this.ended = event.timestamp;
      if (!event.itemId || this.finals.has(event.itemId)) this.complete('silence_timeout');
    }
  }

  /** Tracks finalized recognition for manual commit. */
  pushTranscript(event: TranscriptEvent): void {
    const key = event.itemId ?? this.sequence++;
    if (event.isFinal && event.text.trim()) {
      const length = this.characters - (this.finals.get(key)?.text.length ?? 0) + event.text.length;
      if (length <= 16384 && (this.finals.size < 256 || this.finals.has(key))) {
        this.characters = length;
        this.finals.set(key, event);
      }
    }
    if (typeof this.detection !== 'string') {
      this.detection.pushTranscript(event);
    } else if (this.detection === 'stt' && this.ended !== undefined && event.isFinal) {
      this.complete('silence_timeout');
    }
  }

  /** Clears pending recognition and resets the automatic detector. */
  reset(scope?: 'turn' | 'session'): void {
    this.resetPending();
    if (typeof this.detection !== 'string') this.detection.reset(scope);
  }

  /** Commits a turn when at least one final transcript contains words. */
  commit(): void {
    this.complete('manual');
  }

  /** Forwards floor changes to the automatic detector. */
  setAgentContext(context: EndpointAgentContext): void {
    if (typeof this.detection !== 'string') this.detection.setAgentContext?.(context);
  }

  /** Uses the automatic detector's backchannel classifier, when supplied. */
  isBackchannel(text: string): boolean {
    return typeof this.detection !== 'string' && (this.detection.isBackchannel?.(text) ?? false);
  }

  private transcript(): string {
    return Array.from(this.finals.values(), ({ text }) => text.trim()).join(' ');
  }

  private complete(reason: TurnCompleteEvent['reason']): void {
    const transcript = this.transcript();
    if (!transcript) return;
    const now = this.ended ?? Date.now();
    const durationMs = Math.max(0, now - (this.start ?? now));
    const confidence = Array.from(this.finals.values()).at(-1)?.confidence ?? 0;
    this.reset();
    this.emit('turn_complete', { transcript, confidence, durationMs, reason });
  }

  private resetPending(): void {
    this.finals.clear();
    this.characters = 0;
    this.start = undefined;
    this.ended = undefined;
    this.lastEdge = undefined;
  }
}
