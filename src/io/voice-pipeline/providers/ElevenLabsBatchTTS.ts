/**
 * @module voice-pipeline/providers/ElevenLabsBatchTTS
 *
 * Batch text-to-speech via ElevenLabs' REST API. Implements {@link IBatchTTS}
 * for one-shot narration synthesis with voice settings control.
 */

import { timeLimitMs } from '../../../core/utils/timeLimit.js';
import type { IBatchTTS, BatchTTSConfig, BatchTTSResult } from '../types.js';
import { ApiKeyPool, keyPoolStrategyFromEnv, type ApiKeyPoolConfig } from '../../../core/providers/ApiKeyPool.js';
import {
  defaultCapabilities,
  type HealthyProvider,
  type HealthCheckResult,
  type ProviderCapabilities,
} from '../HealthyProvider.js';
import { VoicePipelineError } from '../VoicePipelineError.js';
import {
  fetchWithSpeechKeyFailover,
  parseSpeechKeys,
  type SpeechKeyFailoverEvent,
} from './speechKeyPool.js';

async function defaultElevenLabsBatchProbe(apiKey: string) {
  const start = Date.now();
  const res = await fetch('https://api.elevenlabs.io/v1/user', {
    headers: { 'xi-api-key': apiKey },
    signal: AbortSignal.timeout(1000),
  });
  return { ok: res.ok, status: res.status, latencyMs: Date.now() - start };
}

/** Configuration for the ElevenLabs batch TTS provider. */
export interface ElevenLabsBatchTTSConfig {
  /** ElevenLabs API key or comma-separated key list. */
  apiKey: string;
  /** Optional pool configuration or shared {@link ApiKeyPool} instance. */
  keyPool?: ApiKeyPoolConfig | ApiKeyPool;
  /** Default voice ID. Falls back to 'EXAVITQu4vr4xnSDxMaL' (Rachel). */
  voiceId?: string;
  /** Model identifier. Defaults to 'eleven_multilingual_v2'. */
  model?: string;
  /** Optional ElevenLabs `output_format` query value (e.g. `'mp3_44100_128'`). */
  outputFormat?: string;
  /** Base URL for the ElevenLabs API. Defaults to 'https://api.elevenlabs.io/v1'. */
  baseUrl?: string;
  /** Time in milliseconds for each key attempt, including the upload. @default 60000 */
  timeoutMs?: number;
  /** Chain priority. Lower values are tried first. @default 80 */
  priority?: number;
  /** Optional capability overrides. */
  capabilities?: Partial<ProviderCapabilities>;
  /** Injectable fetch transport for tests. */
  fetchImpl?: typeof fetch;
  /** Called with 1-based list slots (never any key) when an account is set aside. */
  onKeyFailover?: (event: SpeechKeyFailoverEvent) => void;
  /** Injectable health probe for tests. */
  healthProbe?: (apiKey: string) => Promise<{ ok: boolean; status: number; latencyMs: number }>;
}

/** Approximate bytes per second for 128kbps MP3 audio. */
const BYTES_PER_SEC_MP3 = 16_000;

function resolveElevenLabsOutputMeta(outputFormat?: string): {
  format: BatchTTSResult['format'];
  accept: string;
  bytesPerSec: number;
} {
  if (!outputFormat) {
    return { format: 'mp3', accept: 'audio/mpeg', bytesPerSec: BYTES_PER_SEC_MP3 };
  }
  const mp3Match = /^mp3_(\d+)_(\d+)$/i.exec(outputFormat);
  if (mp3Match) {
    const kbps = Number(mp3Match[2]);
    return {
      format: 'mp3',
      accept: 'audio/mpeg',
      bytesPerSec: kbps > 0 ? (kbps * 1000) / 8 : BYTES_PER_SEC_MP3,
    };
  }
  const pcmMatch = /^pcm_(\d+)$/i.exec(outputFormat);
  if (pcmMatch) {
    const rate = Number(pcmMatch[1]);
    return {
      format: 'pcm',
      accept: 'application/octet-stream',
      bytesPerSec: rate > 0 ? rate * 2 : 32_000,
    };
  }
  const opusMatch = /^opus_(\d+)_(\d+)$/i.exec(outputFormat);
  if (opusMatch) {
    const kbps = Number(opusMatch[2]);
    return {
      format: 'opus',
      accept: 'audio/ogg',
      bytesPerSec: kbps > 0 ? (kbps * 1000) / 8 : 8_000,
    };
  }
  const wavMatch = /^wav_(\d+)$/i.exec(outputFormat);
  if (wavMatch) {
    const rate = Number(wavMatch[1]);
    return {
      format: 'wav',
      accept: 'audio/wav',
      bytesPerSec: rate > 0 ? rate * 2 : 88_200,
    };
  }
  throw new RangeError(`ElevenLabsBatchTTS: unsupported outputFormat '${outputFormat}'`);
}

