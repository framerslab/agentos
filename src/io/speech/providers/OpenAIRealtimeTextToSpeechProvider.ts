import type {
  SpeechSynthesisOptions,
  SpeechSynthesisResult,
  SpeechVoice,
  TextToSpeechProvider,
} from '../types.js';
import type { OpenAIKeyPoolOptions } from '../../../core/providers/OpenAIKeyPool.js';
import {
  OPENAI_REALTIME_VOICES,
  OpenAIRealtimeBatchTTS,
  openAIRealtimeVoiceFor,
} from '../../voice-pipeline/providers/OpenAIRealtimeBatchTTS.js';
import type { StreamingSocketFactory } from '../../voice-pipeline/providers/streamingSocket.js';
import type { BatchTTSSpoken } from '../../voice-pipeline/types.js';

/**
 * Configuration for the {@link OpenAIRealtimeTextToSpeechProvider}.
 */
export interface OpenAIRealtimeTextToSpeechProviderConfig {
  /** OpenAI API key used for authentication. A single key or a comma-separated list. */
  apiKey: string;
  /** Selection strategy for a comma-separated key list. */
  keyPool?: OpenAIKeyPoolOptions;
  /**
   * The Realtime model every call speaks with. `SpeechRuntime` reads it from `OPENAI_REALTIME_TTS_MODEL`.
   * @default 'gpt-realtime-2.1-mini'
   */
  model?: string;
  /**
   * The voice of a call that names none, mapped to a Realtime voice (`openAIRealtimeVoiceFor`). `SpeechRuntime` reads
   * it from `OPENAI_TTS_DEFAULT_VOICE`.
   * @default 'marin'
   */
  voice?: string;
  /** Realtime WebSocket URL, without query parameters. @default 'wss://api.openai.com/v1/realtime' */
  baseUrl?: string;
  /** Optional connecting socket factory, in place of `ws`. It supplies its own upgrade authentication. */
  socketFactory?: StreamingSocketFactory;
  /** How long a session may take to open before a call fails. @default 10000 */
  connectTimeoutMs?: number;
  /** How long a reply may go without a frame before a call fails. @default 30000 */
  responseTimeoutMs?: number;
}

/**
 * What `SpeechSynthesisResult.providerResponse` holds for a clip of the {@link OpenAIRealtimeTextToSpeechProvider}.
 */
export interface OpenAIRealtimeSpeechResponse {
  /**
   * The model's own transcript of the clip and how it compares with the text. OpenAI does not promise a reading word
   * for word: `spoken.verdict.match` is false, with `ratio` from 0.5 up, for a clip that reads part of the text.
   */
  spoken?: BatchTTSSpoken;
  /** The clip's sample rate. */
  sampleRateHz: number;
}

/**
 * Text-to-speech through OpenAI's Realtime API, for `SpeechRuntime`: the provider `openai-realtime`.
 *
 * OpenAI shuts down `tts-1`, `tts-1-hd` and `gpt-4o-mini-tts` on 6 January 2027
 * (https://developers.openai.com/api/docs/deprecations), and the replacement it names, `gpt-realtime-2.1-mini`, is not
 * served on `/v1/audio/speech`. This provider speaks with that model through the Realtime API, over
 * `OpenAIRealtimeBatchTTS`: one call opens one Realtime session and returns one finished clip.
 *
 * What a call gets:
 * - The clip is always a WAV file (16-bit mono PCM at 24 kHz behind a 44-byte RIFF header), and `mimeType` says
 *   `audio/wav`. `outputFormat` is not applied.
 * - The voice is mapped to a Realtime voice: `nova`, `onyx` and `fable` read as `marin`, `cedar` and `ballad`, and
 *   any other unknown id as `marin`. `voiceUsed` names the voice sent.
 * - The model is the provider's. A call's `model` is not applied, since another provider's model may reach this one
 *   down a fallback chain; `usage.modelUsed` names the model that spoke.
 * - `speed`, `pitch` and `volume` are not applied: the Realtime session has no control for them.
 * - `providerResponse.spoken` holds the model's transcript of the clip and its verdict. A reply that shares under
 *   half of the text's words is refused with an error.
 *
 * @example
 * ```ts
 * const provider = new OpenAIRealtimeTextToSpeechProvider({ apiKey: process.env.OPENAI_API_KEY! });
 * const result = await provider.synthesize('Hello there.', { voice: 'cedar' });
 * // result.mimeType === 'audio/wav'
 * ```
 */
