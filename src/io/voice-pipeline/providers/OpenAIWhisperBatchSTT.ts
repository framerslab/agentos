/**
 * @module voice-pipeline/providers/OpenAIWhisperBatchSTT
 *
 * Batch speech-to-text via OpenAI's transcription endpoint. Implements
 * {@link IBatchSTT} using a multipart upload of the complete audio buffer.
 * The default model is `gpt-transcribe`, which OpenAI recommends for recorded
 * speech; OpenAI removes `whisper-1` from the API on 2027-02-26.
 * Positioned as a fallback behind {@link DeepgramPreRecordedBatchSTT} in a
 * {@link BatchSTTFallback} chain.
 *
 * An empty transcript surfaces as {@link EmptyTranscriptError} (silence is a
 * real result, not a provider failure).
 */

import type { IBatchSTT, BatchSTTConfig, BatchSTTResult } from '../types.js';
import { OpenAIKeyPool, type OpenAIKeyPoolOptions } from '../../../core/providers/OpenAIKeyPool.js';
import {
  OpenAIWhisperSpeechToTextProvider,
  transcriptionForm,
} from '../../hearing/providers/OpenAIWhisperSpeechToTextProvider.js';
import { timeLimitMs } from '../../../core/utils/timeLimit.js';
import { EmptyTranscriptError } from './BatchSTTFallback.js';

/** Injectable fetch for tests; defaults to the global. */
type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

interface TranscriptionResponse {
  text?: string;
  /** Audio length in seconds, returned by `whisper-1` in `verbose_json`. */
  duration?: number;
  /** `gpt-transcribe` reports the audio length as `{ type: 'duration', seconds }`. */
  usage?: { type?: string; seconds?: number };
}

/** The model OpenAI recommends for transcribing recorded speech. */
const DEFAULT_MODEL = 'gpt-transcribe';

/** Configuration for the OpenAI batch STT provider. */
export interface OpenAIWhisperBatchSTTConfig {
  /** OpenAI API key. */
  apiKey: string;
  /** Selection strategy for a comma-separated key list. */
  keyPool?: OpenAIKeyPoolOptions;
  /** Model to use. @default 'gpt-transcribe' */
  model?: string;
  /** BCP-47 language hint. @default 'en' */
  language?: string;
  /** Transcriptions endpoint. @default 'https://api.openai.com/v1/audio/transcriptions' */
  baseUrl?: string;
  /** Per-request timeout. @default 60000 */
  timeoutMs?: number;
  /** Injectable fetch for tests. */
  fetchImpl?: FetchLike;
}

const DEFAULT_BASE_URL = 'https://api.openai.com/v1/audio/transcriptions';
const DEFAULT_TIMEOUT_MS = 60_000;

/** Transcribes a recorded clip and reports silence to the fallback chain. */
export class OpenAIWhisperBatchSTT implements IBatchSTT {
  readonly providerId = 'openai-whisper';
  private readonly hearing: OpenAIWhisperSpeechToTextProvider;
  private readonly model: string;
  private readonly language: string;

  constructor(config: OpenAIWhisperBatchSTTConfig) {
    this.hearing = new OpenAIWhisperSpeechToTextProvider({
      apiKey: config.apiKey,
      endpoint: config.baseUrl ?? DEFAULT_BASE_URL,
      timeoutMs: timeLimitMs(config.timeoutMs, DEFAULT_TIMEOUT_MS),
      fetchImpl: config.fetchImpl as typeof fetch,
    }, new OpenAIKeyPool(config.apiKey, this.providerId, config.keyPool));
    this.model = config.model ?? DEFAULT_MODEL;
    this.language = config.language ?? 'en';
  }

  async transcribe(audio: Buffer, config?: BatchSTTConfig): Promise<BatchSTTResult> {
    const mimeType = config?.mimeType ?? 'audio/webm';
    const ext = mimeType.split('/')[1]?.split(';')[0] ?? 'webm';
    const model = config?.model ?? this.model;
    const language = config?.language ?? this.language;
    // OpenAI's gpt- transcription models answer in json and report the
    // duration under `usage`. Every other model, whisper-1 and a
    // whisper-compatible server's own included, answers in verbose_json,
    // which carries the duration.
    const form = transcriptionForm(
      { data: audio, mimeType, fileName: `voice-note.${ext}` },
      { model, language, responseFormat: model.startsWith('gpt-') ? 'json' : 'verbose_json' },
    );
    const res = await this.hearing.send(form, audio.byteLength, (status, body) =>
      `whisper_http_${status}${body ? `: ${body.slice(0, 240)}` : ''}`
    );

    const data = (await res.json()) as TranscriptionResponse;
    const transcript = (data.text ?? '').trim();
    if (!transcript) {
      throw new EmptyTranscriptError(this.providerId);
    }
    const usageSeconds = data.usage?.type === 'duration' ? data.usage.seconds : undefined;
    const duration = data.duration ?? usageSeconds ?? 0;
    return {
      transcript,
      durationMs: Math.round(duration * 1000),
      provider: this.providerId,
    };
  }
}
