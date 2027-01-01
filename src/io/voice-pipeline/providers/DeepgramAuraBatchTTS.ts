/**
 * @module voice-pipeline/providers/DeepgramAuraBatchTTS
 *
 * Batch text-to-speech via Deepgram Aura's REST API (`POST /v1/speak`).
 * Implements {@link IBatchTTS} for one-shot narration synthesis.
 *
 * Aura caps a single request at 2000 characters, so longer text is split
 * at sentence boundaries via {@link chunkForAura} and the returned audio
 * buffers are concatenated. MP3 is frame-based, so naive concatenation of
 * per-chunk MP3 byte streams plays back as one continuous clip.
 *
 * Uses global `fetch`, a key pool with credential failover, a bounded
 * per-request `AbortSignal.timeout`, and an injectable health probe.
 */

import { timeLimitMs } from '../../../core/utils/timeLimit.js';
import type { IBatchTTS, BatchTTSConfig, BatchTTSResult } from '../types.js';
import type { ApiKeyPool, ApiKeyPoolConfig } from '../../../core/providers/ApiKeyPool.js';
import {
  createDeepgramKeyPool,
  deepgramHealthProbe,
  drawDeepgramKey,
  fetchWithDeepgramKey,
} from './deepgramKeyPool.js';
import {
  fetchWithSpeechKeyFailover,
  parseSpeechKeys,
  type SpeechKeyFailoverEvent,
} from './speechKeyPool.js';
import {
  defaultCapabilities,
  type HealthyProvider,
  type HealthCheckResult,
  type ProviderCapabilities,
} from '../HealthyProvider.js';
import { VoicePipelineError } from '../VoicePipelineError.js';

/** Deepgram REST base. */
const BASE_URL = 'https://api.deepgram.com/v1';
/** Default Aura-2 voice (clear, confident feminine American). */
const DEFAULT_VOICE = 'aura-2-thalia-en';
/** Aura hard limit: 2000 characters per `/v1/speak` request. */
const MAX_CHARS = 2000;
/**
 * Cap on simultaneous chunk requests. Chunks synthesize concurrently for
 * latency, but an unbounded fan-out on a very long input would burst many
 * calls through the shared key pool at once and trip Deepgram's rate limit
 * (misread as quota exhaustion → keys cooled down). 4 keeps typical
 * narration fully parallel while bounding the worst case.
 */
const MAX_SYNTHESIZE_CONCURRENCY = 4;
/** A stalled request ends so the chain can try the next provider. */
const DEFAULT_TIMEOUT_MS = 60_000;
/** Approx MP3 bytes/sec at Aura's default bitrate — used only for a duration estimate. */
const BYTES_PER_SEC_MP3 = 16_000;
/** Aura's default linear16 (raw PCM) sample rate; bytes/sec = rate * 2 (16-bit). */
const DEFAULT_PCM_SAMPLE_RATE = 24_000;

/** Configuration for the Deepgram Aura batch TTS provider. */
export interface DeepgramAuraBatchTTSConfig {
  /** Deepgram API key. */
  apiKey: string;
  /** Options for this provider's Deepgram key pool, or an existing pool to share. */
  keyPool?: ApiKeyPoolConfig | ApiKeyPool;
  /** Default Aura voice model. @default 'aura-2-thalia-en' */
  voice?: string;
  /** Base URL for the Deepgram API. @default 'https://api.deepgram.com/v1' */
  baseUrl?: string;
  /** Time in milliseconds for each key attempt, including the upload. @default 60000 */
  timeoutMs?: number;
  /**
   * Opt every request out of Deepgram's Model Improvement Program by sending
   * `mip_opt_out=true`: Deepgram keeps an opted-out request's data only for
   * the duration necessary to process the request. Off by default: Deepgram's
   * API reference asks callers to refer to its docs for pricing impacts before
   * setting it. A single request can opt out with
   * `providerOptions.mip_opt_out: true`; a request's `false` does not undo
   * this option.
   * @default false
   */
  mipOptOut?: boolean;
  /** Append `opt_out=true` on `/speak` requests when required by caller policy. @default false */
  optOut?: boolean;
  /**
   * When true, rotate keys only on account credit/auth refusals (leaving `429`
   * request-pace answers on the active account) and report 1-based slot moves
   * via {@link onKeyFailover}.
   */
  accountFailoverOnly?: boolean;
  /** Injectable fetch transport for tests. */
  fetchImpl?: typeof fetch;
  /** Called with 1-based list slots (never any key) when an account is set aside. */
  onKeyFailover?: (event: SpeechKeyFailoverEvent) => void;
  /** Chain priority. Lower values are tried first. @default 70 */
  priority?: number;
  /** Optional capability overrides. */
  capabilities?: Partial<ProviderCapabilities>;
  /** Injectable health probe for tests. */
  healthProbe?: (apiKey: string) => Promise<{ ok: boolean; status: number; latencyMs: number }>;
}

