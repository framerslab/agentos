import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OpenAIRealtimeTextToSpeechProvider,
  type OpenAIRealtimeSpeechResponse,
  type OpenAIRealtimeTextToSpeechProviderConfig,
} from '../providers/OpenAIRealtimeTextToSpeechProvider.js';
import { VoicePipelineError } from '../../voice-pipeline/VoicePipelineError.js';
import { expectNoNetwork, refuseFetch } from '../../voice-pipeline/__tests__/no-network.js';
import {
  scriptedRealtimeSockets,
  type ScriptedReply,
} from '../../voice-pipeline/__tests__/scripted-realtime-socket.js';

vi.mock('ws', async () => (await import('../../voice-pipeline/__tests__/no-network.js')).refusedWs());

/**
 * The `openai-realtime` speech provider, run for real over the one-shot Realtime provider and its session, against a
 * scripted socket handed in through `socketFactory`. No test here opens a network socket or calls the vendor: `ws` builds
 * no socket and `fetch` sends nothing.
 */

/** Three frames of PCM, each filled with its own byte: 4,800 bytes, a tenth of a second at 24 kHz. */
const FRAMES = [Buffer.alloc(1600, 0x11), Buffer.alloc(2400, 0x22), Buffer.alloc(800, 0x33)];
const PCM = Buffer.concat(FRAMES);

/** A provider whose every session runs on a scripted socket, and the sockets it opened. */
function scripted(reply: ScriptedReply, config: Partial<OpenAIRealtimeTextToSpeechProviderConfig> = {}) {
  const { socketFactory, sockets } = scriptedRealtimeSockets(reply);
  const provider = new OpenAIRealtimeTextToSpeechProvider({ apiKey: 'test-key', socketFactory, ...config });
  return { provider, sockets };
}

/** The voice a socket's session was opened with. */
const sessionVoice = (socket: { sentOf(type: string): Array<Record<string, any>> }): unknown =>
  socket.sentOf('session.update')[0]!.session.audio.output.voice;

/** The model a socket was opened for. */
const socketModel = (socket: { url: string }): string | null => new URL(socket.url).searchParams.get('model');

