import type {
  SpeechSynthesisOptions,
  SpeechSynthesisResult,
  SpeechVoice,
  TextToSpeechProvider,
} from '../types.js';
import type { ApiKeyPool, ApiKeyPoolConfig } from '../../../core/providers/ApiKeyPool.js';
import { DeepgramAuraBatchTTS } from '../../voice-pipeline/providers/DeepgramAuraBatchTTS.js';

/**
 * Configuration for the {@link DeepgramTextToSpeechProvider}.
 *
 * @see https://developers.deepgram.com/docs/text-to-speech
 */
export interface DeepgramTextToSpeechProviderConfig {
  /** Deepgram API key. Sent as `Authorization: Token <apiKey>`. */
  apiKey: string;
  /** Options for this provider's Deepgram key pool, or an existing pool to share. */
  keyPool?: ApiKeyPoolConfig | ApiKeyPool;
  /**
   * Base URL for the Deepgram API.
   * @default 'https://api.deepgram.com/v1'
   */
  baseUrl?: string;
  /** Time in milliseconds for each key attempt, including the upload. @default 60000 */
  timeoutMs?: number;
  /**
   * Send `mip_opt_out=true` on every chunk to opt out of Deepgram's Model Improvement Program.
   * Deepgram keeps an opted-out request's data only for the time needed to process it.
   * Check the pricing implications before enabling this option.
   * @default false
   */
  mipOptOut?: boolean;
  /**
   * Default Aura voice model.
   * @default 'aura-2-thalia-en'
   */
  voice?: string;
  /** Custom fetch implementation for dependency injection in tests. */
  fetchImpl?: typeof fetch;
}

/**
 * Static catalog of the Aura-2 English voices (ids confirmed against the
 * Deepgram TTS models docs). Aura also ships Spanish / Dutch / French /
 * German / Italian / Japanese voices; the English set covers the wilds
 * narrator + companion profiles.
 */
const AURA_VOICES: readonly SpeechVoice[] = [
  { id: 'aura-2-thalia-en', name: 'Thalia', gender: 'female', provider: 'deepgram-aura', lang: 'en-US', isDefault: true },
  { id: 'aura-2-andromeda-en', name: 'Andromeda', gender: 'female', provider: 'deepgram-aura', lang: 'en-US' },
  { id: 'aura-2-helena-en', name: 'Helena', gender: 'female', provider: 'deepgram-aura', lang: 'en-US' },
  { id: 'aura-2-iris-en', name: 'Iris', gender: 'female', provider: 'deepgram-aura', lang: 'en-US' },
  { id: 'aura-2-vesta-en', name: 'Vesta', gender: 'female', provider: 'deepgram-aura', lang: 'en-US' },
  { id: 'aura-2-apollo-en', name: 'Apollo', gender: 'male', provider: 'deepgram-aura', lang: 'en-US' },
  { id: 'aura-2-arcas-en', name: 'Arcas', gender: 'male', provider: 'deepgram-aura', lang: 'en-US' },
  { id: 'aura-2-aries-en', name: 'Aries', gender: 'male', provider: 'deepgram-aura', lang: 'en-US' },
  { id: 'aura-2-atlas-en', name: 'Atlas', gender: 'male', provider: 'deepgram-aura', lang: 'en-US' },
  { id: 'aura-2-odysseus-en', name: 'Odysseus', gender: 'male', provider: 'deepgram-aura', lang: 'en-US' },
  { id: 'aura-2-orpheus-en', name: 'Orpheus', gender: 'male', provider: 'deepgram-aura', lang: 'en-US' },
  { id: 'aura-2-zeus-en', name: 'Zeus', gender: 'male', provider: 'deepgram-aura', lang: 'en-US' },
];

/** Map a synthesis output format to the Deepgram `encoding` + response MIME. */
function encodingFor(format: string | undefined): { encoding: string; mime: string } {
  switch (format) {
    case 'opus':
      // Aura returns Opus in an Ogg container.
      return { encoding: 'opus', mime: 'audio/ogg;codecs=opus' };
    case 'wav':
    case 'pcm':
      // The request sends only `encoding`, so Aura returns headerless
      // linear16 PCM (no WAV/RIFF header) — audio/L16 is the honest type.
      return { encoding: 'linear16', mime: 'audio/L16' };
    case 'flac':
      return { encoding: 'flac', mime: 'audio/flac' };
    default:
      return { encoding: 'mp3', mime: 'audio/mpeg' };
  }
}

/**
 * Text-to-speech provider backed by the Deepgram Aura `/v1/speak` REST API.
 *
 * ## API Contract
 *
 * - **Endpoint:** `POST {baseUrl}/speak?model={voice}&encoding={enc}`
 * - **Authentication:** `Authorization: Token <apiKey>`
 * - **Request body:** `{ text }`
 * - **Response:** Raw audio bytes (`audio/mpeg` for mp3)
 *
 * Aura caps a request at 2000 characters, so longer text is chunked at
 * sentence boundaries and the audio buffers are concatenated.
 *
 * @example
 * ```ts
 * const provider = new DeepgramTextToSpeechProvider({
 *   apiKey: process.env.DEEPGRAM_API_KEY!,
 *   voice: 'aura-2-arcas-en',
 * });
 * const result = await provider.synthesize('Hello there!');
 * ```
 */
export class DeepgramTextToSpeechProvider implements TextToSpeechProvider {
  public readonly id = 'deepgram-aura';
  public readonly displayName = 'Deepgram Aura';
  public readonly supportsStreaming = true;

  private readonly batch: DeepgramAuraBatchTTS;

  constructor(private readonly config: DeepgramTextToSpeechProviderConfig) {
    this.batch = new DeepgramAuraBatchTTS({
      apiKey: config.apiKey,
      keyPool: config.keyPool,
      baseUrl: config.baseUrl,
      fetchImpl: config.fetchImpl,
      mipOptOut: config.mipOptOut,
      timeoutMs: config.timeoutMs,
    });
  }

  getProviderName(): string {
    return this.displayName;
  }

  async synthesize(
    text: string,
    options: SpeechSynthesisOptions = {}
  ): Promise<SpeechSynthesisResult> {
    const voice = options.voice ?? this.config.voice ?? 'aura-2-thalia-en';
    const { encoding, mime } = encodingFor(options.outputFormat);
    const audioBuffer = await this.batch.speak(text, {
      voice: encodeURIComponent(voice),
      encoding,
      concurrency: 1,
      formatError: (status, body) => `Deepgram Aura synthesis failed (${status}): ${body}`,
    });

    return {
      audioBuffer,
      mimeType: mime,
      cost: 0, // Cost tracking is handled at a higher layer.
      voiceUsed: voice,
      providerName: this.displayName,
      usage: {
        characters: text.length,
        modelUsed: voice,
      },
    };
  }

  /** Returns the static Aura-2 voice catalog (a shallow copy). */
  async listAvailableVoices(): Promise<SpeechVoice[]> {
    return [...AURA_VOICES];
  }
}
