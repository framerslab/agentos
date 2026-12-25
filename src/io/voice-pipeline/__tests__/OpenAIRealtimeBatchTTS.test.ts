/**
 * @module voice-pipeline/__tests__/OpenAIRealtimeBatchTTS
 *
 * Runs the real provider, and under it the real Realtime session, against a scripted socket handed in through
 * `socketFactory`. The socket answers as OpenAI's Realtime API does: `session.created` once the session listens,
 * `session.updated` for a `session.update`, and for a `response.create` the reply its script holds
 * (`response.created`, the audio frames, the transcript, `response.done`).
 *
 * No test here opens a network socket or calls the vendor.
 */

import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { BatchTTSFallback } from '../providers/BatchTTSFallback.js';
import {
  OPENAI_REALTIME_SAMPLE_RATE_HZ,
  OPENAI_REALTIME_VOICES,
  OpenAIRealtimeBatchTTS,
  openAIRealtimeVoiceFor,
  wavFromPcm16Mono,
  type OpenAIRealtimeBatchTTSConfig,
} from '../providers/OpenAIRealtimeBatchTTS.js';
import type { StreamingSocketFactory } from '../providers/streamingSocket.js';
import { VoicePipelineError } from '../VoicePipelineError.js';
import type { BatchTTSResult, IBatchTTS } from '../types.js';

/** A frame on the socket, either way. */
type Frame = Record<string, any>;

/** What the scripted server answers a `response.create` with. */
interface Reply {
  /** The reply's audio, one `response.output_audio.delta` a frame, in this order. */
  frames?: Buffer[];
  /** The model's transcript of its audio. Left out, the reply carries none. */
  transcript?: string;
  /** The status of the reply's `response.done`. @default 'completed' */
  status?: string;
  statusDetails?: Frame | null;
  /** The `usage` of the reply's `response.done`. */
  usage?: Frame;
  /** Answer `response.created` and nothing after it. */
  silent?: boolean;
}

const OPEN = 1;
const CLOSED = 3;

class ScriptedSocket extends EventEmitter {
  /** `WebSocket.OPEN` until the session closes the socket. */
  readyState = OPEN;
  /** Every frame the session sent, in order. */
  readonly sent: Frame[] = [];
  /** How many times the session closed the socket. */
  closes = 0;
  private greeted = false;

  constructor(
    readonly url: string,
    private readonly reply: Reply
  ) {
    super();
    // The session attaches its listeners after the factory returns, so the greeting waits for the one that reads it.
    this.on('newListener', (event: string | symbol) => {
      if (event !== 'message' || this.greeted) return;
      this.greeted = true;
      queueMicrotask(() => this.deliver({ type: 'session.created', session: {} }));
    });
  }

  send(data: string): void {
    const frame = JSON.parse(data) as Frame;
    this.sent.push(frame);
    queueMicrotask(() => this.answer(frame));
  }

  close(): void {
    this.closes += 1;
    if (this.readyState !== OPEN) return;
    this.readyState = CLOSED;
    queueMicrotask(() => this.emit('close', 1000));
  }

  terminate(): void {
    this.close();
  }

  /** The frames the session sent of one type. */
  sentOf(type: string): Frame[] {
    return this.sent.filter((frame) => frame.type === type);
  }

  private deliver(frame: Frame): void {
    if (this.readyState === OPEN) this.emit('message', JSON.stringify(frame));
  }

