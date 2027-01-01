/**
 * @module voice-pipeline/providers/OpenAIBatchTTS
 *
 * Batch text-to-speech via OpenAI's `/v1/audio/speech` endpoint. Implements {@link IBatchTTS}
 * for one-shot narration synthesis with the model the host names: tts-1 (cheap) or tts-1-hd (quality).
 *
 * OpenAI shuts down tts-1, tts-1-hd and gpt-4o-mini-tts on 6 January 2027
 * (https://developers.openai.com/api/docs/deprecations), and the replacement it names, gpt-realtime-2.1-mini, is not
 * served on this endpoint. So the provider names no model by itself: built with none it answers its health check not
 * ok and refuses every `synthesize()`, and built with one it speaks until that model's shutdown date and refuses from
 * it. `OpenAIRealtimeBatchTTS` is the one-shot provider on the Realtime API, where the replacement speaks.
 *
 * A `baseUrl` of the host's own, a server that speaks OpenAI's API, is not OpenAI: its models have no shutdown date
 * here, and with no model it is sent `tts-1`, the name such a server takes.
 */

import { timeLimitMs } from '../../../core/utils/timeLimit.js';
import type { IBatchTTS, BatchTTSConfig, BatchTTSResult } from '../types.js';
import { assertSpeechAvailable } from '../../speech/retirements.js';
import { isCustomBaseUrl } from '../../../core/llm/providers/provider-api-roots.js';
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

/**
 * What a provider built with no model answers its health check with and throws from `synthesize()`: why it names no
 * model, and where one-shot OpenAI speech goes.
 */
export const OPENAI_BATCH_TTS_NO_MODEL_MESSAGE =
  'OpenAIBatchTTS has no model to send: OpenAI shuts down tts-1, tts-1-hd and gpt-4o-mini-tts on 6 January 2027, ' +
  'and AgentOS names none of them by itself. Pass `model` to OpenAIBatchTTS to use one until then, or use ' +
  'OpenAIRealtimeBatchTTS, which speaks through their replacement, gpt-realtime-2.1-mini, on the Realtime API.';

/** Configuration for the OpenAI batch TTS provider. */
export interface OpenAIBatchTTSConfig {
  /** OpenAI API key or comma-separated list. */
  apiKey: string;
  /** Selection strategy for a comma-separated key list. */
  keyPool?: OpenAIKeyPoolOptions;
  /** Provider id used for results and key pool events. */
  providerId?: string;
  /** Time in milliseconds for each key attempt, including the upload. @default 60000 */
  timeoutMs?: number;
  /** Transport for synthesis requests. Defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /**
   * Model sent to `/v1/audio/speech`: `tts-1`, `tts-1-hd` or `gpt-4o-mini-tts` at OpenAI. There is no default there,
   * since OpenAI shuts all of them down on 6 January 2027. With none, the provider is built, answers its health check
   * not ok and refuses every `synthesize()` with {@link OPENAI_BATCH_TTS_NO_MODEL_MESSAGE}. With one, `synthesize()`
   * works until the model's shutdown date and throws the retirement error from it.
   *
   * With a `baseUrl` of the host's own, any name that server takes, on any date; with none, it is sent `tts-1`.
   */
  model?: 'tts-1' | 'tts-1-hd' | (string & {});
  /** The clock the retirement check reads, in milliseconds since the epoch. Injectable for tests. @default Date.now */
  now?: () => number;
  /**
   * Base URL for the OpenAI API. Defaults to 'https://api.openai.com/v1', as an empty one does. A URL other than
   * OpenAI's own roots, the regional ones included, is a server of the host's (see `model`).
   */
  baseUrl?: string;
  /** Chain priority. Lower values are tried first. @default 90 (last resort batch) */
  priority?: number;
  /** Optional capability overrides. */
  capabilities?: Partial<ProviderCapabilities>;
  /** Injectable health probe for tests. */
  healthProbe?: (apiKey: string) => Promise<{ ok: boolean; status: number; latencyMs: number }>;
}

/** The JSON body sent to the speech endpoint. @internal */
export interface OpenAISpeechBody {
  model: string;
  input: string;
  voice: string;
  response_format: string;
  speed?: number;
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
const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * One-shot TTS provider backed by the OpenAI `/audio/speech` endpoint.
 * Accepts complete text and returns a finished audio buffer.
 */
export class OpenAIBatchTTS implements IBatchTTS, HealthyProvider {
  readonly providerId: string;
  readonly priority: number;
  readonly capabilities: ProviderCapabilities;
  private readonly keyPool: OpenAIKeyPool;
  /** The model the calls send; `undefined` when the host named none for OpenAI's endpoint. */
  private readonly model: string | undefined;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl?: typeof fetch;
  /** Whether `baseUrl` is a server of the host's own, which OpenAI's shutdown does not touch. */
  private readonly hostServer: boolean;
  private readonly healthProbe: NonNullable<OpenAIBatchTTSConfig['healthProbe']>;
  private readonly now: () => number;