export class OpenAIRealtimeTextToSpeechProvider implements TextToSpeechProvider {
  /** Unique provider identifier used for registration and resolution. */
  public readonly id = 'openai-realtime';

  /** Human-readable display name for UI and logging. */
  public readonly displayName = 'OpenAI Realtime TTS';

  /** A call returns one finished clip. */
  public readonly supportsStreaming = false;

  /** The Realtime model every call speaks with. */
  public readonly model: string;

  private readonly batch: OpenAIRealtimeBatchTTS;

  constructor(private readonly config: OpenAIRealtimeTextToSpeechProviderConfig) {
    this.batch = new OpenAIRealtimeBatchTTS({
      apiKey: config.apiKey,
      ...(config.model ? { model: config.model } : {}),
      ...(config.keyPool ? { keyPool: config.keyPool } : {}),
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      ...(config.socketFactory ? { socketFactory: config.socketFactory } : {}),
      ...(config.connectTimeoutMs != null ? { connectTimeoutMs: config.connectTimeoutMs } : {}),
      ...(config.responseTimeoutMs != null ? { responseTimeoutMs: config.responseTimeoutMs } : {}),
    });
    this.model = this.batch.model;
  }

  getProviderName(): string {
    return this.displayName;
  }

  /**
   * Speaks a text in one Realtime session and returns the clip as WAV.
   *
   * @param text - The text to read.
   * @param options - `voice` (mapped to a Realtime voice) and `languageCode` (read for the transcript check, so a
   *   number written in digits compares with the same number in words). The other options are not applied.
   * @returns The WAV clip, with the voice sent, the model that spoke and, in `providerResponse`, what was spoken.
   * @throws {VoicePipelineError} When no session opens, the reply fails or ends with no audio, or its transcript
   *   shares under half of the text's words.
   */
  async synthesize(text: string, options: SpeechSynthesisOptions = {}): Promise<SpeechSynthesisResult> {
    const voice = openAIRealtimeVoiceFor(options.voice || this.config.voice);
    const clip = await this.batch.synthesize(text, {
      voice,
      ...(options.languageCode ? { providerOptions: { language: options.languageCode } } : {}),
    });
    const providerResponse: OpenAIRealtimeSpeechResponse = {
      ...(clip.spoken ? { spoken: clip.spoken } : {}),
      sampleRateHz: 24_000,
    };
    return {
      audioBuffer: clip.audio,
      mimeType: 'audio/wav',
      cost: 0, // Cost tracking is handled at a higher layer
      durationSeconds: clip.durationMs / 1000,
      providerResponse,
      voiceUsed: voice,
      providerName: this.displayName,
      usage: {
        characters: text.length,
        modelUsed: this.model,
        ...(clip.usage?.textTokens !== undefined ? { textTokens: clip.usage.textTokens } : {}),
        ...(clip.usage?.audioTokens !== undefined ? { audioTokens: clip.usage.audioTokens } : {}),
      },
    };
  }

  /** The Realtime voices, with the provider's default voice marked. */
  async listAvailableVoices(): Promise<SpeechVoice[]> {
    const fallback = openAIRealtimeVoiceFor(this.config.voice);
    return OPENAI_REALTIME_VOICES.map((id) => ({
      id,
      name: id.charAt(0).toUpperCase() + id.slice(1),
      provider: this.id,
      lang: 'various',
      isDefault: id === fallback,
    }));
  }
}
