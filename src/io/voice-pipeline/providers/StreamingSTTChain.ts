/**
 * @module voice-pipeline/providers/StreamingSTTChain
 *
 * Fallback wrapper around several `IStreamingSTT` providers. `startSession()`
 * tries the chain's providers in order and returns the first session that
 * opens; a `CircuitBreaker` in the options skips providers that failed
 * recently, and every failed opening is recorded to it.
 *
 * The chain names each provider by its `providerId` in its breaker, its
 * dedupe and its events, and two providers with the same id, such as two
 * sizes of `MoonshineBrowserSTT` (`moonshine-browser`), by that id and their
 * place among the providers that share it, from 1 in the chain's order
 * (`moonshine-browser#1`, `moonshine-browser#2`), so they keep apart.
 * `currentProviderId` and a `ProviderPolicy` read the provider's own id.
 *
 * The chain's provider policy decides the order and whether the chain may
 * move on. Without a policy, or with `legacyProviderPolicy`, every provider is
 * tried in priority order (lower first). A `ProviderPolicy` keeps the
 * providers it permits for `'stt'`, in its own order: only `local` ones in
 * `local` mode, and only the first under `fallback: 'none'`. Every opening is
 * then authorized first, the first choice, a provider tried after an earlier
 * one failed or was unavailable, and a backup after the open session failed
 * alike, and a refused authorization opens nothing.
 *
 * With `enableMidUtteranceFailover`, a session is the chain's facade: it keeps
 * the last `ringBufferCapacityMs` of audio and, when the session in use fails,
 * or closes before a flush, opens the next provider the policy permits,
 * replays that audio and the frames pushed meanwhile, and goes on; a backup
 * that fails to open or as it takes the replay is reported and passed over for
 * the next one, and when none is left the error holds every failure of the
 * switch. A host hook that throws ends nothing: it is one console line.
 */

import { VoiceEventEmitter } from '../VoiceEventEmitter.js';
import type { IStreamingSTT, StreamingSTTSession, ScopedStreamingSTTSession, StreamingSTTConfig, AudioFrame, AudioIdentity, TranscriptEvent } from '../types.js';
import type { HealthyProvider } from '../HealthyProvider.js';
import { VoicePipelineError, AggregateVoiceError, type HealthErrorClass } from '../VoicePipelineError.js';
import type { CircuitBreaker } from '../CircuitBreaker.js';
import type { VoiceMetricsReporter, VoiceMetricEvent } from '../VoiceMetricsReporter.js';
import { AudioRingBuffer } from '../AudioRingBuffer.js';
import { TranscriptDedupe } from '../TranscriptDedupe.js';
import { authorizeProviderOpening, freezeProviderPolicy, legacyProviderPolicy, selectPolicyProviders, type ProviderSelectionPolicy } from '../ProviderPolicy.js';
import { SttConnectionAuthorizationError } from '../SttConnectionAuthorizationError.js';
import { createContentSafeConsole } from '../../../core/logging/contentSafeConsole.js';
import { isContentSafeTelemetryEnabled } from '../../../core/logging/contentSafeTelemetry.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('streaming_stt_chain');

/** Selected provider notification retained for existing hosts. */
export interface ProviderSelectedEvent {
  /** The chain that opened the session. */
  kind: 'stt' | 'tts';
  /**
   * The provider whose session opened: its `providerId`, or, when another
   * provider in the chain has the same id, that id with `#` and the
   * provider's place among them, from 1 in the chain's order
   * (`'moonshine-browser#2'`).
   */
  providerId: string;
  /** Its place among the providers tried, from 1. */
  attempt: number;
}

/** Failed provider notification; strict policies redact provider messages. */
export interface ProviderFailedEvent {
  /** The chain that tried the provider. */
  kind: 'stt' | 'tts';
  /**
   * The provider whose opening failed, or the backup that failed as it took a switch's audio, named as in
   * {@link ProviderSelectedEvent.providerId}.
   */
  providerId: string;
  /** The failure's class, as `VoicePipelineError.classifyError` reads it. */
  errorClass: HealthErrorClass;
  /** The provider's message under the legacy policy; `provider opening failed` under a strict one. */
  message: string;
}

