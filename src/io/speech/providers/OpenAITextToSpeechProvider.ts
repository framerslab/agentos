import type {
  SpeechSynthesisOptions,
  SpeechSynthesisResult,
  SpeechVoice,
  TextToSpeechProvider,
} from '../types.js';
import { OpenAIKeyPool, type OpenAIKeyPoolOptions } from '../../../core/providers/OpenAIKeyPool.js';
import { isQuotaError } from '../../../core/providers/quotaErrors.js';

/** The refusal `synthesize()` throws when neither the call nor the provider names a model. */
const NO_MODEL_MESSAGE =
  'OpenAI TTS has no model to send: OpenAI shuts down tts-1, tts-1-hd and gpt-4o-mini-tts on 2027-01-06, ' +
  'and AgentOS names none of them by itself. Pass `model` to synthesize() or to the provider, or set ' +
  'OPENAI_TTS_DEFAULT_MODEL for SpeechRuntime, to use one until then. OpenAIRealtimeTTS speaks through ' +
  'their replacement, gpt-realtime-2.1-mini.';

/**
 * Configuration for the {@link OpenAITextToSpeechProvider}.
 *
 * @see {@link OpenAITextToSpeechProvider} for usage examples
 * @see https://platform.openai.com/docs/api-reference/audio/createSpeech
 */
export interface OpenAITextToSpeechProviderConfig {
  /**
   * OpenAI API key used for authentication.
   * A single key or a comma-separated list.
   */
  apiKey: string;
  /** Selection strategy for a comma-separated key list. */
  keyPool?: OpenAIKeyPoolOptions;

  /**
   * Base URL for the OpenAI API. Override for proxies, Azure OpenAI, or
   * compatible third-party endpoints.
   * @default 'https://api.openai.com/v1'
   */
  baseUrl?: string;

  /**
   * Model sent to `/v1/audio/speech` when a call names none: `tts-1` (lower
   * latency), `tts-1-hd` (higher quality) or `gpt-4o-mini-tts`.
   *
   * OpenAI shuts down `tts-1`, `tts-1-hd` and `gpt-4o-mini-tts` on 2027-01-06.
   * The replacement it names, `gpt-realtime-2.1-mini`, runs only on the Realtime
   * API (`OpenAIRealtimeTTS`) and is not accepted by `/v1/audio/speech`, which
   * this provider calls. The provider names no model by itself: with none here
   * and none in a call's options, `synthesize()` refuses before any request.
   */
  model?: string;

  /**
   * Default voice identifier. See `OPENAI_VOICES` for available options.
   * @default 'nova'
   */
  voice?: string;

  /**
   * Custom fetch implementation for dependency injection in tests.
   * @default globalThis.fetch
   */
  fetchImpl?: typeof fetch;
}

/**
 * Static catalog of built-in OpenAI TTS voices.
 *
 * These voices are available for both `tts-1` and `tts-1-hd` models.
 * `'nova'` is marked as default because it provides a good balance of
 * naturalness and clarity across languages.
 *
 * @see https://platform.openai.com/docs/guides/text-to-speech/voice-options
 */
const OPENAI_VOICES: readonly SpeechVoice[] = [
  { id: 'alloy', name: 'Alloy', provider: 'openai-tts', lang: 'various', isDefault: false },
  { id: 'echo', name: 'Echo', provider: 'openai-tts', lang: 'various', isDefault: false },
  { id: 'fable', name: 'Fable', provider: 'openai-tts', lang: 'various', isDefault: false },
  { id: 'onyx', name: 'Onyx', provider: 'openai-tts', lang: 'various', isDefault: false },
  { id: 'nova', name: 'Nova', provider: 'openai-tts', lang: 'various', isDefault: true },
  { id: 'shimmer', name: 'Shimmer', provider: 'openai-tts', lang: 'various', isDefault: false },
];

/**
 * Maps an OpenAI output format identifier to its corresponding MIME type.
 *
 * OpenAI TTS supports multiple output formats. The default is MP3, which
 * provides good quality at reasonable file sizes. PCM returns raw 24kHz
 * 16-bit little-endian audio (MIME type `audio/L16`).
 *
 * @param format - The OpenAI output format string (e.g. `'mp3'`, `'opus'`).
 * @returns The corresponding MIME type string.
 *
 * @example
 * ```ts
 * mimeTypeForOutput('opus'); // 'audio/opus'
 * mimeTypeForOutput(undefined); // 'audio/mpeg' (default)
 * ```
 */
function mimeTypeForOutput(format: string | undefined): string {
  switch (format) {
    case 'opus':
      return 'audio/opus';
    case 'aac':
      return 'audio/aac';
    case 'flac':
      return 'audio/flac';
    case 'wav':
      return 'audio/wav';
    case 'pcm':
      return 'audio/L16'; // Raw 24kHz 16-bit little-endian mono
    default:
      return 'audio/mpeg'; // MP3 is the default format
  }
}