  private answer(frame: Frame): void {
    if (frame.type === 'session.update') {
      this.deliver({ type: 'session.updated', session: frame.session });
      return;
    }
    if (frame.type !== 'response.create') return;
    const id = 'resp_1';
    const metadata = frame.response?.metadata ?? null;
    this.deliver({ type: 'response.created', response: { id, status: 'in_progress', metadata } });
    if (this.reply.silent) return;
    for (const pcm of this.reply.frames ?? []) {
      this.deliver({ type: 'response.output_audio.delta', response_id: id, delta: pcm.toString('base64') });
    }
    if (this.reply.transcript !== undefined) {
      this.deliver({
        type: 'response.output_audio_transcript.done',
        response_id: id,
        item_id: 'item_1',
        content_index: 0,
        transcript: this.reply.transcript,
      });
    }
    this.deliver({
      type: 'response.done',
      response: {
        id,
        status: this.reply.status ?? 'completed',
        status_details: this.reply.statusDetails ?? null,
        metadata,
        ...(this.reply.usage ? { usage: this.reply.usage } : {}),
      },
    });
  }
}

/** A provider whose every session runs on a scripted socket, and the sockets it opened. */
function scripted(reply: Reply, config: Partial<OpenAIRealtimeBatchTTSConfig> = {}) {
  const sockets: ScriptedSocket[] = [];
  const socketFactory: StreamingSocketFactory = (url) => {
    const socket = new ScriptedSocket(url, reply);
    sockets.push(socket);
    return socket as unknown as ReturnType<StreamingSocketFactory>;
  };
  const tts = new OpenAIRealtimeBatchTTS({ apiKey: 'test-key', socketFactory, ...config });
  return { tts, sockets };
}

/** What a call rejected with, or `undefined` when it resolved. */
async function failureOf(call: Promise<unknown>): Promise<unknown> {
  return call.then(
    () => undefined,
    (err: unknown) => err
  );
}

/** Three frames of PCM, each filled with its own byte, so a frame missing or out of order changes the bytes. */
const FRAMES = [Buffer.alloc(1600, 0x11), Buffer.alloc(2400, 0x22), Buffer.alloc(800, 0x33)];
/** The frames in order: 4,800 bytes, 2,400 samples, a tenth of a second at 24 kHz. */
const PCM = Buffer.concat(FRAMES);