/** Mid-session switch notification retained beside the scoped policy event. */
export interface ProviderFailoverEvent {
  /** The chain that switched. */
  kind: 'stt' | 'tts';
  /** The provider whose session failed, named as in {@link ProviderSelectedEvent.providerId}. */
  from: string;
  /** The provider that took over, named as in {@link ProviderSelectedEvent.providerId}. */
  to: string;
  /** The class of the failure that started the switch. */
  reason: HealthErrorClass;
  /** Milliseconds the switch took, with the audio of any frames dropped while it ran. */
  lostMs: number;
}

/** Explicit selection plus the existing health and replay options. */
export interface StreamingSTTChainOptions {
  /**
   * Skips providers it reports unavailable; failed openings and failed sessions are recorded to it, each provider
   * under the name the chain's events give it ({@link ProviderSelectedEvent.providerId}).
   */
  breaker?: CircuitBreaker;
  /** Receives the chain's `provider_selected`, `provider_failed`, `provider_failover` and `provider_unavailable` events. */
  metrics?: VoiceMetricsReporter;
  /** Called when a session opens. */
  onProviderSelected?: (event: ProviderSelectedEvent) => void;
  /** Called when a provider's opening fails, at startup or during a switch, or when a backup fails as it takes a switch's audio. */
  onProviderFailed?: (event: ProviderFailedEvent) => void;
  /** Called when the facade has moved to a backup during a session. */
  onProviderFailover?: (event: ProviderFailoverEvent) => void;
  /**
   * When true, the chain tracks audio in a ring buffer and re-routes to the
   * next provider the policy permits when the session in use fails. The
   * session is then the chain's facade: it forwards transcripts, speech
   * events and `'warning'` from the provider session in use (under a
   * `ProviderPolicy` a warning arrives as `Error('provider warning')`, without
   * the provider's text, and one nobody listens for is not printed), `'usage'`
   * from every provider session it attached, a failed one too, and, once a
   * backup has taken over, `'stt:gap'` (`{ lostMs, attempt }`) when frames
   * pushed during the switch were dropped past `maxPendingFrames`. Its
   * `flush()` waits for a switch in progress, and for the next one when the
   * backup fails as its switch ends, and drains the provider session in use.
   * The transcripts a provider session emits as the facade closes it,
   * such as the empty finals with which the Moonshine browser provider
   * retracts an open line's interim text, still reach the facade's listeners:
   * on a switch, before the backup's; when the facade ends, before its
   * `'close'`. A provider close after flush and before the next frame emits one
   * facade close, and so does the close of a provider session whose `inputEnded`
   * reports that the flush ended its stream, whatever frames came after the
   * flush: no backup opens and no failure is recorded. The facade's `inputEnded`
   * reports what the provider session in use reports, and keeps that after the
   * close, the provider session's or the caller's. A frame pushed while the
   * provider session in use reports it is dropped before it is checked, so an
   * empty or oversized one ends nothing. Later audio is ignored. A backup whose opening fails during
   * the switch, or that fails as it takes the replay (an `'error'` or a
   * `'close'`, or a frame it refuses), is reported through `onProviderFailed`
   * and `provider_failed` as one whose opening fails at startup is, recorded
   * as failed and closed, and the next provider takes the same audio. A failed
   * session's `close()` that throws stops no switch. A hook that throws ends
   * nothing: it is one console line. A frame
   * whose duration (samples over sample rate) is not above zero and at most
   * `ringBufferCapacityMs`, or, in a session opened with `config.call`, one
   * without its scope, call and turn ids (non-empty strings) and its
   * generation (three finite numeric fences), ends the facade before any
   * provider receives it, and so does a switch no provider can take: the
   * facade emits `'error'` (only to a listener) and then `'close'`. When every
   * provider the switch could open has failed, the chain reports
   * `provider_unavailable` and the error is an `AggregateVoiceError` with every
   * failure of the switch, the session's that began it first; a refused
   * authorization or an `SttConnectionAuthorizationError` ends it as that
   * error alone, and a `close()` the caller made during the switch ends it
   * with neither. Default: false.
   */
  enableMidUtteranceFailover?: boolean;
  /** Ring buffer capacity in ms for mid-utterance replay, and the longest frame the facade accepts. Default 3000. */
  ringBufferCapacityMs?: number;
  /** Don't replay audio fragments shorter than this; just advance the next utterance to the backup. Default 400. */
  minReplayMs?: number;
  /**
   * The provider policy. Default: `legacyProviderPolicy`, every provider in
   * priority order with no authorization. A `ProviderPolicy` is validated and
   * copied when the chain is built.
   */
  policy?: ProviderSelectionPolicy;
  /** Live input during an opening is bounded independently of replay. */
  maxPendingFrames?: number;
}

