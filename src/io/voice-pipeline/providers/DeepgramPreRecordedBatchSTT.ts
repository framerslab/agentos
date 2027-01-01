/**
 * @module voice-pipeline/providers/DeepgramPreRecordedBatchSTT
 *
 * Batch (one-shot) speech-to-text via Deepgram's pre-recorded transcription
 * endpoint. Implements {@link IBatchSTT} for transcribing a complete audio
 * buffer (voice notes, uploaded clips) — the batch counterpart to the
 * streaming {@link DeepgramStreamingSTT}.
 *
 * Raw audio bytes ride in the request body with the source MIME in
 * `Content-Type` (no multipart). An empty transcript is a REAL result (the
 * clip was silent), surfaced as {@link EmptyTranscriptError} so a fallback
 * chain treats it as terminal rather than a provider failure.
 */

import type { ApiKeyPool, ApiKeyPoolConfig } from '../../../core/providers/ApiKeyPool.js';
import { DeepgramBatchSTTProvider } from '../../hearing/providers/DeepgramBatchSTTProvider.js';
import type { IBatchSTT, BatchSTTConfig, BatchSTTResult } from '../types.js';
import { timeLimitMs } from '../../../core/utils/timeLimit.js';
import { EmptyTranscriptError } from './BatchSTTFallback.js';

/** Injectable fetch for tests; defaults to the global. */
type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Configuration for the Deepgram pre-recorded batch STT provider. */
export interface DeepgramPreRecordedBatchSTTConfig {
  /** Deepgram API key. */
  apiKey: string;
  /** Options for this provider's Deepgram key pool, or an existing pool to share. */
  keyPool?: ApiKeyPoolConfig | ApiKeyPool;
  /** Model to use. @default 'nova-3' */
  model?: string;
  /** BCP-47 language hint. @default 'en' */
  language?: string;
  /** Add punctuation + capitalization so stored transcripts read naturally. @default true */
  smartFormat?: boolean;
  /**
   * Opt requests out of Deepgram's Model Improvement Program by sending
   * `mip_opt_out=true`: Deepgram keeps an opted-out request's data only for
   * the duration necessary to process the request. Off by default: Deepgram's
   * API reference asks callers to refer to its docs for pricing impacts before
   * setting it.
   * @default false
   */
  mipOptOut?: boolean;
  /** Base listen endpoint. @default 'https://api.deepgram.com/v1/listen' */
  baseUrl?: string;
  /** Per-request timeout. @default 30000 */
  timeoutMs?: number;
  /** Injectable fetch for tests. */
  fetchImpl?: FetchLike;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/** Transcribes a recorded clip and reports silence to the fallback chain. */
export class DeepgramPreRecordedBatchSTT implements IBatchSTT {
  readonly providerId = 'deepgram-prerecorded';
  private readonly hearing: DeepgramBatchSTTProvider;
  private readonly model: string;
  private readonly language: string;
  private readonly smartFormat: boolean;
  private readonly mipOptOut: boolean;

  constructor(config: DeepgramPreRecordedBatchSTTConfig) {
    this.hearing = new DeepgramBatchSTTProvider({
      apiKey: config.apiKey,
      keyPool: config.keyPool,
      endpoint: config.baseUrl,
      timeoutMs: timeLimitMs(config.timeoutMs, DEFAULT_TIMEOUT_MS),
      fetchImpl: config.fetchImpl as typeof fetch,
    });
    this.model = config.model ?? 'nova-3';
    this.language = config.language ?? 'en';
    this.smartFormat = config.smartFormat ?? true;
    this.mipOptOut = config.mipOptOut === true;
  }

  async transcribe(audio: Buffer, config?: BatchSTTConfig): Promise<BatchSTTResult> {
    const mimeType = config?.mimeType ?? 'audio/webm';
    const query: Record<string, string> = {
      model: config?.model ?? this.model,
      language: config?.language ?? this.language,
    };
    if (this.smartFormat) query.smart_format = 'true';
    if (this.mipOptOut) query.mip_opt_out = 'true';
    const data = await this.hearing.listen(audio, {
      query,
      mimeType,
      formatError: (status, body) => `deepgram_http_${status}${body ? `: ${body.slice(0, 240)}` : ''}`,
    });
    const transcript = (data.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? '').trim();
    if (!transcript) {
      throw new EmptyTranscriptError(this.providerId);
    }
    const duration = data.metadata?.duration ?? 0;
    return {
      transcript,
      durationMs: Math.round(duration * 1000),
      provider: this.providerId,
    };
  }
}