/**
 * Split `text` into chunks no longer than `max` characters, preferring a
 * sentence boundary (`". "`) and falling back to the nearest whitespace,
 * then a hard cut. Short text returns a single-element array unchanged.
 */
export function chunkForAura(text: string, max = MAX_CHARS): string[] {
  if (text.length <= max) return [text];
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    // Search for a boundary within [0, max-1] so the chunk — including the
    // boundary character at `cut` — never exceeds `max`. Aura rejects a
    // request over 2000 characters, so an off-by-one here is a hard failure.
    let cut = rest.lastIndexOf('. ', max - 1);
    if (cut < max * 0.5) cut = rest.lastIndexOf(' ', max - 1);
    if (cut <= 0) {
      // No sentence/space boundary in range — hard-cut at exactly max.
      chunks.push(rest.slice(0, max).trim());
      rest = rest.slice(max).trim();
    } else {
      chunks.push(rest.slice(0, cut + 1).trim());
      rest = rest.slice(cut + 1).trim();
    }
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/**
 * One-shot TTS provider backed by the Deepgram Aura `/v1/speak` endpoint.
 * Accepts complete text and returns a finished audio buffer.
 */
export class DeepgramAuraBatchTTS implements IBatchTTS, HealthyProvider {
  readonly providerId = 'deepgram-aura';
  readonly priority: number;
  readonly capabilities: ProviderCapabilities;
  private readonly keyPool: ApiKeyPool;
  private readonly parsedKeys: readonly string[];
  private readonly voice: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly mipOptOut: boolean;
  private readonly optOut: boolean;
  private readonly accountFailoverOnly: boolean;
  private readonly fetchImpl?: typeof fetch;
  private readonly onKeyFailover?: (event: SpeechKeyFailoverEvent) => void;
  private readonly healthProbe: NonNullable<DeepgramAuraBatchTTSConfig['healthProbe']>;

  constructor(config: DeepgramAuraBatchTTSConfig) {
    const target = { baseUrl: config.baseUrl, fetchImpl: config.fetchImpl };
    this.parsedKeys = parseSpeechKeys(config.apiKey);
    this.keyPool = createDeepgramKeyPool(config.apiKey, config.keyPool, target);
    this.voice = config.voice ?? DEFAULT_VOICE;
    this.baseUrl = config.baseUrl ?? BASE_URL;
    this.timeoutMs = timeLimitMs(config.timeoutMs, DEFAULT_TIMEOUT_MS);
    this.mipOptOut = config.mipOptOut === true;
    this.optOut = config.optOut === true;
    this.accountFailoverOnly = config.accountFailoverOnly === true;
    this.fetchImpl = config.fetchImpl;
    this.onKeyFailover = config.onKeyFailover;
    this.priority = config.priority ?? 70;
    this.healthProbe = config.healthProbe ?? ((key) => deepgramHealthProbe(key, target));
    this.capabilities = defaultCapabilities({
      languages: ['*'],
      streaming: false,
      costTier: 'cheap',
      latencyClass: 'batch',
      ...(config.capabilities ?? {}),
    });
  }

  async healthCheck(): Promise<HealthCheckResult> {
    if (!this.keyPool.hasKeys) {
      return { ok: false, error: { class: 'auth', message: 'no api key available' } };
    }
    try {
      const res = await this.healthProbe(await drawDeepgramKey(this.keyPool));
      if (res.ok) return { ok: true, latencyMs: res.latencyMs };
      const classified = VoicePipelineError.classifyError(new Error(`HTTP ${res.status}`), {
        kind: 'tts',
        provider: this.providerId,
      });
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
      return { ok: false, error: { class: classified.errorClass, message: classified.message } };
    }
  }

  /**
   * Synthesize complete text into audio via the Deepgram Aura speak API.
   * Splits text over 2000 chars into multiple requests and concatenates.
   *
   * Expressiveness note: Deepgram Aura exposes NO prosody parameters
   * (model + encoding only), so any {@link BatchTTSConfig.expressiveness}
   * or providerOptions prosody knobs are deliberately ignored and
   * `appliedExpressiveness` is never set on the result. Callers that need
   * expressive rendering should compose speed client-side or route to a
   * prosody-capable provider (ElevenLabs, OpenAI speed).
   *
   * @param text - The text to synthesize.
   * @param config - Optional voice and format overrides.
   * @returns The synthesized audio buffer with metadata.
   */
  async synthesize(text: string, config?: BatchTTSConfig): Promise<BatchTTSResult> {
    const voice = config?.voice ?? this.voice;
    const format = config?.format ?? 'mp3';
    // Aura encodings: mp3, opus, linear16 (raw PCM). Map our format union.
    const encoding = format === 'mp3' ? 'mp3' : format === 'opus' ? 'opus' : 'linear16';
    const audio = await this.speak(text, {
      voice: new URLSearchParams({ model: voice }).toString().slice('model='.length),
      encoding,
      mipOptOut: config?.providerOptions?.mip_opt_out === true,
      optOut: config?.providerOptions?.opt_out === true,
      signal: config?.signal,
    });
    // Raw PCM (linear16) is uncompressed at sampleRate * 2 bytes/sec (16-bit);
    // mp3/opus are compressed, estimated at BYTES_PER_SEC_MP3.
    const bytesPerSec = format === 'pcm' ? DEFAULT_PCM_SAMPLE_RATE * 2 : BYTES_PER_SEC_MP3;
    const durationMs = Math.round((audio.byteLength / bytesPerSec) * 1000);
    return { audio, format, durationMs, provider: this.providerId };
  }

  /**
   * Splits the text with `chunkForAura`, limits simultaneous requests and joins the audio in text order.
   * @internal
   */
  async speak(text: string, request: {
    /** Encoded model value. The pipeline uses URLSearchParams and the speech runtime uses encodeURIComponent. */
    voice: string;
    encoding: string;
    /** Opts this text out. The provider's own choice applies to every text. */
    mipOptOut?: boolean;
    /** The same rule applies to `opt_out`. */
    optOut?: boolean;
    signal?: AbortSignal;
    /** Maximum simultaneous chunk requests. @default 4 */
    concurrency?: number;
    /** Formats a refusal. The default includes the status and the first 200 characters of the body. */
    formatError?: (status: number, body: string) => string;
  }): Promise<Buffer> {
    const params = new URLSearchParams({ encoding: request.encoding });
    if (this.mipOptOut || request.mipOptOut === true) params.set('mip_opt_out', 'true');
    if (this.optOut || request.optOut === true) params.set('opt_out', 'true');
    const url = `${this.baseUrl}/speak?model=${request.voice}&${params.toString()}`;
    const concurrency = request.concurrency ?? MAX_SYNTHESIZE_CONCURRENCY;

    const chunks = chunkForAura(text);
    // The runtime sends one chunk at a time. Pipeline workers share a cursor
    // and write each result at its input index even when replies arrive out of order.
    const buffers: Buffer[] = new Array(chunks.length);
    let cursor = 0;
    const workers = Array.from(
      { length: Math.min(concurrency, chunks.length) },
      async () => {
        for (let i = cursor++; i < chunks.length; i = cursor++) {
          buffers[i] = await this.synthesizeOne(chunks[i], url, request.signal, request.formatError);
        }
      },
    );
    await Promise.all(workers);

    return Buffer.concat(buffers);
  }

  private async synthesizeOne(
    text: string,
    url: string,
    callerSignal?: AbortSignal,
    formatError: (status: number, body: string) => string = (status, body) =>
      `Deepgram Aura TTS failed: ${status} ${body.slice(0, 200)}`,
  ): Promise<Buffer> {
    const fetchFn = this.fetchImpl ?? fetch;
    const doFetch = (key: string) =>
      fetchFn(url, {
        method: 'POST',
        headers: { Authorization: `Token ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: callerSignal
          ? AbortSignal.any([callerSignal, AbortSignal.timeout(this.timeoutMs)])
          : AbortSignal.timeout(this.timeoutMs),
      });

    const res = this.accountFailoverOnly
      ? await fetchWithSpeechKeyFailover({
          provider: 'deepgram',
          pool: this.keyPool,
          keys: this.parsedKeys,
          signal: callerSignal,
          send: doFetch,
          formatError,
          onKeyFailover: this.onKeyFailover,
        })
      : await fetchWithDeepgramKey(this.keyPool, doFetch, formatError);

    return Buffer.from(await res.arrayBuffer());
  }
}