type STTProvider = IStreamingSTT & HealthyProvider;

/**
 * Each provider's name in the chain's breaker, dedupe and events: its `providerId`, or, when other providers in the
 * list have the same id, that id with `#` and the provider's place among them, from 1 in the list's order. No
 * built-in provider's id holds a `#`, and a `ProviderPermission` id may not.
 */
function instanceNames(providers: readonly STTProvider[]): Map<STTProvider, string> {
  const sharing = new Map<string, number>();
  for (const p of providers) sharing.set(p.providerId, (sharing.get(p.providerId) ?? 0) + 1);
  const seen = new Map<string, number>();
  const names = new Map<STTProvider, string>();
  for (const p of providers) {
    if (sharing.get(p.providerId) === 1) {
      names.set(p, p.providerId);
      continue;
    }
    const place = (seen.get(p.providerId) ?? 0) + 1;
    seen.set(p.providerId, place);
    names.set(p, `${p.providerId}#${place}`);
  }
  return names;
}

/** Provider chain with authorization below both initialization and mid-session routing loops. */
export class StreamingSTTChain implements IStreamingSTT {
  /** Always `'chain'`. */
  readonly providerId = 'chain';
  /** Always `false`: the chain itself holds no session. */
  readonly isStreaming = false;
  private readonly list: STTProvider[];
  private readonly policy: ProviderSelectionPolicy;
  /** Each provider's name in the breaker, the dedupe and the events, by `instanceNames`. */
  private readonly names: ReadonlyMap<STTProvider, string>;
  private activeProviderId?: string;

  /**
   * @param providers - The configured providers; under a `ProviderPolicy`, one instance for each permitted provider id.
   * @param opts - Health, replay and selection options.
   * @throws {Error} For no provider, a policy `freezeProviderPolicy` refuses or one that does not permit `'stt'`, a
   *   permitted provider with no configured instance or more than one, or a `maxPendingFrames` or
   *   `ringBufferCapacityMs` that is not positive.
   */
  constructor(providers: STTProvider[], private readonly opts: StreamingSTTChainOptions = {}) {
    if (!providers.length) throw new Error('StreamingSTTChain requires at least one provider');
    this.policy = freezeProviderPolicy(opts.policy ?? legacyProviderPolicy);
    this.list = selectPolicyProviders(providers, this.policy, 'stt');
    this.names = instanceNames(this.list);
    if (!Number.isSafeInteger(opts.maxPendingFrames ?? 100) || (opts.maxPendingFrames ?? 100) <= 0 || !Number.isFinite(opts.ringBufferCapacityMs ?? 3000) || (opts.ringBufferCapacityMs ?? 3000) <= 0) throw new Error('invalid STT buffer bound');
  }

  /** Policy order, or legacy priority order. */
  get providers(): readonly STTProvider[] {
    return this.list;
  }

  /**
   * The `providerId` of the most recently opened provider, for existing introspection callers. Two providers with the
   * same id read the same here; the chain's events tell them apart.
   */
  get currentProviderId(): string | undefined {
    return this.activeProviderId;
  }

  private metric(event: VoiceMetricEvent): void {
    this.opts.metrics?.emit(event);
  }

  /** The provider's name in the breaker, the dedupe and the chain's events. */
  private nameOf(provider: STTProvider): string {
    return this.names.get(provider) ?? provider.providerId;
  }

