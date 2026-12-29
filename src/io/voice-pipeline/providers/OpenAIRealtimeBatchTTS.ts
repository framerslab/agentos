/**
 * @module voice-pipeline/providers/OpenAIRealtimeBatchTTS
 *
 * One-shot text-to-speech through OpenAI's Realtime API: one text in, one finished clip out. Implements
 * {@link IBatchTTS}, so it stands where `OpenAIBatchTTS` stood in a `BatchTTSFallback`.
 *
 * OpenAI removes `tts-1`, `tts-1-hd` and `gpt-4o-mini-tts` on 6 January 2027 and names `gpt-realtime-2.1-mini` as their
 * replacement (https://developers.openai.com/api/docs/deprecations). That model is not served on `/v1/audio/speech`
 * (https://developers.openai.com/api/docs/guides/text-to-speech); it speaks only through the Realtime API. This provider
 * is the one-shot path on that API, built on {@link OpenAIRealtimeTTS}.
 *
 * One `synthesize()` opens one Realtime session, sends the text, gathers the reply's audio frames in order until the
 * reply has ended, and closes the session, also when the call throws. Calls share no session.
 *
 * The Realtime API returns 16-bit little-endian mono PCM at 24 kHz. A call gets that PCM (`format: 'pcm'`), a WAV file
 * of it (the 44-byte RIFF header and the PCM), or, for `'mp3'` and `'opus'`, the bytes of the host's `encode` function.
 * With no `encode`, a call that asks for `'mp3'` or `'opus'` gets WAV, and the result's `format` says `'wav'`: the
 * result always names what its bytes are.
 *
 * OpenAI does not promise that the model reads a text word for word. Every result carries what the model said, as its
 * own transcript of the audio, and how that compares with the text (`spoken`). A reply that shares under half of the
 * text's words is refused with an error, so a chain moves to its next provider. Two texts too long to compare whole
 * have no such share, only the least of it (`ratioIsFloor`); that clip is returned, flagged.
 */

import { OpenAIRealtimeTTS, openAIRealtimeSpeed, type OpenAIRealtimeReplyTranscript } from './OpenAIRealtimeTTS.js';
import type { StreamingSocketFactory } from './streamingSocket.js';
import type {
  BatchTTSConfig,
  BatchTTSResult,
  EncodedAudioChunk,
  IBatchTTS,
  StreamingTTSConfig,
} from '../types.js';
import { OpenAIConnectionRefusal, type OpenAIKeyPoolOptions } from '../../../core/providers/OpenAIKeyPool.js';
import {
  defaultCapabilities,
  type HealthyProvider,
  type HealthCheckResult,
  type ProviderCapabilities,
} from '../HealthyProvider.js';
import { VoicePipelineError, type HealthErrorClass } from '../VoicePipelineError.js';
import { spokenWords } from '../spokenMatch.js';

/**
 * The voices OpenAI's Realtime API speaks with
 * (https://developers.openai.com/api/docs/guides/realtime-conversations#voice-options, read 24 December 2026).
 */
export const OPENAI_REALTIME_VOICES = Object.freeze([
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'sage',
  'shimmer',
  'verse',
  'marin',
  'cedar',
] as const);

/** One of {@link OPENAI_REALTIME_VOICES}. */
export type OpenAIRealtimeVoice = (typeof OPENAI_REALTIME_VOICES)[number];

/** The voice a call gets when it names none, or names one no table knows. */
const FALLBACK_VOICE: OpenAIRealtimeVoice = 'marin';

/** The voices of `/v1/audio/speech` that the Realtime API lacks, and the Realtime voice each reads as. */
const SPEECH_ENDPOINT_VOICES: ReadonlyMap<string, OpenAIRealtimeVoice> = new Map<string, OpenAIRealtimeVoice>([
  ['nova', 'marin'],
  ['onyx', 'cedar'],
  ['fable', 'ballad'],
]);

/**
 * The Realtime voice a voice id is spoken with. A Realtime voice reads as itself, whatever its case. `nova`, `onyx`
 * and `fable`, which `/v1/audio/speech` has and the Realtime API lacks, read as `marin`, `cedar` and `ballad`. Any
 * other id, such as another vendor's voice passed down a chain, and no id at all, read as `marin`.
 *
 * @param voice - The voice id a caller asked for.
 * @returns The Realtime voice sent to OpenAI.
 */
export function openAIRealtimeVoiceFor(voice?: string | null): OpenAIRealtimeVoice {
  const id = typeof voice === 'string' ? voice.trim().toLowerCase() : '';
  return OPENAI_REALTIME_VOICES.find((name) => name === id) ?? SPEECH_ENDPOINT_VOICES.get(id) ?? FALLBACK_VOICE;
}