describe('OpenAIRealtimeTextToSpeechProvider', () => {
  beforeEach(refuseFetch);
  afterEach(() => vi.unstubAllGlobals());

  it('reaches no network', expectNoNetwork);

  it('is the provider openai-realtime', () => {
    const provider = new OpenAIRealtimeTextToSpeechProvider({ apiKey: 'test-key' });

    expect(provider.id).toBe('openai-realtime');
    expect(provider.getProviderName()).toBe('OpenAI Realtime TTS');
    expect(provider.model).toBe('gpt-realtime-2.1-mini');
  });

  it('returns one WAV clip, says so in its mime type, and carries what was spoken', async () => {
    const { provider, sockets } = scripted({ frames: FRAMES, transcript: 'Hello there.' });

    const result = await provider.synthesize('Hello there.');

    expect(result.mimeType).toBe('audio/wav');
    expect(result.audioBuffer.byteLength).toBe(44 + PCM.byteLength);
    expect(result.audioBuffer.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(result.audioBuffer.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(result.audioBuffer.readUInt32LE(24)).toBe(24_000);
    expect(result.audioBuffer.subarray(44).equals(PCM)).toBe(true);
    expect(result.durationSeconds).toBe(0.1);
    expect(result.cost).toBe(0);
    expect(result.voiceUsed).toBe('marin');
    expect(result.providerName).toBe('OpenAI Realtime TTS');
    expect(result.usage).toEqual({ characters: 12, modelUsed: 'gpt-realtime-2.1-mini' });
    expect(result.providerResponse).toEqual({
      model: 'gpt-realtime-2.1-mini',
      spoken: { transcript: 'Hello there.', verdict: { match: true, ratio: 1 } },
      sampleRateHz: 24_000,
    });
    expect(sockets).toHaveLength(1);
    expect(socketModel(sockets[0]!)).toBe('gpt-realtime-2.1-mini');
    expect(sessionVoice(sockets[0]!)).toBe('marin');
    expect(sockets[0]!.closes).toBe(1);
  });

  it.each(['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'] as const)(
    'returns WAV for a call that asks for %s',
    async (outputFormat) => {
      const { provider } = scripted({ frames: FRAMES, transcript: 'Hello there.' });

      const result = await provider.synthesize('Hello there.', { outputFormat });

      expect(result.mimeType).toBe('audio/wav');
      expect(result.audioBuffer.subarray(0, 4).toString('ascii')).toBe('RIFF');
      expect(result.audioBuffer.subarray(44).equals(PCM)).toBe(true);
    }
  );

  it.each([
    ['nova', 'marin'],
    ['onyx', 'cedar'],
    ['fable', 'ballad'],
    ['shimmer', 'shimmer'],
    ['21m00Tcm4TlvDq8ikWAM', 'marin'],
  ])('speaks the voice %s of a call as the Realtime voice %s', async (voice, realtime) => {
    const { provider, sockets } = scripted({ frames: FRAMES, transcript: 'Hello there.' });

    const result = await provider.synthesize('Hello there.', { voice });

    expect(result.voiceUsed).toBe(realtime);
    expect(sessionVoice(sockets[0]!)).toBe(realtime);
  });

  it('speaks the voice it was built with when a call names none, mapped, and a call voice in its place', async () => {
    const { provider, sockets } = scripted({ frames: FRAMES, transcript: 'Hello there.' }, { voice: 'onyx' });

    const unnamed = await provider.synthesize('Hello there.');
    const named = await provider.synthesize('Hello there.', { voice: 'sage' });

    expect(unnamed.voiceUsed).toBe('cedar');
    expect(named.voiceUsed).toBe('sage');
    expect(sockets.map(sessionVoice)).toEqual(['cedar', 'sage']);
  });

  it.each([
    [1.25, 1.25],
    [3, 1.5],
    [0.1, 0.25],
    [undefined, undefined],
  ])('speaks a call of speed %s at %s, and says so', async (speed, sent) => {
    const { provider, sockets } = scripted({ frames: FRAMES, transcript: 'Hello there.' });

    const result = await provider.synthesize('Hello there.', { speed });

    expect(sockets[0]!.sentOf('session.update')[0]!.session.audio.output.speed).toBe(sent);
    expect((result.providerResponse as OpenAIRealtimeSpeechResponse).speed).toBe(sent);
  });

  it('speaks with the model it was built with', async () => {
    const { provider, sockets } = scripted({ frames: FRAMES, transcript: 'Hello there.' }, { model: 'gpt-realtime-2.1' });

    const result = await provider.synthesize('Hello there.');

    expect(provider.model).toBe('gpt-realtime-2.1');
    expect(socketModel(sockets[0]!)).toBe('gpt-realtime-2.1');
    expect(result.usage?.modelUsed).toBe('gpt-realtime-2.1');
  });

  it('does not send the model of a call, which may be the model of another provider, and names the one that spoke', async () => {
    const { provider, sockets } = scripted({ frames: FRAMES, transcript: 'Hello there.' });

    const result = await provider.synthesize('Hello there.', { model: 'tts-1' });

    expect(socketModel(sockets[0]!)).toBe('gpt-realtime-2.1-mini');
    expect(result.usage?.modelUsed).toBe('gpt-realtime-2.1-mini');
    expect(result.providerResponse).toMatchObject({ model: 'gpt-realtime-2.1-mini', requestedModel: 'tts-1' });
    expect(JSON.stringify(sockets[0]!.sent)).not.toContain('tts-1');
  });

  describe('given the provider of the speech endpoint', () => {
    /** The first millisecond of the day OpenAI shuts down the speech endpoint's models, as the retirement table holds it. */
    const SHUTDOWN = Date.parse('2027-01-06T00:00:00Z');
    const endpointClip = { audioBuffer: Buffer.from('mp3 bytes'), mimeType: 'audio/mpeg', cost: 0 };

    it('hands it a call that names one of its models until the shutdown, and speaks the call itself from then on', async () => {
      const speechEndpoint = { synthesize: vi.fn(async () => endpointClip) };
      let at = SHUTDOWN - 1;
      const { provider, sockets } = scripted(
        { frames: FRAMES, transcript: 'Hello there.' },
        { speechEndpoint, now: () => at }
      );
      const options = { model: 'gpt-4o-mini-tts', voice: 'coral', outputFormat: 'opus', speed: 1.25 };

      const before = await provider.synthesize('Hello there.', options);

      expect(before).toBe(endpointClip);
      expect(speechEndpoint.synthesize).toHaveBeenCalledExactlyOnceWith('Hello there.', options);
      expect(sockets).toEqual([]);

      at = SHUTDOWN;
      const after = await provider.synthesize('Hello there.', options);

      expect(speechEndpoint.synthesize).toHaveBeenCalledOnce();
      expect(after.mimeType).toBe('audio/wav');
      expect(after.usage?.modelUsed).toBe('gpt-realtime-2.1-mini');
      expect(after.providerResponse).toMatchObject({
        model: 'gpt-realtime-2.1-mini',
        requestedModel: 'gpt-4o-mini-tts',
        spoken: { verdict: { match: true } },
      });
    });

    it.each([undefined, '', 'gpt-realtime-2.1-mini', 'eleven_multilingual_v2'])(
      'speaks a call that names %j itself',
      async (model) => {
        const speechEndpoint = { synthesize: vi.fn(async () => endpointClip) };
        const { provider, sockets } = scripted(
          { frames: FRAMES, transcript: 'Hello there.' },
          { speechEndpoint, now: () => SHUTDOWN - 1 }
        );

        const result = await provider.synthesize('Hello there.', { model });

        expect(result.mimeType).toBe('audio/wav');
        expect(sockets).toHaveLength(1);
        expect(speechEndpoint.synthesize).not.toHaveBeenCalled();
        const { requestedModel } = result.providerResponse as OpenAIRealtimeSpeechResponse;
        expect(requestedModel).toBe(model === 'eleven_multilingual_v2' ? model : undefined);
      }
    );
  });

  it('reports the tokens of the reply in usage when OpenAI reports them', async () => {
    const { provider } = scripted({
      frames: FRAMES,
      transcript: 'Hello there.',
      usage: {
        input_token_details: { text_tokens: 42, audio_tokens: 0 },
        output_token_details: { text_tokens: 9, audio_tokens: 100 },
      },
    });

    const result = await provider.synthesize('Hello there.');

    expect(result.usage).toEqual({
      characters: 12,
      modelUsed: 'gpt-realtime-2.1-mini',
      textTokens: 42,
      audioTokens: 100,
    });
  });

  it('carries a partial reading through with its verdict', async () => {
    const { provider } = scripted({ frames: FRAMES, transcript: 'We meet by the old bridge.' });

    const result = await provider.synthesize('We meet by the old bridge before noon.');

    const response = result.providerResponse as OpenAIRealtimeSpeechResponse;
    expect(response.spoken?.transcript).toBe('We meet by the old bridge.');
    expect(response.spoken?.verdict.match).toBe(false);
    expect(response.spoken?.verdict.ratio).toBeCloseTo(0.75, 5);
  });

  it('reads the language of a call for the transcript check', async () => {
    const { provider } = scripted({ frames: FRAMES, transcript: 'We meet at three.' });

    const undetermined = await provider.synthesize('We meet at 3.');
    const english = await provider.synthesize('We meet at 3.', { languageCode: 'en' });

    expect((undetermined.providerResponse as OpenAIRealtimeSpeechResponse).spoken?.verdict.match).toBe(false);
    expect((english.providerResponse as OpenAIRealtimeSpeechResponse).spoken?.verdict).toEqual({ match: true, ratio: 1 });
  });

  it('throws when the reply reads other words, with the session closed', async () => {
    const { provider, sockets } = scripted({ frames: FRAMES, transcript: 'I cannot help with that request.' });

    const failure = await provider.synthesize('Hello there.').then(
      () => undefined,
      (err: unknown) => err
    );

    expect(failure).toBeInstanceOf(VoicePipelineError);
    expect((failure as VoicePipelineError).message).toMatch(/did not read its text/);
    expect(sockets[0]!.closes).toBe(1);
  });

  it('lists the Realtime voices, with its default voice marked', async () => {
    const marin = await new OpenAIRealtimeTextToSpeechProvider({ apiKey: 'test-key' }).listAvailableVoices();
    const cedar = await new OpenAIRealtimeTextToSpeechProvider({ apiKey: 'test-key', voice: 'onyx' }).listAvailableVoices();

    expect(marin.map((voice) => voice.id)).toEqual([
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
    expect(marin.every((voice) => voice.provider === 'openai-realtime')).toBe(true);
    expect(marin.filter((voice) => voice.isDefault).map((voice) => voice.id)).toEqual(['marin']);
    expect(marin.find((voice) => voice.id === 'marin')?.name).toBe('Marin');
    expect(cedar.filter((voice) => voice.isDefault).map((voice) => voice.id)).toEqual(['cedar']);
  });
});