  /**
   * Builds the provider. It does not throw with no `model`, so a host that builds its chain at start still starts;
   * the provider's id is then `openai-tts`, and with a model, which a server of the host's own always has,
   * `openai-<model>`.
   */
  constructor(config: OpenAIBatchTTSConfig) {
    const baseUrl = config.baseUrl?.trim() || undefined;
    this.hostServer = isCustomBaseUrl('openai', baseUrl);
    this.model = config.model || (this.hostServer ? 'tts-1' : undefined);
    this.now = config.now ?? (() => Date.now());
    this.baseUrl = baseUrl ?? 'https://api.openai.com/v1';
    this.timeoutMs = timeLimitMs(config.timeoutMs, DEFAULT_TIMEOUT_MS);
    this.fetchImpl = config.fetchImpl;
    this.providerId = config.providerId ?? (this.model ? `openai-${this.model}` : 'openai-tts');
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

  /**
   * Not ok, with no probe sent, for a provider that cannot speak: one built with no model, and one whose model has
   * reached its shutdown date. Otherwise the key is probed.
   */
  async healthCheck(): Promise<HealthCheckResult> {
    const refusal = this.refusal();
    if (refusal) return { ok: false, error: { class: 'unknown', message: refusal.message } };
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
   * Why the provider cannot speak now, or `undefined` when it can: no model was named, or the named model has reached
   * its shutdown date (`assertSpeechAvailable`, which reads the retirement table). A server of the host's own always can:
   * the dates in the table are OpenAI's.
   */
  private refusal(): Error | undefined {
    if (this.hostServer) return undefined;
    if (!this.model) return new Error(OPENAI_BATCH_TTS_NO_MODEL_MESSAGE);
    try {
      assertSpeechAvailable('openai', this.model, this.now(), 'provider', 'explicit');
      return undefined;
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
  }

  /** Valid OpenAI TTS voice names. */
  private static readonly VALID_VOICES = new Set([
    'nova', 'shimmer', 'echo', 'onyx', 'fable', 'alloy', 'ash', 'sage', 'coral',
  ]);

  /**
   * Synthesize complete text into audio via the OpenAI speech API.
   *
   * @param text - The text to synthesize.
   * @param config - Optional voice, format, and speed overrides.
   * @returns The synthesized audio buffer with metadata.
   * @throws {Error} Before any request: {@link OPENAI_BATCH_TTS_NO_MODEL_MESSAGE} when the provider was built with no
   *   model, and the retirement error from the shutdown date of the model it was built with.
   */
  async synthesize(text: string, config?: BatchTTSConfig): Promise<BatchTTSResult> {
    const refusal = this.refusal();
    if (refusal) throw refusal;

    // Validate voice name — if an external voice ID (e.g. ElevenLabs) is passed
    // via the fallback chain, fall back to 'nova' instead of sending it to OpenAI.
    const rawVoice = config?.voice ?? 'nova';
    const voice = OpenAIBatchTTS.VALID_VOICES.has(rawVoice) ? rawVoice : 'nova';
    const format = config?.format ?? 'mp3';

    const body: OpenAISpeechBody = {
      model: this.model as string,
      input: text,
      voice,
      response_format: format,
    };
    // Top-level speed stays authoritative; expressiveness.speed fills in
    // when absent. Speed is the ONLY prosody knob OpenAI supports — the
    // rest of TTSExpressiveness is ignored by design.
    const speed = config?.speed ?? config?.expressiveness?.speed;
    if (speed != null) body.speed = speed;

    const audio = await this.request(body, (status, detail) => `OpenAI TTS failed: ${status} ${detail.slice(0, 200)}`);
    const durationMs = Math.round((audio.byteLength / BYTES_PER_SEC_MP3) * 1000);

    return {
      audio,
      format,
      durationMs,
      provider: this.providerId,
      ...(speed != null ? { appliedExpressiveness: ['speed'] } : {}),
    };
  }

  /**
   * Sends the chosen model and voice unchanged through the key pool. Each attempt gets the full time limit.
   * @param endpoint - The full URL. Defaults to `{baseUrl}/audio/speech`.
   * @internal
   */
  async request(
    body: OpenAISpeechBody,
    formatError: (status: number, detail: string) => string,
    endpoint?: string,
  ): Promise<Buffer> {
    const payload = JSON.stringify(body);
    const { response: res, readErrorText } = await this.keyPool.fetch((key) =>
      (this.fetchImpl ?? fetch)(endpoint ?? `${this.baseUrl}/audio/speech`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: payload,
        // Armed for each key attempt, so a key refused late leaves the next key the whole timeout.
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    );

    if (!res.ok) {
      throw new Error(formatError(res.status, await readErrorText().catch(() => '')));
    }

    return Buffer.from(await res.arrayBuffer());
  }
}