/** The sample rate of the Realtime API's `audio/pcm` output. */
export const OPENAI_REALTIME_SAMPLE_RATE_HZ = 24_000;

/** Bytes a sample: 16-bit, mono. */
const BYTES_PER_SAMPLE = 2;

/** The least share of words a reply's transcript and the text may hold in common, in order, for the clip to be returned. */
const MIN_SPOKEN_RATIO = 0.5;

/** Configuration for {@link OpenAIRealtimeBatchTTS}. */
export interface OpenAIRealtimeBatchTTSConfig {
  /**
   * OpenAI API key or comma-separated list. A key refused at the upgrade, at the session's setup or in the reply before
   * its audio, as one with no credit left is, gives way to the next.
   */
  apiKey: string;
  /** Selection strategy for a comma-separated key list. */
  keyPool?: OpenAIKeyPoolOptions;
  /** A Realtime model. @default 'gpt-realtime-2.1-mini' */
  model?: string;
  /** Realtime WebSocket URL, without query parameters. @default 'wss://api.openai.com/v1/realtime' */
  baseUrl?: string;
  /** Chain priority. Lower values are tried first. @default 90 */
  priority?: number;
  /** Optional capability overrides. */
  capabilities?: Partial<ProviderCapabilities>;
  /** Optional connecting socket factory, in place of `ws`. It supplies its own upgrade authentication. */
  socketFactory?: StreamingSocketFactory;
  /** How long a session may take to open before the call fails. @default 10000 */
  connectTimeoutMs?: number;
  /** How long a reply may go without a frame before the call fails. @default 30000 */
  responseTimeoutMs?: number;
  /**
   * The language the texts are in, a BCP-47 tag, read for the transcript check: with it a number the text writes in
   * digits compares with the same number in that language's words. A call's `providerOptions.language` takes its place
   * for that call. With neither, digits compare with digits alone.
   */
  language?: string;
  /**
   * Encodes the reply's PCM (16-bit little-endian, mono) for a call that asks for `'mp3'` or `'opus'`. With none, such
   * a call gets WAV. The provider adds no encoder of its own and no dependency.
   */
  encode?: (pcm: Buffer, sampleRateHz: number, format: 'mp3' | 'opus') => Promise<Buffer>;
  /** Injectable health probe for tests. */
  healthProbe?: (apiKey: string) => Promise<{ ok: boolean; status: number; latencyMs: number }>;
}

/**
 * A WAV file of 16-bit mono PCM: the 44-byte RIFF header, then the samples.
 *
 * @param pcm - The samples, 16-bit little-endian, mono.
 * @param sampleRateHz - The sample rate.
 * @returns The file's bytes.
 */
export function wavFromPcm16Mono(pcm: Buffer, sampleRateHz: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // the size of the format block
  header.writeUInt16LE(1, 20); // linear PCM
  header.writeUInt16LE(1, 22); // one channel
  header.writeUInt32LE(sampleRateHz, 24);
  header.writeUInt32LE(sampleRateHz * BYTES_PER_SAMPLE, 28); // bytes a second
  header.writeUInt16LE(BYTES_PER_SAMPLE, 32); // bytes a sample frame
  header.writeUInt16LE(16, 34); // bits a sample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, pcm]);
}

/** What the session of one attempt reported. */
interface Heard {
  /** The reply's audio frames, in order. */
  frames: Buffer[];
  /** Set by `'flush_complete'`: the reply ended and was spoken. */
  ended: boolean;
  /** The first `'error'`. */
  error?: Error;
  /** The reply's transcript and its verdict. */
  reply?: OpenAIRealtimeReplyTranscript;
}

/**
 * One-shot TTS over OpenAI's Realtime API.
 *
 * @example
 * ```ts
 * const tts = new OpenAIRealtimeBatchTTS({ apiKey: process.env.OPENAI_API_KEY! });
 * const clip = await tts.synthesize('Hello there.', { voice: 'cedar' });
 * // clip.format === 'wav'; clip.spoken?.verdict.match says whether every word was read.
 * ```
 *
 * @see {@link OpenAIRealtimeBatchTTSConfig} for its options.
 */
export class OpenAIRealtimeBatchTTS implements IBatchTTS, HealthyProvider {
  readonly providerId = 'openai-realtime-batch';
  readonly priority: number;
  readonly capabilities: ProviderCapabilities;
  /** The model the sessions speak with. */
  readonly model: string;
  /** One streaming provider for every call, so its key pool remembers a refused key. Each call opens a session of its own. */
  private readonly realtime: OpenAIRealtimeTTS;
  private readonly language: string | undefined;
  private readonly encode: OpenAIRealtimeBatchTTSConfig['encode'];
  /** Whether a call can authenticate: a key is configured, or a socket factory supplies the upgrade's authentication. */
  private readonly canAuthenticate: boolean;