/**
 * Per-request synthesize timeout. Caps how long a single ElevenLabs call
 * can hang before the fallback chain takes over. Without it a slow /
 * unhealthy ElevenLabs response wedges the surrounding TTS manager
 * (and any caller awaiting `flush()`) for the full TCP socket idle
 * timeout — observed at ~5 minutes in production 2026-05-18.
 */
const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Batch (one-shot) TTS provider using ElevenLabs' REST text-to-speech endpoint.
 *
 * Accepts complete text and returns finished MP3 audio with voice settings
 * control via `providerOptions` (stability, similarityBoost, style, useSpeakerBoost).
 */
export class ElevenLabsBatchTTS implements IBatchTTS, HealthyProvider {
  readonly providerId = 'elevenlabs-batch';
  readonly priority: number;
  readonly capabilities: ProviderCapabilities;

  /** API key pool for round-robin or ordered rotation and quota failover. */
  private readonly keyPool: ApiKeyPool;
  private readonly parsedKeys: readonly string[];

  /** Default voice ID when none is provided in the synthesis config. */
  private readonly defaultVoiceId: string;

  /** Model identifier sent with each request. */
  private readonly model: string;
  private readonly outputFormat?: string;

  /** Base URL for all API requests. */
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl?: typeof fetch;
  private readonly onKeyFailover?: (event: SpeechKeyFailoverEvent) => void;

  /** Injectable health probe for tests. */
  private readonly healthProbe: NonNullable<ElevenLabsBatchTTSConfig['healthProbe']>;

  constructor(config: ElevenLabsBatchTTSConfig) {
    this.parsedKeys = parseSpeechKeys(config.apiKey);
    this.keyPool =
      config.keyPool instanceof ApiKeyPool
        ? config.keyPool
        : new ApiKeyPool(config.apiKey, {
            ...keyPoolStrategyFromEnv('elevenlabs'),
            ...(config.keyPool ?? {}),
          });
    this.defaultVoiceId = config.voiceId ?? 'EXAVITQu4vr4xnSDxMaL';
    this.model = config.model ?? 'eleven_multilingual_v2';
    this.outputFormat = config.outputFormat;
    this.baseUrl = config.baseUrl ?? 'https://api.elevenlabs.io/v1';
    this.timeoutMs = timeLimitMs(config.timeoutMs, DEFAULT_TIMEOUT_MS);
    this.priority = config.priority ?? 80;
    this.fetchImpl = config.fetchImpl;
    this.onKeyFailover = config.onKeyFailover;
    this.capabilities = defaultCapabilities({
      languages: ['*'],
      streaming: false,
      costTier: 'standard',
      latencyClass: 'batch',
      ...(config.capabilities ?? {}),
    });
    this.healthProbe = config.healthProbe ?? defaultElevenLabsBatchProbe;
  }

  async healthCheck(): Promise<HealthCheckResult> {
    if (!this.keyPool.hasKeys) {
      return { ok: false, error: { class: 'auth', message: 'no api key available' } };
    }
    const key = this.keyPool.next();
    try {
      const res = await this.healthProbe(key);
      if (res.ok) return { ok: true, latencyMs: res.latencyMs };
      const classified = VoicePipelineError.classifyError(
        new Error(`HTTP ${res.status}`),
        { kind: 'tts', provider: this.providerId }
      );
      return {
        ok: false,
        latencyMs: res.latencyMs,
        error: { class: classified.errorClass, message: `HTTP ${res.status}` },
      };
    } catch (err) {
      const classified = VoicePipelineError.classifyError(err, {
        kind: 'tts',
        provider: this.providerId,
      });
      return {
        ok: false,
        error: { class: classified.errorClass, message: classified.message },
      };
    }
  }