describe('OpenAIRealtimeBatchTTS against a scripted Realtime socket', () => {
  describe('the clip', () => {
    it('returns one WAV clip: a RIFF header, then the PCM of every frame in order, with what was spoken', async () => {
      const { tts, sockets } = scripted({ frames: FRAMES, transcript: 'Hello there.' });

      const clip = await tts.synthesize('Hello there.');

      expect(clip.format).toBe('wav');
      expect(clip.provider).toBe('openai-realtime-batch');
      expect(clip.audio.byteLength).toBe(44 + PCM.byteLength);
      expect(clip.audio.subarray(0, 4).toString('ascii')).toBe('RIFF');
      expect(clip.audio.readUInt32LE(4)).toBe(36 + PCM.byteLength);
      expect(clip.audio.subarray(8, 16).toString('ascii')).toBe('WAVEfmt ');
      expect(clip.audio.readUInt32LE(16)).toBe(16);
      expect(clip.audio.readUInt16LE(20)).toBe(1);
      expect(clip.audio.readUInt16LE(22)).toBe(1);
      expect(clip.audio.readUInt32LE(24)).toBe(24_000);
      expect(clip.audio.readUInt32LE(28)).toBe(48_000);
      expect(clip.audio.readUInt16LE(32)).toBe(2);
      expect(clip.audio.readUInt16LE(34)).toBe(16);
      expect(clip.audio.subarray(36, 40).toString('ascii')).toBe('data');
      expect(clip.audio.readUInt32LE(40)).toBe(PCM.byteLength);
      expect(clip.audio.subarray(44).equals(PCM)).toBe(true);
      expect(clip.durationMs).toBe(100);
      expect(clip.spoken).toEqual({ transcript: 'Hello there.', verdict: { match: true, ratio: 1 } });
      expect(sockets).toHaveLength(1);
    });

    it('opens one session on the default model, asks for one reply out of band, and closes the session', async () => {
      const { tts, sockets } = scripted({ frames: FRAMES, transcript: 'Hello there.' });

      await tts.synthesize('Hello there.');

      const socket = sockets[0]!;
      expect(new URL(socket.url).searchParams.get('model')).toBe('gpt-realtime-2.1-mini');
      expect(socket.sent.map((frame) => frame.type)).toEqual(['session.update', 'response.create']);
      expect(socket.sentOf('session.update')[0]!.session.audio.output).toEqual({
        voice: 'marin',
        format: { type: 'audio/pcm', rate: 24_000 },
      });
      const response = socket.sentOf('response.create')[0]!.response;
      expect(response.conversation).toBe('none');
      expect(response.input).toEqual([]);
      expect(response.instructions).toContain('Hello there.');
      expect(socket.closes).toBe(1);
    });

    it('takes a configured model', async () => {
      const { tts, sockets } = scripted({ frames: FRAMES, transcript: 'Hello there.' }, { model: 'gpt-realtime-2.1' });

      await tts.synthesize('Hello there.');

      expect(tts.model).toBe('gpt-realtime-2.1');
      expect(new URL(sockets[0]!.url).searchParams.get('model')).toBe('gpt-realtime-2.1');
    });

    it('returns the PCM alone for format pcm', async () => {
      const { tts } = scripted({ frames: FRAMES, transcript: 'Hello there.' });

      const clip = await tts.synthesize('Hello there.', { format: 'pcm' });

      expect(clip.format).toBe('pcm');
      expect(clip.audio.equals(PCM)).toBe(true);
      expect(clip.durationMs).toBe(100);
    });

    it.each(['mp3', 'opus'] as const)('returns the bytes of the encoder and format %s when one is configured', async (format) => {
      const encode = vi.fn(async (_pcm: Buffer, _sampleRateHz: number, asked: 'mp3' | 'opus') =>
        Buffer.from(`${asked}-bytes`)
      );
      const { tts } = scripted({ frames: FRAMES, transcript: 'Hello there.' }, { encode });

      const clip = await tts.synthesize('Hello there.', { format });

      expect(clip.format).toBe(format);
      expect(clip.audio.toString()).toBe(`${format}-bytes`);
      expect(clip.durationMs).toBe(100);
      expect(encode).toHaveBeenCalledTimes(1);
      const [pcm, sampleRateHz, asked] = encode.mock.calls[0]!;
      expect(pcm.equals(PCM)).toBe(true);
      expect(sampleRateHz).toBe(OPENAI_REALTIME_SAMPLE_RATE_HZ);
      expect(sampleRateHz).toBe(24_000);
      expect(asked).toBe(format);
    });

    it.each(['mp3', 'opus'] as const)('returns WAV, and says so, for format %s with no encoder', async (format) => {
      const { tts } = scripted({ frames: FRAMES, transcript: 'Hello there.' });

      const clip = await tts.synthesize('Hello there.', { format });

      expect(clip.format).toBe('wav');
      expect(clip.audio.subarray(0, 4).toString('ascii')).toBe('RIFF');
      expect(clip.audio.subarray(44).equals(PCM)).toBe(true);
    });

    it('returns WAV and leaves the encoder alone for a call that names no format', async () => {
      const encode = vi.fn(async () => Buffer.from('encoded'));
      const { tts } = scripted({ frames: FRAMES, transcript: 'Hello there.' }, { encode });

      const clip = await tts.synthesize('Hello there.');

      expect(clip.format).toBe('wav');
      expect(encode).not.toHaveBeenCalled();
    });

    it('fails the call when the encoder fails, with the session closed', async () => {
      const encode = vi.fn(async (): Promise<Buffer> => {
        throw new Error('lame is not installed');
      });
      const { tts, sockets } = scripted({ frames: FRAMES, transcript: 'Hello there.' }, { encode });

      const failure = await failureOf(tts.synthesize('Hello there.', { format: 'mp3' }));

      expect(failure).toBeInstanceOf(VoicePipelineError);
      expect((failure as VoicePipelineError).message).toBe(
        'OpenAI Realtime audio could not be encoded as mp3: lame is not installed'
      );
      expect((failure as VoicePipelineError).retryable).toBe(false);
      expect(sockets[0]!.closes).toBe(1);
    });

    it('drops a stray last byte, which is no sample', async () => {
      const { tts } = scripted({ frames: [Buffer.alloc(480, 0x11), Buffer.alloc(1, 0x7f)], transcript: 'Hello there.' });

      const clip = await tts.synthesize('Hello there.', { format: 'pcm' });

      expect(clip.audio.equals(Buffer.alloc(480, 0x11))).toBe(true);
      expect(clip.durationMs).toBe(10);
    });

    it('reports the tokens of the reply when its response.done carries them', async () => {
      const { tts } = scripted({
        frames: FRAMES,
        transcript: 'Hello there.',
        usage: {
          total_tokens: 151,
          input_tokens: 42,
          output_tokens: 109,
          input_token_details: { text_tokens: 42, audio_tokens: 0, cached_tokens: 0 },
          output_token_details: { text_tokens: 9, audio_tokens: 100 },
        },
      });

      const clip = await tts.synthesize('Hello there.');

      expect(clip.usage).toEqual({ textTokens: 42, audioTokens: 100 });
    });

    it('reports no usage when the reply carries none', async () => {
      const { tts } = scripted({ frames: FRAMES, transcript: 'Hello there.' });

      const clip = await tts.synthesize('Hello there.');

      expect(clip.usage).toBeUndefined();
      expect('usage' in clip).toBe(false);
    });

    it('reports no speed, expressiveness or direction as applied: the session sends none', async () => {
      const { tts, sockets } = scripted({ frames: FRAMES, transcript: 'Hello there.' });

      const clip = await tts.synthesize('Hello there.', {
        speed: 1.5,
        expressiveness: { speed: 1.2, stability: 0.4, instructions: 'whisper' },
        direction: { emotion: 'calm', pace: 'slow' },
      });

      expect(clip.appliedExpressiveness).toBeUndefined();
      expect(clip.appliedDirection).toBeUndefined();
      expect(JSON.stringify(sockets[0]!.sent)).not.toMatch(/speed|whisper|calm/);
    });

    it('opens a session of its own for each call', async () => {
      const { tts, sockets } = scripted({ frames: FRAMES, transcript: 'Hello there.' });

      const clips = await Promise.all([tts.synthesize('Hello there.'), tts.synthesize('Hello there.')]);

      expect(clips.map((clip) => clip.audio.subarray(44).equals(PCM))).toEqual([true, true]);
      expect(sockets).toHaveLength(2);
      expect(sockets.map((socket) => socket.closes)).toEqual([1, 1]);
    });
  });

  describe('what was spoken', () => {
    it('throws for a reply whose transcript is other words, with the session closed', async () => {
      const { tts, sockets } = scripted({ frames: FRAMES, transcript: 'I cannot help with that request.' });

      const failure = await failureOf(tts.synthesize('Hello there.'));

      expect(failure).toBeInstanceOf(VoicePipelineError);
      expect(failure).toMatchObject({
        kind: 'tts',
        provider: 'openai-realtime-batch',
        errorClass: 'service',
        retryable: true,
      });
      const message = (failure as VoicePipelineError).message;
      expect(message).toBe('OpenAI Realtime reply did not read its text: its transcript shares 0% of the words');
      expect(message).not.toContain('Hello there');
      expect(message).not.toContain('cannot help');
      expect(sockets[0]!.closes).toBe(1);
    });

    it('returns a clip that reads part of the text, with a verdict that says so', async () => {
      const { tts } = scripted({ frames: FRAMES, transcript: 'We meet by the old bridge.' });

      const clip = await tts.synthesize('We meet by the old bridge before noon.');

      expect(clip.audio.subarray(44).equals(PCM)).toBe(true);
      expect(clip.spoken?.transcript).toBe('We meet by the old bridge.');
      expect(clip.spoken?.verdict.match).toBe(false);
      expect(clip.spoken?.verdict.ratio).toBeCloseTo(0.75, 5);
    });

    it('returns a clip that reads exactly half of the words', async () => {
      const { tts } = scripted({ frames: FRAMES, transcript: 'red green' });

      const clip = await tts.synthesize('red green blue gold');

      expect(clip.spoken).toEqual({ transcript: 'red green', verdict: { match: false, ratio: 0.5 } });
    });

    it('throws for a clip that reads under half of the words', async () => {
      const { tts } = scripted({ frames: FRAMES, transcript: 'red green' });

      const failure = await failureOf(tts.synthesize('red green blue gold pink'));

      expect(failure).toBeInstanceOf(VoicePipelineError);
      expect((failure as VoicePipelineError).message).toBe(
        'OpenAI Realtime reply did not read its text: its transcript shares 40% of the words'
      );
    });

    it('throws for a reply that carries no transcript', async () => {
      const { tts, sockets } = scripted({ frames: FRAMES });

      const failure = await failureOf(tts.synthesize('Hello there.'));

      expect(failure).toBeInstanceOf(VoicePipelineError);
      expect((failure as VoicePipelineError).message).toMatch(/no transcript/);
      expect(sockets[0]!.closes).toBe(1);
    });

    it('returns what an incomplete reply said of a long text, flagged by its verdict', async () => {
      const { tts } = scripted({
        frames: FRAMES,
        transcript: 'red green blue',
        status: 'incomplete',
        statusDetails: { type: 'incomplete', reason: 'max_output_tokens' },
      });

      const clip = await tts.synthesize('red green blue gold');

      expect(clip.spoken?.verdict.match).toBe(false);
      expect(clip.spoken?.verdict.ratio).toBeCloseTo(0.75, 5);
    });

    it('compares digits with digits alone when no language is named', async () => {
      const { tts } = scripted({ frames: FRAMES, transcript: 'We meet at three.' });

      const clip = await tts.synthesize('We meet at 3.');

      expect(clip.spoken?.verdict.match).toBe(false);
      expect(clip.spoken?.verdict.ratio).toBeCloseTo(0.75, 5);
    });

    it('reads a number in words as its digits in the language the provider is given', async () => {
      const { tts } = scripted({ frames: FRAMES, transcript: 'We meet at three.' }, { language: 'en' });

      const clip = await tts.synthesize('We meet at 3.');

      expect(clip.spoken?.verdict).toEqual({ match: true, ratio: 1 });
    });

    it('reads a number in words as its digits in the language a call names', async () => {
      const { tts } = scripted({ frames: FRAMES, transcript: 'We meet at three.' });

      const clip = await tts.synthesize('We meet at 3.', { providerOptions: { language: 'en' } });

      expect(clip.spoken?.verdict).toEqual({ match: true, ratio: 1 });
    });
  });

  describe('a reply that fails', () => {
    it('throws the error of a failed reply, with the session closed', async () => {
      const { tts, sockets } = scripted({
        frames: FRAMES,
        transcript: 'Hello there.',
        status: 'failed',
        statusDetails: { type: 'failed', error: { type: 'server_error', message: 'The model could not finish the reply' } },
      });

      const failure = await failureOf(tts.synthesize('Hello there.'));

      expect(failure).toBeInstanceOf(VoicePipelineError);
      expect(failure).toMatchObject({ kind: 'tts', provider: 'openai-realtime-batch' });
      expect((failure as VoicePipelineError).message).toBe('The model could not finish the reply');
      expect(sockets[0]!.closes).toBe(1);
    });

    it('throws for a reply that ends with no audio', async () => {
      const { tts, sockets } = scripted({ frames: [], transcript: 'Hello there.' });

      const failure = await failureOf(tts.synthesize('Hello there.'));

      expect(failure).toBeInstanceOf(VoicePipelineError);
      expect(failure).toMatchObject({ errorClass: 'service', retryable: true });
      expect((failure as VoicePipelineError).message).toBe('OpenAI Realtime reply ended without audio');
      expect(sockets[0]!.closes).toBe(1);
    });

    it('throws when a reply sends nothing for the timeout, and cuts the reply', async () => {
      const { tts, sockets } = scripted({ silent: true }, { responseTimeoutMs: 30 });

      const failure = await failureOf(tts.synthesize('Hello there.'));

      expect(failure).toBeInstanceOf(VoicePipelineError);
      expect((failure as VoicePipelineError).message).toBe('OpenAI Realtime response sent nothing for 30 ms');
      expect(sockets[0]!.sentOf('response.cancel')).toEqual([{ type: 'response.cancel', response_id: 'resp_1' }]);
      expect(sockets[0]!.closes).toBe(1);
    });

    it('throws for an empty text before any session opens', async () => {
      const { tts, sockets } = scripted({ frames: FRAMES, transcript: 'Hello there.' });

      const failure = await failureOf(tts.synthesize('  \n'));

      expect(failure).toBeInstanceOf(VoicePipelineError);
      expect((failure as VoicePipelineError).message).toBe('OpenAI Realtime TTS has no text to read');
      expect(sockets).toEqual([]);
    });

    it('throws an auth error with no key, before any socket opens', async () => {
      // The address answers nothing: a call that reached the socket would fail as a network error, not as auth.
      const tts = new OpenAIRealtimeBatchTTS({ apiKey: '', baseUrl: 'ws://127.0.0.1:9', connectTimeoutMs: 200 });

      const failure = await failureOf(tts.synthesize('Hello there.'));

      expect(failure).toBeInstanceOf(VoicePipelineError);
      expect(failure).toMatchObject({ errorClass: 'auth', retryable: false });
      expect((failure as VoicePipelineError).message).toBe('OpenAI Realtime TTS has no api key available');
    });

    it('lets a batch chain move on to its next provider', async () => {
      const { tts } = scripted({ frames: FRAMES, transcript: 'I cannot help with that request.' });
      const next: IBatchTTS = {
        providerId: 'next-provider',
        synthesize: async (): Promise<BatchTTSResult> => ({
          audio: Buffer.from('next'),
          format: 'mp3',
          durationMs: 1,
          provider: 'next-provider',
        }),
      };

      const clip = await new BatchTTSFallback([tts, next]).synthesize('Hello there.');

      expect(clip.provider).toBe('next-provider');
    });
  });

  describe('voices', () => {
    it('lists the Realtime voices', () => {
      expect([...OPENAI_REALTIME_VOICES]).toEqual([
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
      ]);
    });

    it.each([
      ['nova', 'marin'],
      ['onyx', 'cedar'],
      ['fable', 'ballad'],
      ['alloy', 'alloy'],
      ['ash', 'ash'],
      ['ballad', 'ballad'],
      ['coral', 'coral'],
      ['echo', 'echo'],
      ['sage', 'sage'],
      ['shimmer', 'shimmer'],
      ['verse', 'verse'],
      ['marin', 'marin'],
      ['cedar', 'cedar'],
      ['Cedar', 'cedar'],
      [' NOVA ', 'marin'],
      ['21m00Tcm4TlvDq8ikWAM', 'marin'],
      ['aura-2-thalia-en', 'marin'],
      ['constructor', 'marin'],
      ['', 'marin'],
    ])('reads voice %j as %s', (voice, realtime) => {
      expect(openAIRealtimeVoiceFor(voice)).toBe(realtime);
    });

    it('reads no voice as marin', () => {
      expect(openAIRealtimeVoiceFor()).toBe('marin');
      expect(openAIRealtimeVoiceFor(undefined)).toBe('marin');
      expect(openAIRealtimeVoiceFor(null)).toBe('marin');
    });

    it.each([
      ['nova', 'marin'],
      ['onyx', 'cedar'],
      ['fable', 'ballad'],
      ['sage', 'sage'],
      ['21m00Tcm4TlvDq8ikWAM', 'marin'],
    ])('opens the session for voice %s with the Realtime voice %s', async (voice, realtime) => {
      const { tts, sockets } = scripted({ frames: FRAMES, transcript: 'Hello there.' });

      await tts.synthesize('Hello there.', { voice });

      expect(sockets[0]!.sentOf('session.update')[0]!.session.audio.output.voice).toBe(realtime);
    });
  });

  describe('as a provider', () => {
    it('states what it is: one-shot, last in a chain by default', () => {
      const tts = new OpenAIRealtimeBatchTTS({ apiKey: 'test-key' });

      expect(tts.providerId).toBe('openai-realtime-batch');
      expect(tts.model).toBe('gpt-realtime-2.1-mini');
      expect(tts.priority).toBe(90);
      expect(tts.capabilities.streaming).toBe(false);
      expect(tts.capabilities.latencyClass).toBe('batch');
      expect(tts.capabilities.languages).toEqual(['*']);
    });

    it('takes a priority and capability overrides', () => {
      const tts = new OpenAIRealtimeBatchTTS({ apiKey: 'test-key', priority: 15, capabilities: { costTier: 'standard' } });

      expect(tts.priority).toBe(15);
      expect(tts.capabilities.costTier).toBe('standard');
      expect(tts.capabilities.streaming).toBe(false);
    });

    it('answers a health check from the probe, with no session', async () => {
      const healthy = scripted({}, { healthProbe: async () => ({ ok: true, status: 200, latencyMs: 12 }) });
      const refused = scripted({}, { healthProbe: async () => ({ ok: false, status: 401, latencyMs: 50 }) });

      expect(await healthy.tts.healthCheck()).toEqual({ ok: true, latencyMs: 12 });
      expect(await refused.tts.healthCheck()).toEqual({
        ok: false,
        latencyMs: 50,
        error: { class: 'auth', message: 'HTTP 401' },
      });
      expect(healthy.sockets).toEqual([]);
      expect(refused.sockets).toEqual([]);
    });

    it('answers a health check not ok with no key', async () => {
      const tts = new OpenAIRealtimeBatchTTS({ apiKey: '' });

      expect(await tts.healthCheck()).toEqual({ ok: false, error: { class: 'auth', message: 'no api key available' } });
    });

    it('is exported from the providers entry, with its voices and its WAV writer', async () => {
      const entry = (await import('../providers/index.js')) as Record<string, unknown>;

      expect(entry.OpenAIRealtimeBatchTTS).toBe(OpenAIRealtimeBatchTTS);
      expect(entry.OPENAI_REALTIME_VOICES).toBe(OPENAI_REALTIME_VOICES);
      expect(entry.openAIRealtimeVoiceFor).toBe(openAIRealtimeVoiceFor);
      expect(entry.wavFromPcm16Mono).toBe(wavFromPcm16Mono);
    });
  });
});

describe('wavFromPcm16Mono', () => {
  it('writes a 44-byte header for no samples', () => {
    const wav = wavFromPcm16Mono(Buffer.alloc(0), 24_000);

    expect(wav.byteLength).toBe(44);
    expect(wav.readUInt32LE(4)).toBe(36);
    expect(wav.readUInt32LE(40)).toBe(0);
  });

  it('writes the rate it is given', () => {
    const wav = wavFromPcm16Mono(Buffer.alloc(4, 1), 16_000);

    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt32LE(28)).toBe(32_000);
    expect(wav.subarray(44).equals(Buffer.alloc(4, 1))).toBe(true);
  });
});