  /** Calls a host hook. A hook that throws is the host's bug: it ends no call, leaves the providers' state as it was and is one console line. */
  private notify(name: string, hook: () => void): void {
    try {
      hook();
    } catch {
      console.warn('[chain] ' + name + ' threw');
    }
  }

  /** Reports a provider that failed to open, or a backup that failed as it took a switch's audio, and records it failed. */
  private reportFailed(provider: STTProvider, failure: VoicePipelineError): void {
    const event: ProviderFailedEvent = { kind: 'stt', providerId: this.nameOf(provider), errorClass: failure.errorClass, message: this.policy.mode === 'legacy' ? failure.message : 'provider opening failed' };
    this.notify('onProviderFailed', () => this.opts.onProviderFailed?.(event));
    this.metric({ type: 'provider_failed', ...event });
    this.opts.breaker?.recordFailure(this.nameOf(provider), failure.errorClass);
  }

  /** Reports that every provider was tried, or passed over by the breaker, and none could take the session. */
  private reportUnavailable(): void {
    this.metric({ type: 'provider_unavailable', kind: 'stt', checkedProviders: this.list.map((p) => this.nameOf(p)) });
  }

  /**
   * Opens the first authorized available provider. A denied authorization is never retried as a provider failure.
   *
   * @param config - Passed to each provider tried; its `call` identity is the identity each opening is authorized for.
   * @returns The provider's own session, or the chain's facade with `enableMidUtteranceFailover`.
   * @throws {Error} The policy's refusal, which opens no provider and tries no other; `No STT providers available
   *   (all tripped or filtered)` when the breaker skips every provider; an `AggregateVoiceError` when every provider
   *   tried failed to open.
   * @throws {SttConnectionAuthorizationError} When the `config.connectionHooks` of a provider that honors them refuse
   *   its socket: a funding refusal is no outage, so no other provider is tried and none is recorded as failed.
   */
  async startSession(config?: StreamingSTTConfig): Promise<StreamingSTTSession> {
    const candidates = this.list.filter((p) => !this.opts.breaker || this.opts.breaker.isAvailable(this.nameOf(p)));
    const errors: VoicePipelineError[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const provider = candidates[i]!;
      const from = i ? candidates[i - 1]!.providerId : (provider !== this.list[0] ? this.list[0]?.providerId : undefined);
      await authorizeProviderOpening(this.policy, 'stt', from, provider.providerId, i ? 'initialization_failed' : from ? 'unavailable' : 'primary', config?.call);
      try {
        const session = await provider.startSession(config);
        this.activeProviderId = provider.providerId;
        const selected: ProviderSelectedEvent = { kind: 'stt', providerId: this.nameOf(provider), attempt: i + 1 };
        this.notify('onProviderSelected', () => this.opts.onProviderSelected?.(selected));
        this.metric({ type: 'provider_selected', ...selected });
        this.opts.breaker?.recordSuccess(this.nameOf(provider));
        return this.wrap(session, provider, candidates.slice(i + 1), config);
      } catch (error) {
        if (error instanceof SttConnectionAuthorizationError) throw error;
        const failure = VoicePipelineError.classifyError(error, { kind: 'stt', provider: provider.providerId });
        errors.push(failure);
        this.reportFailed(provider, failure);
      }
    }
    this.reportUnavailable();
    if (!errors.length) throw new Error('No STT providers available (all tripped or filtered)');
    throw new AggregateVoiceError(errors);
  }

