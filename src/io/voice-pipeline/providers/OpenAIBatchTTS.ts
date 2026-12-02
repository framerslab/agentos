/**
 * @module voice-pipeline/providers/OpenAIBatchTTS
 *
 * Batch text-to-speech via OpenAI's REST API. Implements {@link IBatchTTS}
 * for one-shot narration synthesis. Supports tts-1 (cheap) and tts-1-hd (quality).
 */

import type { IBatchTTS, BatchTTSConfig, BatchTTSResult } from '../types.js';
import { OpenAIKeyPool, type OpenAIKeyPoolOptions } from '../../../core/providers/OpenAIKeyPool.js';
import {
  defaultCapabilities,
  type HealthyProvider,
  type HealthCheckResult,
  type ProviderCapabilities,
} from '../HealthyProvider.js';
import { VoicePipelineError } from '../VoicePipelineError.js';

async function defaultOpenAIProbe(apiKey: string, inspectFailure: boolean) {
  const start = Date.now();
  const res = await fetch('https://api.openai.com/v1/models', {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(1000),
  });
  return {
    ok: res.ok,
    status: res.status,
    latencyMs: Date.now() - start,
    ...(!res.ok && inspectFailure ? {
      body: await res.text().catch(() => ''),
      retryAfter: res.headers.get('retry-after'),
    } : {}),
  };
}

/** Configuration for the OpenAI batch TTS provider. */
export interface OpenAIBatchTTSConfig {
  /** OpenAI API key or comma-separated list. */
  apiKey: string;
  /** Selection strategy for a comma-separated key list. */
  keyPool?: OpenAIKeyPoolOptions;
  /** Model to use. Defaults to 'tts-1'. */
  model?: 'tts-1' | 'tts-1-hd';
  /** Base URL for the OpenAI API. Defaults to 'https://api.openai.com/v1'. */
  baseUrl?: string;
  /** Chain priority. Lower values are tried first. @default 90 (last resort batch) */
  priority?: number;
  /** Optional capability overrides. */
  capabilities?: Partial<ProviderCapabilities>;
  /** Injectable health probe for tests. */
  healthProbe?: (apiKey: string) => Promise<{ ok: boolean; status: number; latencyMs: number }>;
}

/** Approximate bytes per second for MP3 at default OpenAI TTS bitrate. */
const BYTES_PER_SEC_MP3 = 16_000;

/**
 * Per-request synthesize timeout. Caps how long a single OpenAI call
 * can hang before the fallback chain takes over. Without it a slow /
 * unhealthy OpenAI response wedges the surrounding TTS manager (and
 * any caller awaiting `flush()`) for the full TCP socket idle timeout.
 * Mirrors the ElevenLabs sibling — see that file for the prod incident.
 */
const SYNTHESIZE_TIMEOUT_MS = 60_000;

/**
 * One-shot TTS provider backed by the OpenAI `/audio/speech` endpoint.
 * Accepts complete text and returns a finished audio buffer.
 */
export class OpenAIBatchTTS implements IBatchTTS, HealthyProvider {
  readonly providerId: string;
  readonly priority: number;
  readonly capabilities: ProviderCapabilities;
  private readonly keyPool: OpenAIKeyPool;
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly healthProbe: NonNullable<OpenAIBatchTTSConfig['healthProbe']>;

  constructor(config: OpenAIBatchTTSConfig) {
    this.model = config.model ?? 'tts-1';
    this.baseUrl = config.baseUrl ?? 'https://api.openai.com/v1';
    this.providerId = `openai-${this.model}`;
    this.keyPool = new OpenAIKeyPool(config.apiKey, this.providerId, config.keyPool);
    this.priority = config.priority ?? 90;
    this.capabilities = defaultCapabilities({
      languages: ['*'],
      streaming: false,
      costTier: 'cheap',
      latencyClass: 'batch',
      ...(config.capabilities ?? {}),
    });
    this.healthProbe = config.healthProbe ?? ((apiKey) => defaultOpenAIProbe(apiKey, this.keyPool.size > 1));
  }

  async healthCheck(): Promise<HealthCheckResult> {
    if (!this.keyPool.hasKeys) {
      return { ok: false, error: { class: 'auth', message: 'no api key available' } };
    }
    try {
      const res = await this.keyPool.checkHealth((key) => this.healthProbe(key));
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
   * Synthesize complete text into audio via the OpenAI speech API.
   *
   * @param text - The text to synthesize.
   * @param config - Optional voice, format, and speed overrides.
   * @returns The synthesized audio buffer with metadata.
   */
  /** Valid OpenAI TTS voice names. */
  private static readonly VALID_VOICES = new Set([
    'nova', 'shimmer', 'echo', 'onyx', 'fable', 'alloy', 'ash', 'sage', 'coral',
  ]);

  async synthesize(text: string, config?: BatchTTSConfig): Promise<BatchTTSResult> {
    // Validate voice name — if an external voice ID (e.g. ElevenLabs) is passed
    // via the fallback chain, fall back to 'nova' instead of sending it to OpenAI.
    const rawVoice = config?.voice ?? 'nova';
    const voice = OpenAIBatchTTS.VALID_VOICES.has(rawVoice) ? rawVoice : 'nova';
    const format = config?.format ?? 'mp3';

    const body: Record<string, unknown> = {
      model: this.model,
      input: text,
      voice,
      response_format: format,
    };
    // Top-level speed stays authoritative; expressiveness.speed fills in
    // when absent. Speed is the ONLY prosody knob OpenAI supports — the
    // rest of TTSExpressiveness is ignored by design.
    const speed = config?.speed ?? config?.expressiveness?.speed;
    if (speed != null) body.speed = speed;

    const payload = JSON.stringify(body);
    const { response: res, readErrorText } = await this.keyPool.fetch((key) =>
      fetch(`${this.baseUrl}/audio/speech`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: payload,
        // Armed for each key attempt, so a key refused late leaves the next key the whole timeout.
        signal: AbortSignal.timeout(SYNTHESIZE_TIMEOUT_MS),
      })
    );

    if (!res.ok) {
      const detail = await readErrorText().catch(() => '');
      throw new Error(`OpenAI TTS failed: ${res.status} ${detail.slice(0, 200)}`);
    }

    const audio = Buffer.from(await res.arrayBuffer());
    const durationMs = Math.round((audio.byteLength / BYTES_PER_SEC_MP3) * 1000);

    return {
      audio,
      format,
      durationMs,
      provider: this.providerId,
      ...(speed != null ? { appliedExpressiveness: ['speed'] } : {}),
    };
  }
}