  constructor(config: OpenAIRealtimeBatchTTSConfig) {
    this.canAuthenticate =
      config.socketFactory !== undefined ||
      String(config.apiKey ?? '').split(',').some((key) => key.trim().length > 0);
    this.model = config.model ?? 'gpt-realtime-2.1-mini';
    this.priority = config.priority ?? 90;
    this.capabilities = defaultCapabilities({
      languages: ['*'],
      streaming: false,
      costTier: 'premium',
      latencyClass: 'batch',
      ...(config.capabilities ?? {}),
    });
    this.language = config.language;
    this.encode = config.encode;
    this.realtime = new OpenAIRealtimeTTS({
      apiKey: config.apiKey,
      model: this.model,
      outputTranscript: true,
      responseTimeoutMs: config.responseTimeoutMs ?? 30_000,
      ...(config.keyPool ? { keyPool: config.keyPool } : {}),
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      ...(config.socketFactory ? { socketFactory: config.socketFactory } : {}),
      ...(config.connectTimeoutMs != null ? { connectTimeoutMs: config.connectTimeoutMs } : {}),
      ...(config.healthProbe ? { healthProbe: config.healthProbe } : {}),
    });
  }

  /** Probes the key as the streaming provider does: it opens no session and asks for no audio. */
  healthCheck(): Promise<HealthCheckResult> {
    return this.realtime.healthCheck();
  }

  /**
   * Speaks a text in one Realtime session and returns the finished clip.
   *
   * @param text - The text to read.
   * @param config - `voice` (mapped by {@link openAIRealtimeVoiceFor}), `format` and `speed`, else
   *   `expressiveness.speed`, clamped to 0.25 to 1.5 and reported in `appliedExpressiveness`. The rest of
   *   `expressiveness`, `direction` and `model` are not sent, and the result reports none of them applied.
   * @returns The clip, with `spoken` holding the model's transcript and its verdict. `spoken.verdict.match` is false,
   *   with `ratio` from 0.5 up, for a clip that reads part of the text, and false with `ratioIsFloor` for a text of
   *   more than a thousand words that was read with a difference near its start and another near its end.
   * @throws {VoicePipelineError} When the text has no words, no key is configured, `signal` was aborted before the
   *   call, no session opens (every key refused,
   *   a timeout), the connection is lost before the reply ends, the reply fails or ends with no audio, no transcript
   *   comes, the transcript shares under half of the text's words, or the encoder fails. What OpenAI refused, at the
   *   setup or in the reply, keeps its class: `quota` for a throttle or a spent quota, `auth` for a bad key, `service`
   *   for a server error.
   */
  async synthesize(text: string, config?: BatchTTSConfig): Promise<BatchTTSResult> {
    const asked = config?.providerOptions?.language;
    const language = typeof asked === 'string' && asked ? asked : this.language;
    // The transcript of a text with no words ("...", an emoji) matches nothing: refused here, not after a paid reply.
    if (spokenWords(text, language ?? 'und').length === 0) {
      throw this.failure('OpenAI Realtime TTS has no words to read', 'unknown', false);
    }
    // With no key the upgrade would go out unauthenticated and come back 401: refused here, before any socket opens.
    if (!this.canAuthenticate) throw this.failure('OpenAI Realtime TTS has no api key available', 'auth', false);
    // A call its caller has already given up opens no session and pays for no speech. A session that is open reads
    // its reply to the end, within `responseTimeoutMs`: `signal` is not watched after this point.
    if (config?.signal?.aborted) throw this.failure('OpenAI Realtime TTS call was cancelled before it began', 'unknown', false);

    const voice = openAIRealtimeVoiceFor(config?.voice);
    const speed = openAIRealtimeSpeed(config?.speed ?? config?.expressiveness?.speed);

    let heard: Heard;
    try {
      heard = await this.read(text, {
        voice,
        ...(language ? { language } : {}),
        ...(speed !== undefined ? { expressiveness: { speed } } : {}),
      });
    } catch (err) {
      throw this.classified(err);
    }

    // With no error and no end the connection is gone: whatever audio had come may be a cut clip.
    if (!heard.ended) throw this.failure('OpenAI Realtime connection was lost before the reply ended', 'network', true);
    const gathered = Buffer.concat(heard.frames);
    // A sample is two bytes: a stray last byte is no audio.
    const pcm = gathered.subarray(0, gathered.byteLength - (gathered.byteLength % BYTES_PER_SAMPLE));
    if (pcm.byteLength === 0) throw this.failure('OpenAI Realtime reply ended without audio', 'service', true);
    const reply = heard.reply;
    if (!reply || !reply.transcript.trim()) {
      throw this.failure('OpenAI Realtime reply carried no transcript to check its reading with', 'service', true);
    }
    // A floor says the least the two share, near 0 for a long text read with two words written another way: no reason to
    // refuse the clip, which carries the flag.
    const { match, ratio, ratioIsFloor } = reply.verdict;
    if (!match && !ratioIsFloor && ratio < MIN_SPOKEN_RATIO) {
      // The share only: never the text or the transcript.
      const share = Math.round(ratio * 100);
      throw this.failure(
        `OpenAI Realtime reply did not read its text: its transcript shares ${share}% of the words`,
        'service',
        true
      );
    }

    const textTokens = reply.usage?.inputTextTokens;
    const audioTokens = reply.usage?.outputAudioTokens;
    const result = (audio: Buffer, format: BatchTTSResult['format']): BatchTTSResult => ({
      audio,
      format,
      durationMs: Math.round((pcm.byteLength / (OPENAI_REALTIME_SAMPLE_RATE_HZ * BYTES_PER_SAMPLE)) * 1000),
      provider: this.providerId,
      ...(speed !== undefined ? { appliedExpressiveness: ['speed'] } : {}),
      spoken: { transcript: reply.transcript, verdict: reply.verdict },
      ...(textTokens !== undefined || audioTokens !== undefined
        ? {
            usage: {
              ...(textTokens !== undefined ? { textTokens } : {}),
              ...(audioTokens !== undefined ? { audioTokens } : {}),
            },
          }
        : {}),
    });

    const format = config?.format;
    if (format === 'pcm') return result(pcm, 'pcm');
    if ((format === 'mp3' || format === 'opus') && this.encode) {
      let encoded: Buffer;
      try {
        encoded = await this.encode(pcm, OPENAI_REALTIME_SAMPLE_RATE_HZ, format);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw this.failure(`OpenAI Realtime audio could not be encoded as ${format}: ${reason}`, 'unknown', false, err);
      }
      if (!encoded || encoded.byteLength === 0) {
        throw this.failure(
          `OpenAI Realtime audio could not be encoded as ${format}: the encoder returned no bytes`,
          'unknown',
          false
        );
      }
      return result(Buffer.from(encoded), format);
    }
    return result(wavFromPcm16Mono(pcm, OPENAI_REALTIME_SAMPLE_RATE_HZ), 'wav');
  }