  /**
   * Wraps the session a provider opened. With failover off the session is returned as it is. Otherwise the facade
   * tees audio into a ring buffer and, on the active session's error, or its close before a flush, closes it and
   * opens the next remaining provider (authorized first under a `ProviderPolicy`), replays the buffered audio when
   * there is at least `minReplayMs` of it, then the frames pushed during the switch, and goes on. A backup whose
   * opening fails, or that reports an error or a close while it takes that audio, or refuses a frame of it, is
   * reported, recorded as failed and closed, and the next remaining provider takes the same audio. When none is left,
   * the switch ends the facade with an `AggregateVoiceError` holding every failure of the switch. Only the active
   * session's transcripts, speech events and warnings reach the facade, and the transcripts a session emits as the
   * facade closes it, which go out before anything that follows. A final that repeats one another provider already
   * gave for the same audio is dropped; an empty final, which retracts its own provider's interim text, is never
   * taken for a repeat. A close the caller asks for ends the session: it starts no
   * backup, and a backup still opening then is closed when it opens. When the session was opened with
   * `config.call`, every frame goes to the provider session's `pushAudioScoped()`, a frame without its identity ends
   * the facade before the ring keeps it, and the facade has `pushAudioScoped()` and `reset()` when the first session
   * has them. The facade is a `VoiceEventEmitter`, so the chain imports nothing from `node:events`.
   *
   * A backup's transcript times count from the first frame it received; the facade moves them, word times included,
   * onto its own input timeline (the audio pushed since it opened, or since its last `reset()`), so a final the
   * backup transcribes again from the replay meets the one the failed provider gave for the same audio. A backup that
   * cannot open because the `config.connectionHooks` refused its socket ends the facade with that
   * `SttConnectionAuthorizationError`, and so does an `'error'` or a refused frame that is one from the session in
   * use (a refused reconnect of its own, or a frame past its funded limit), during a switch as well: no further
   * provider is tried for a funding refusal.
   */
  private wrap(initial: StreamingSTTSession, first: STTProvider, candidates: STTProvider[], config?: StreamingSTTConfig): StreamingSTTSession {
    if (!this.opts.enableMidUtteranceFailover) return initial;
    const facade = new VoiceEventEmitter();
    const ring = new AudioRingBuffer({ capacityMs: this.opts.ringBufferCapacityMs ?? 3000, sampleRate: 16000 });
    const dedupe = new TranscriptDedupe();
    let current: StreamingSTTSession | undefined = initial;
    let provider = first;
    let remaining = [...candidates];
    let closed = false;
    // The provider session the facade is closing: the transcripts it emits as it closes still go out.
    let retiring: StreamingSTTSession | undefined;
    let flushed = false;
    // The provider session in use closed with its stream ended by a flush: the facade's report outlives that session.
    let streamEnded = false;
    let switching: Promise<void> | undefined;
    const pending: AudioFrame[] = [];
    let lostMs = 0;
    // Milliseconds of audio pushed into the facade: its input timeline, which a reset starts again.
    let inputMs = 0;
    // Where each frame the ring or the switch's hold keeps begins on the input timeline.
    const positions = new WeakMap<AudioFrame, number>();
    // Where each provider session's own audio clock begins on the input timeline: its first frame's position.
    const origins = new WeakMap<StreamingSTTSession, number>([[initial, 0]]);
    // An error or close of the backup a switch has attached, reported before the switch ended; the switch passes over it.
    let lost: Error | undefined;
    // Whether a frame carries the identity a scoped session takes it with: its scope, call and turn ids as non-empty
    // strings and a generation whose three fences are finite numbers. Fields that are present but hold anything else
    // identify nothing.
    const identified = (frame: AudioFrame): boolean => {
      const { scopeId, callId, turnId, generation } = frame as AudioFrame & Partial<AudioIdentity>;
      if (![scopeId, callId, turnId].every((id) => typeof id === 'string' && id.length > 0)) return false;
      return !!generation && [generation.workerGeneration, generation.inferenceGeneration, generation.transportEpoch].every((fence) => Number.isFinite(fence));
    };
    // A scoped session takes each frame with its identity; a frame without one, or a provider session that cannot
    // take it, fails the delivery rather than reaching the legacy pushAudio.
    const deliver = async (session: StreamingSTTSession, frame: AudioFrame): Promise<void> => {
      const scoped = session as Partial<ScopedStreamingSTTSession>;
      if (config?.call) {
        if (!scoped.pushAudioScoped || !identified(frame)) throw new Error('scoped STT input required');
        await scoped.pushAudioScoped(frame as Parameters<ScopedStreamingSTTSession['pushAudioScoped']>[0]);
      } else await session.pushAudio(frame);
    };
    // Closes a provider session the facade lets go of. The transcripts it emits as it closes, such as the empty finals
    // with which a provider retracts interim text it showed, go out first.
    const retire = (session: StreamingSTTSession | undefined): void => {
      if (!session) return;
      retiring = session;
      try {
        session.close();
      } finally {
        retiring = undefined;
      }
    };
    // Ends the facade once: the session it last used is closed, its last transcripts going out, then 'close' is
    // emitted. A throw from that session's close() reaches the caller after 'close', unless `quiet`.
    const finish = (last?: StreamingSTTSession, quiet = false): void => {
      if (closed) return;
      closed = true;
      pending.length = 0;
      ring.clear();
      try {
        retire(last);
      } catch (error) {
        if (!quiet) throw error;
      } finally {
        facade.emit('close');
      }
    };
    const fatal = (error: Error): void => {
      if (closed) return;
      try {
        if (facade.listenerCount('error')) facade.emit('error', error);
      } finally {
        const old = current;
        // The facade's report that a flush ended the stream outlives the session it lets go of.
        streamEnded ||= old?.inputEnded === true;
        current = undefined;
        // Terminal cleanup goes on though the session's close() throws.
        finish(old, true);
      }
    };
    const attach = (session: StreamingSTTSession, id: string): void => {
      session.on('transcript', (event: TranscriptEvent) => {
        if (session !== retiring && (closed || session !== current)) return;
        // The session's times move onto the facade's input timeline; the first session's clock is that timeline.
        const origin = origins.get(session) ?? 0;
        const normalized: TranscriptEvent = origin === 0 ? event : {
          ...event,
          ...(event.startMs === undefined ? {} : { startMs: origin + event.startMs }),
          ...(event.endMs === undefined ? {} : { endMs: origin + event.endMs }),
          // A transcript with no bounds counts its words from its own audio, so they stay as the provider gave them.
          ...(event.words === undefined || (event.startMs === undefined && event.endMs === undefined) ? {} : { words: event.words.map((word) => ({ ...word, start: origin + word.start, end: origin + word.end })) }),
        };
        // An empty final retracts interim text its own provider showed and repeats no one's words, so it is never
        // a duplicate.
        if (normalized.isFinal && normalized.text.trim() !== '' && normalized.startMs !== undefined && normalized.endMs !== undefined && dedupe.evaluate({ provider: id, text: normalized.text, audioStartMs: normalized.startMs, audioEndMs: normalized.endMs, isFinal: true }).isDuplicate) return;
        facade.emit('transcript', normalized);
      });
      for (const name of ['vad', 'speech_start', 'speech_end'] as const) session.on(name, (...args: unknown[]) => {
        if (!closed && session === current) facade.emit(name, ...args);
      });
      session.on('warning', (warning: Error) => {
        if (closed || (session === current) === false) return;
        // A strict policy keeps its existing fixed event and silent unlistened fallback.
        if (facade.listenerCount('warning')) facade.emit('warning', this.policy.mode === 'legacy' ? warning : new Error('provider warning'));
        else if (this.policy.mode === 'legacy') {
          if (isContentSafeTelemetryEnabled()) console.warn();
          else console.warn('[' + id + '] ' + warning.message);
        }
      });
      // Supplier usage is not output: a retired session's final quantities still belong to its request.
      session.on('usage', (event: unknown) => facade.emit('usage', event));
      // During a switch the active session is the backup taking the replay: its failure is left for the switch.
      session.on('error', (error: Error) => {
        if (closed || session !== current) return;
        // A funding refusal, such as a provider's own reconnect or a replay frame past the funded limit, is no
        // outage: it ends the facade, during a switch as well, and no other provider is opened for it.
        if (error instanceof SttConnectionAuthorizationError) {
          fatal(error);
          return;
        }
        if (switching) lost ??= error;
        else begin(error);
      });
      session.on('close', () => {
        if (closed || session !== current) return;
        if (switching) {
          lost ??= new Error('provider closed');
          return;
        }
        // A provider may end its stream once flushed, as the session contract has it (a final, then 'close'). A session
        // that reports the end of its stream is read here, at its close: a frame after that flush was no new input.
        streamEnded = session.inputEnded === true;
        if (flushed || streamEnded) {
          current = undefined;
          finish();
        } else begin(new Error('provider closed'));
      });
    };
    const failover = async (error: Error): Promise<void> => {
      const from = provider;
      const failure = VoicePipelineError.classifyError(error, { kind: 'stt', provider: from.providerId });
      const failures = [failure];
      this.opts.breaker?.recordFailure(this.nameOf(from), failure.errorClass);
      const started = Date.now();
      const old = current;
      current = undefined;
      lost = undefined;
      try {
        retire(old);
      } catch {
        /* the failed session's close() that throws stops no switch */
      }
      for (const backup of remaining) {
        if (closed) return;
        if (this.opts.breaker && !this.opts.breaker.isAvailable(this.nameOf(backup))) continue;
        if (this.policy.mode !== 'legacy') await authorizeProviderOpening(this.policy, 'stt', from.providerId, backup.providerId, 'mid_session_failure', config?.call);
        if (closed) return;
        let next: StreamingSTTSession;
        try {
          next = await backup.startSession(config);
        } catch (error) {
          // A funding refusal is no outage: the switch ends, and the facade with it, without another provider.
          if (error instanceof SttConnectionAuthorizationError) throw error;
          const opening = VoicePipelineError.classifyError(error, { kind: 'stt', provider: backup.providerId });
          failures.push(opening);
          this.reportFailed(backup, opening);
          continue;
        }
        if (closed) {
          next.close();
          return;
        }
        // Read for each backup: frames pushed during the switch that a failed backup took are in the ring by then.
        const replay = ring.snapshot();
        const replayMs = ring.durationMs();
        const replayIncluded = replayMs >= (this.opts.minReplayMs ?? 400);
        // The backup's clock starts at the first frame it receives: the replay's first, or else the first frame held
        // during the switch, or else the next frame pushed.
        const firstFrame = replayIncluded ? replay[0] : pending[0];
        const nextOriginMs = (firstFrame === undefined ? undefined : positions.get(firstFrame)) ?? inputMs;
        current = next;
        provider = backup;
        remaining = remaining.filter((p) => p !== backup);
        origins.set(next, nextOriginMs);
        attach(next, this.nameOf(backup));
        try {
          if (replayIncluded) for (const frame of replay) {
            if (closed || lost) break;
            await deliver(next, frame);
          }
          while (pending.length && !closed && !lost) {
            const frame = pending.shift()!;
            ring.push(frame);
            await deliver(next, frame);
          }
        } catch (error) {
          // A funding refusal is no outage, whichever way the session gives it.
          if (error instanceof SttConnectionAuthorizationError) throw error;
          lost ??= error instanceof Error ? error : new Error('STT push failed');
        }
        if (closed) return;
        if (lost) {
          // The backup failed as it took the replay: it is closed, its last transcripts going out, and reported, and the
          // next provider takes the audio. A hook that closes the facade ends the switch at the top of the loop.
          const taking = VoicePipelineError.classifyError(lost, { kind: 'stt', provider: backup.providerId });
          failures.push(taking);
          lost = undefined;
          current = undefined;
          try {
            retire(next);
          } catch {
            /* the switch goes on to the next provider */
          }
          this.reportFailed(backup, taking);
          continue;
        }
        this.activeProviderId = backup.providerId;
        this.opts.breaker?.recordSuccess(this.nameOf(backup));
        const event: ProviderFailoverEvent = { kind: 'stt', from: this.nameOf(from), to: this.nameOf(backup), reason: failure.errorClass, lostMs: Date.now() - started + lostMs };
        this.notify('onProviderFailover', () => this.opts.onProviderFailover?.(event));
        this.metric({ type: 'provider_failover', ...event });
        if (lostMs) {
          facade.emit('stt:gap', { lostMs, attempt: 1 });
          lostMs = 0;
        }
        return;
      }
      // A close the caller asked for ended the session: its last backup's failure is reported, and nothing more is.
      if (closed) return;
      this.reportUnavailable();
      throw new AggregateVoiceError(failures);
    };
    const begin = (error: Error): void => {
      if (closed || switching) return;
      // Set before failover runs: its synchronous part closes the old session, whose events must find a switch under way.
      switching = Promise.resolve();
      switching = failover(error).catch((failure: unknown) => fatal(failure instanceof Error ? failure : new Error('STT failed'))).finally(() => {
        switching = undefined;
        // The backup failed after its replay, before the switch ended: the next switch starts from it. Returned here,
        // that switch keeps this one unsettled until it settles, so flush() and reset(), which wait on the switch,
        // resume only once none is under way.
        const late = lost;
        lost = undefined;
        if (late && current) begin(late);
        return switching;
      });
    };
    attach(initial, this.nameOf(first));
    const wrapped: StreamingSTTSession = Object.assign(facade, {
      pushAudio: async (frame: AudioFrame): Promise<void> => {
        if (closed) return;
        // A frame sent to a stream a flush ended is no input: it is dropped before it is checked, so it neither fails
        // the provider session while it drains its last final nor enters the ring or a replay.
        if (current?.inputEnded === true) return;
        flushed = false;
        const ms = frame.samples.length / frame.sampleRate * 1000;
        if (!Number.isFinite(ms) || ms <= 0 || ms > (this.opts.ringBufferCapacityMs ?? 3000)) {
          fatal(new Error('STT input bound'));
          return;
        }
        // The caller's fault, not a provider's: refused before the ring or a held switch keeps the frame, so no
        // provider is recorded as failed for it or sent it in a replay.
        if (config?.call && !identified(frame)) {
          fatal(new Error('scoped STT input required'));
          return;
        }
        const at = inputMs;
        inputMs += ms;
        if (switching) {
          // Held for the backup, newest kept; what overflows is counted as lost audio and reported as a gap.
          const held = { ...frame, samples: frame.samples.slice() };
          positions.set(held, at);
          pending.push(held);
          while (pending.length > (this.opts.maxPendingFrames ?? 100)) {
            const dropped = pending.shift()!;
            lostMs += dropped.samples.length / dropped.sampleRate * 1000;
          }
          return;
        }
        if (!current) return;
        positions.set(frame, at);
        ring.push(frame);
        try {
          await deliver(current, frame);
        } catch (error) {
          // A funding refusal is no outage, whichever way the session gives it.
          if (error instanceof SttConnectionAuthorizationError) fatal(error);
          else begin(error instanceof Error ? error : new Error('STT push failed'));
        }
      },
      flush: async (): Promise<void> => {
        await switching;
        if (closed || !current) return;
        flushed = true;
        await current.flush();
      },
      close: (): void => {
        if (closed) return;
        const old = current;
        // Read before the session is let go of: a close after the flush that ended the stream keeps that report.
        streamEnded ||= old?.inputEnded === true;
        current = undefined;
        finish(old);
      },
      dropReplay: (): void => {
        // The audio held for a replay, and the frames held for a backup being opened, belong to speech the caller
        // dropped: a failover from here on replays only audio pushed after this.
        ring.clear();
        pending.length = 0;
      },
    });
    Object.defineProperty(wrapped, 'inputEnded', { get: () => streamEnded || current?.inputEnded === true, enumerable: true });
    const scoped = initial as Partial<ScopedStreamingSTTSession>;
    if (scoped.pushAudioScoped && scoped.reset) {
      Object.assign(wrapped, {
        pushAudioScoped: async (frame: Parameters<ScopedStreamingSTTSession['pushAudioScoped']>[0]): Promise<void> => {
          await wrapped.pushAudio(frame);
        },
        reset: async (identity: AudioIdentity): Promise<void> => {
          await switching;
          ring.clear();
          dedupe.reset();
          // The provider session's reset starts its audio clock again, and the facade's input timeline with it.
          inputMs = 0;
          if (current) origins.set(current, 0);
          pending.length = 0;
          config = { ...config, call: identity };
          if (closed) return;
          const active = current as Partial<ScopedStreamingSTTSession> | undefined;
          if (!active?.reset || !active.pushAudioScoped) throw new Error('scoped STT fallback required');
          await active.reset(identity);
        },
      });
    }
    return wrapped;
  }
}