/**
 * Text-to-speech provider that uses the OpenAI TTS API.
 *
 * ## API Contract
 *
 * - **Endpoint:** `POST {baseUrl}/audio/speech`
 * - **Authentication:** `Authorization: Bearer <apiKey>`
 * - **Content-Type:** `application/json`
 * - **Request body:** `{ model, voice, input, response_format, speed }`
 * - **Response:** Raw audio bytes in the requested format
 *
 * ## Models
 *
 * - `tts-1` — Optimized for real-time, lower latency, slightly lower quality
 * - `tts-1-hd` — Higher quality at the cost of additional latency
 * - `gpt-4o-mini-tts`
 *
 * OpenAI shuts down all three on 2027-01-06. The provider sends the model the
 * call or its config names and names none by itself.
 *
 * ## Voice Listing
 *
 * OpenAI's voice catalog is static (6 voices), so `listAvailableVoices()`
 * returns a hardcoded list from `OPENAI_VOICES` without making an API call.
 *
 * @see {@link OpenAITextToSpeechProviderConfig} for configuration options
 * @see {@link OpenAIWhisperSpeechToTextProvider} for the corresponding STT provider
 *
 * @example
 * ```ts
 * const provider = new OpenAITextToSpeechProvider({
 *   apiKey: process.env.OPENAI_API_KEY!,
 *   model: 'tts-1',
 *   voice: 'nova',
 * });
 * const result = await provider.synthesize('Hello!', { speed: 1.1 });
 * ```
 */
export class OpenAITextToSpeechProvider implements TextToSpeechProvider {
  /** Unique provider identifier used for registration and resolution. */
  public readonly id = 'openai-tts';

  /** Human-readable display name for UI and logging. */
  public readonly displayName = 'OpenAI TTS';

  /**
   * Streaming is supported — the OpenAI API streams audio bytes as they
   * are generated, enabling low-latency playback pipelines.
   */
  public readonly supportsStreaming = true;

  /** Fetch implementation — injected for testability, defaults to global fetch. */
  private readonly fetchImpl: typeof fetch;

  /** API key pool for round-robin rotation and quota failover. */
  private readonly keyPool: OpenAIKeyPool;

  /**
   * Creates a new OpenAITextToSpeechProvider.
   *
   * @param config - Provider configuration including API key and optional defaults.
   *
   * @example
   * ```ts
   * const provider = new OpenAITextToSpeechProvider({
   *   apiKey: 'sk-xxxx',
   *   model: 'tts-1-hd',
   *   voice: 'shimmer',
   * });
   * ```
   */
  constructor(private readonly config: OpenAITextToSpeechProviderConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.keyPool = new OpenAIKeyPool(config.apiKey, this.id, config.keyPool);
  }

  /**
   * Returns the human-readable provider name.
   *
   * @returns The display name string `'OpenAI TTS'`.
   *
   * @example
   * ```ts
   * provider.getProviderName(); // 'OpenAI TTS'
   * ```
   */
  getProviderName(): string {
    return this.displayName;
  }

  /**
   * Synthesizes speech from text using the OpenAI TTS API.
   *
   * @param text - The text to convert to audio. Maximum 4096 characters.
   * @param options - Optional synthesis settings including voice, model,
   *   output format, and speed (0.25–4.0 range).
   * @returns A promise resolving to the audio buffer and metadata.
   * @throws {Error} When neither `options.model` nor the provider's `model` names
   *   a model; no request is sent.
   * @throws {Error} When the OpenAI API returns a non-2xx status code.
   *   Common causes: invalid API key (401), rate limit (429), text too long (400).
   *
   * @example
   * ```ts
   * const result = await provider.synthesize('Hello world', {
   *   voice: 'alloy',
   *   speed: 1.2,
   *   outputFormat: 'opus',
   * });
   * ```
   */
  async synthesize(
    text: string,
    options: SpeechSynthesisOptions = {}
  ): Promise<SpeechSynthesisResult> {
    // Resolve options with fallback chain: per-call options > config > defaults.
    // The model has no library default (see OpenAITextToSpeechProviderConfig.model).
    const model = options.model || this.config.model;
    if (!model) throw new Error(NO_MODEL_MESSAGE);
    const voice = options.voice ?? this.config.voice ?? 'nova';
    const outputFormat = options.outputFormat ?? 'mp3';

    const url = `${this.config.baseUrl ?? 'https://api.openai.com/v1'}/audio/speech`;
    const body = JSON.stringify({
      model,
      voice,
      input: text,
      response_format: outputFormat,
      speed: options.speed,
    });
    const { response, readErrorText } = await this.keyPool.fetch((key) =>
      this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body,
      })
    );

    if (!response.ok) {
      const message = await readErrorText();
      throw new Error(`OpenAI TTS synthesis failed (${response.status}): ${message}`);
    }

    const audioBuffer = Buffer.from(await response.arrayBuffer());
    return {
      audioBuffer,
      mimeType: mimeTypeForOutput(outputFormat),
      cost: 0, // Cost tracking is handled at a higher layer
      voiceUsed: voice,
      providerName: this.displayName,
      usage: {
        characters: text.length,
        modelUsed: model,
      },
    };
  }

  /**
   * Returns the static list of available OpenAI TTS voices.
   *
   * Unlike other providers (ElevenLabs, Azure) that require an API call to
   * list voices, OpenAI's voice catalog is fixed and hardcoded. This method
   * returns a shallow copy to prevent external mutation.
   *
   * @returns A promise resolving to the 6 built-in OpenAI voice options.
   *
   * @example
   * ```ts
   * const voices = await provider.listAvailableVoices();
   * const defaultVoice = voices.find(v => v.isDefault); // 'nova'
   * ```
   */
  async listAvailableVoices(): Promise<SpeechVoice[]> {
    // Return a shallow copy to prevent external mutation of the static catalog
    return [...OPENAI_VOICES];
  }
}