  /**
   * Has the text read in one session. The whole reply is one attempt of the key pool, so a key that OpenAI refuses only
   * in the reply is marked and the next key reads the text in a session of its own. A reply refused after its audio
   * began is not read again: the key is marked and the call fails.
   *
   * @param text - The text to read.
   * @param options - The session's voice, language and speed.
   * @returns What the session reported of a reply that did not fail.
   */
  private read(text: string, options: StreamingTTSConfig): Promise<Heard> {
    return this.realtime.withSession(options, async (session) => {
      const heard: Heard = { frames: [], ended: false };
      session.on('audio', (chunk: EncodedAudioChunk) => {
        heard.frames.push(chunk.audio);
      });
      session.on('error', (err: Error) => {
        heard.error ??= err;
      });
      // A reply that ends `incomplete` warns and keeps what it said; its transcript decides what becomes of it.
      session.on('warning', () => {});
      session.on('reply_transcript', (reply: OpenAIRealtimeReplyTranscript) => {
        heard.reply = reply;
      });
      session.on('flush_complete', () => {
        heard.ended = true;
      });
      try {
        session.pushTokens(text);
        await session.flush();
      } finally {
        session.close();
      }
      const { error } = heard;
      if (error instanceof OpenAIConnectionRefusal && heard.frames.length > 0) {
        throw new OpenAIConnectionRefusal(error.message, error.refusal, true);
      }
      if (error) throw error;
      return heard;
    });
  }

  /** A failure this provider found itself: a reply with no audio, a reading that is not the text, an encoder that failed. */
  private failure(message: string, errorClass: HealthErrorClass, retryable: boolean, cause?: unknown): VoicePipelineError {
    return new VoicePipelineError({ kind: 'tts', provider: this.providerId, errorClass, message, retryable, cause });
  }

  /** A failure the session or its socket reported, with the class `VoicePipelineError.classifyError` reads from it. */
  private classified(err: unknown): VoicePipelineError {
    return VoicePipelineError.classifyError(err, { kind: 'tts', provider: this.providerId });
  }
}