  /**
   * Synthesize complete text into MP3 audio via ElevenLabs REST API.
   *
   * @param text - The text to synthesize.
   * @param config - Optional synthesis configuration (voice, model, providerOptions).
   * @returns Resolved {@link BatchTTSResult} containing the MP3 audio buffer.
   * @throws Error if the API returns a non-OK status.
   */
  async synthesize(text: string, config?: BatchTTSConfig): Promise<BatchTTSResult> {
    const voiceId = config?.voice ?? this.defaultVoiceId;
    // First-class expressiveness wins over legacy providerOptions per knob;
    // both use the same camelCase names so the merge is a plain spread.
    const opts: Record<string, unknown> = {
      ...(config?.providerOptions ?? {}),
      ...(config?.expressiveness ?? {}),
    };
    // Top-level `speed` stays authoritative (pre-existing API), then the
    // expressiveness/providerOptions merge. ElevenLabs accepts 0.7-1.2.
    const rawSpeed = config?.speed ?? (opts.speed as number | undefined);
    const speed =
      typeof rawSpeed === 'number' && Number.isFinite(rawSpeed)
        ? Math.min(1.2, Math.max(0.7, rawSpeed))
        : undefined;
    const applied: string[] = [];
    for (const knob of ['stability', 'similarityBoost', 'style', 'useSpeakerBoost'] as const) {
      if (opts[knob] != null) applied.push(knob);
    }
    if (speed != null) applied.push('speed');

    const outputFormat =
      config?.outputFormat ??
      (typeof opts.outputFormat === 'string' ? opts.outputFormat : undefined) ??
      this.outputFormat;
    const outputMeta = resolveElevenLabsOutputMeta(outputFormat);
    const path = outputFormat
      ? `/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${encodeURIComponent(outputFormat)}`
      : `/text-to-speech/${voiceId}`;
    const body = {
      text,
      model_id: config?.model ?? this.model,
      voice_settings: {
        stability: (opts.stability as number) ?? 0.5,
        similarity_boost: (opts.similarityBoost as number) ?? 0.75,
        style: (opts.style as number) ?? 0.0,
        use_speaker_boost: (opts.useSpeakerBoost as boolean) ?? true,
        ...(speed != null ? { speed } : {}),
      },
    };

    const res = await fetchWithSpeechKeyFailover({
      provider: 'elevenlabs',
      pool: this.keyPool,
      keys: this.parsedKeys,
      signal: config?.signal,
      send: (key) => this.post(key, { path, body, accept: outputMeta.accept, signal: config?.signal }),
      formatError: (status, detail) => `ElevenLabs TTS failed: ${status} ${detail.slice(0, 200)}`,
      onKeyFailover: this.onKeyFailover,
    });

    const audio = Buffer.from(await res.arrayBuffer());
    const durationMs = Math.round((audio.byteLength / outputMeta.bytesPerSec) * 1000);

    return {
      audio,
      format: outputMeta.format,
      durationMs,
      provider: this.providerId,
      ...(applied.length > 0 ? { appliedExpressiveness: applied } : {}),
    };
  }

  /**
   * Posts one JSON body with the supplied key. Either the caller or the attempt's timeout can abort it.
   * @internal
   */
  post(key: string, request: { path: string; body: unknown; accept: string; signal?: AbortSignal }): Promise<Response> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    return (this.fetchImpl ?? fetch)(`${this.baseUrl}${request.path}`, {
      method: 'POST',
      headers: {
        'xi-api-key': key,
        'Content-Type': 'application/json',
        Accept: request.accept,
      },
      body: JSON.stringify(request.body),
      signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout,
    });
  }
}
