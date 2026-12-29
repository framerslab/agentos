import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expectNoNetwork, refuseFetch } from '../../voice-pipeline/__tests__/no-network.js';
import { findSpeechProviderCatalogEntry } from '../providerCatalog.js';
import { SpeechRuntime, createSpeechRuntimeFromEnv, getDefaultSpeechProviderId } from '../SpeechRuntime.js';

vi.mock('ws', async () => (await import('../../voice-pipeline/__tests__/no-network.js')).refusedWs());

/**
 * Which OpenAI speech provider a host gets from SpeechRuntime when it names none.
 *
 * `openai-tts` calls /v1/audio/speech, whose every model OpenAI shuts down on 6 January 2027, and names no model by
 * itself. With no OPENAI_TTS_DEFAULT_MODEL it refuses every call that names no model, so `openai-realtime`, which
 * speaks through the Realtime API, is the default. With a model named, `openai-tts` is the default as before. The one
 * of the two that is not the default comes after every other provider.
 *
 * No test here opens a network socket or calls the vendor: the Realtime provider is replaced through the runtime's
 * importer, and the speech endpoint by a stubbed fetch. A call that takes another way fails on a socket and a fetch that
 * refuse.
 */

const REALTIME_MODULE = './providers/OpenAIRealtimeTextToSpeechProvider.js';

/** The first millisecond of the day OpenAI shuts down the speech endpoint's models, as the retirement table holds it. */
const SHUTDOWN = Date.parse('2027-01-06T00:00:00Z');
/** A fixed clock before that day, so the tests of a model a host names read no real date. */
const served = (): number => Date.parse('2026-12-24T00:00:00Z');

/** A stand-in for the Realtime speech provider's module, which records how it was built and what it was asked to say. */
function fixtureRealtime() {
  const built: unknown[] = [];
  const spoken: string[] = [];
  class FixtureRealtimeProvider {
    readonly id = 'openai-realtime';
    constructor(options: unknown) {
      built.push(options);
    }
    getProviderName(): string {
      return 'Fixture Realtime';
    }
    async synthesize(text: string) {
      spoken.push(text);
      return { audioBuffer: Buffer.from('RIFF fixture'), mimeType: 'audio/wav', cost: 0 };
    }
  }
  const importer = vi.fn(async (specifier: string) => {
    if (specifier === REALTIME_MODULE) return { OpenAIRealtimeTextToSpeechProvider: FixtureRealtimeProvider };
    throw new Error(`unexpected import of ${specifier}`);
  });
  return { built, spoken, importer };
}

/** The speech providers a runtime can resolve, in the order the resolver tries them. */
const speechOrder = (runtime: SpeechRuntime): string[] =>
  runtime.resolver
    .listProviders('tts')
    .filter((registration) => registration.isConfigured && registration.provider != null)
    .map((registration) => registration.id);

describe('the OpenAI speech provider SpeechRuntime gives a host that names none', () => {
  beforeEach(refuseFetch);
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reaches no network', expectNoNetwork);

  it('is openai-realtime with only OPENAI_API_KEY, ahead of openai-tts', async () => {
    const { built, spoken, importer } = fixtureRealtime();
    const runtime = new SpeechRuntime({ env: { OPENAI_API_KEY: 'fixture' }, importer });

    expect(runtime.getTTS()?.id).toBe('openai-realtime');
    expect(speechOrder(runtime)).toEqual(['openai-realtime', 'openai-tts']);
    expect(runtime.getProvider('openai-tts')).toBeDefined();
    expect(importer).not.toHaveBeenCalled();

    const result = await runtime.createSession().speak('hello');

    expect(result.mimeType).toBe('audio/wav');
    expect(spoken).toEqual(['hello']);
    expect(importer).toHaveBeenCalledExactlyOnceWith(REALTIME_MODULE);
    // No model and no voice named: the provider speaks with gpt-realtime-2.1-mini and marin.
    expect(built).toEqual([expect.objectContaining({ apiKey: 'fixture', model: undefined, voice: undefined })]);
  });

  it('builds openai-realtime with OPENAI_REALTIME_TTS_MODEL and OPENAI_TTS_DEFAULT_VOICE', async () => {
    const { built, importer } = fixtureRealtime();
    const runtime = new SpeechRuntime({
      env: { OPENAI_API_KEY: 'fixture', OPENAI_REALTIME_TTS_MODEL: 'gpt-realtime-2.1', OPENAI_TTS_DEFAULT_VOICE: 'onyx' },
      importer,
    });

    await runtime.createSession().speak('hello');

    expect(built).toEqual([expect.objectContaining({ apiKey: 'fixture', model: 'gpt-realtime-2.1', voice: 'onyx' })]);
  });

  it('is openai-tts with OPENAI_TTS_DEFAULT_MODEL=tts-1, as before, with openai-realtime registered after it', async () => {
    const fetchStub = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('fixture audio'));
    vi.stubGlobal('fetch', fetchStub);
    const runtime = new SpeechRuntime({
      env: { OPENAI_API_KEY: 'fixture', OPENAI_TTS_DEFAULT_MODEL: 'tts-1' },
      now: served,
    });

    expect(runtime.getTTS()?.id).toBe('openai-tts');
    expect(speechOrder(runtime)).toEqual(['openai-tts', 'openai-realtime']);

    const result = await runtime.createSession().speak('hello');

    expect(result.usage?.modelUsed).toBe('tts-1');
    expect(fetchStub).toHaveBeenCalledOnce();
    expect(String(fetchStub.mock.calls[0]![0])).toBe('https://api.openai.com/v1/audio/speech');
    expect(JSON.parse(String(fetchStub.mock.calls[0]![1]?.body)).model).toBe('tts-1');
  });

  it('keeps ElevenLabs and Deepgram after the OpenAI default, in their order', () => {
    const keys = { OPENAI_API_KEY: 'fixture', ELEVENLABS_API_KEY: 'fixture', DEEPGRAM_API_KEY: 'fixture' };

    const unnamed = new SpeechRuntime({ env: keys });
    let at = SHUTDOWN - 1;
    const named = new SpeechRuntime({ env: { ...keys, OPENAI_TTS_DEFAULT_MODEL: 'tts-1' }, now: () => at });

    // With no model named openai-tts cannot speak by itself, so it is tried after the providers that can.
    expect(speechOrder(unnamed)).toEqual(['openai-realtime', 'elevenlabs', 'deepgram-aura', 'openai-tts']);
    // With a model named nothing ahead of openai-realtime moves: it is last.
    expect(speechOrder(named)).toEqual(['openai-tts', 'elevenlabs', 'deepgram-aura', 'openai-realtime']);
    expect(unnamed.getTTS()?.id).toBe('openai-realtime');
    expect(named.getTTS()?.id).toBe('openai-tts');

    // From the day OpenAI shuts the named model down the runtime orders them as with none named.
    at = SHUTDOWN;
    expect(speechOrder(named)).toEqual(speechOrder(unnamed));
    expect(named.getTTS()?.id).toBe('openai-realtime');
  });

  it('stays openai-tts after that day for a model the retirement table does not list', () => {
    const runtime = new SpeechRuntime({
      env: { OPENAI_API_KEY: 'fixture', OPENAI_TTS_DEFAULT_MODEL: 'a-later-speech-model' },
      now: () => SHUTDOWN,
    });

    expect(runtime.getTTS()?.id).toBe('openai-tts');
  });

  it('is no streaming provider, since it returns one finished clip: a host that asks for streaming gets ElevenLabs', () => {
    const runtime = new SpeechRuntime({ env: { OPENAI_API_KEY: 'fixture', ELEVENLABS_API_KEY: 'fixture' } });

    expect(runtime.getTTS({ streaming: true })?.id).toBe('elevenlabs');
    expect(runtime.getTTS({ features: ['streaming'] })?.id).toBe('elevenlabs');
    expect(runtime.getTTS({ streaming: false })?.id).toBe('openai-realtime');
  });

  it('is found by the features of a cloud voice', () => {
    const runtime = new SpeechRuntime({ env: { OPENAI_API_KEY: 'fixture' } });

    expect(runtime.getTTS({ features: ['cloud', 'tts'] })?.id).toBe('openai-realtime');
  });

  it('registers no OpenAI speech provider without OPENAI_API_KEY', () => {
    const runtime = new SpeechRuntime({ env: { ELEVENLABS_API_KEY: 'fixture', DEEPGRAM_API_KEY: 'fixture' } });

    expect(runtime.getProvider('openai-realtime')).toBeUndefined();
    expect(runtime.getProvider('openai-tts')).toBeUndefined();
    expect(speechOrder(runtime)).toEqual(['elevenlabs', 'deepgram-aura']);
    expect(runtime.getTTS()?.id).toBe('elevenlabs');
  });

  it('keeps a preferred provider ahead of the OpenAI default', async () => {
    const { spoken, importer } = fixtureRealtime();
    const runtime = new SpeechRuntime({ env: { OPENAI_API_KEY: 'fixture' }, importer, preferredTtsProviderId: 'custom' });
    runtime.registerTtsProvider({
      id: 'custom',
      getProviderName: () => 'Custom',
      synthesize: async () => ({ audioBuffer: Buffer.from('custom'), mimeType: 'audio/mpeg', cost: 0 }),
    });

    expect(runtime.getTTS()?.id).toBe('custom');
    const result = await runtime.createSession().speak('hello');

    expect(result.audioBuffer.toString()).toBe('custom');
    expect(spoken).toEqual([]);
  });

  it.each(['openai-tts', 'openai-realtime', 'elevenlabs'])(
    'gives %s to a host that prefers it, before a refresh and after it',
    async (preferredTtsProviderId) => {
      for (const named of [{}, { OPENAI_TTS_DEFAULT_MODEL: 'tts-1' }]) {
        const runtime = new SpeechRuntime({
          env: { OPENAI_API_KEY: 'fixture', ELEVENLABS_API_KEY: 'fixture', ...named },
          preferredTtsProviderId,
        });

        expect(runtime.getTTS()?.id).toBe(preferredTtsProviderId);
        expect(runtime.resolver.resolveTTS().id).toBe(preferredTtsProviderId);

        await runtime.resolver.refresh();

        expect(runtime.getTTS()?.id).toBe(preferredTtsProviderId);
      }
    }
  );

  it('speaks with the model of a call through openai-tts for a host that prefers it, whichever way it asks', async () => {
    const fetchStub = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('fixture audio'));
    vi.stubGlobal('fetch', fetchStub);
    const runtime = new SpeechRuntime({
      env: { OPENAI_API_KEY: 'fixture' },
      preferredTtsProviderId: 'openai-tts',
      now: served,
    });

    const resolved = await runtime.getTTS()!.synthesize('hi', { model: 'tts-1' });
    const session = await runtime.createSession().speak('hi', { model: 'tts-1' });

    for (const clip of [resolved, session]) {
      expect(clip.mimeType).toBe('audio/mpeg');
      expect(clip.usage?.modelUsed).toBe('tts-1');
    }
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it('speaks through a provider a session names, whatever the default', async () => {
    const { spoken, importer } = fixtureRealtime();
    const runtime = new SpeechRuntime({
      env: { OPENAI_API_KEY: 'fixture', OPENAI_TTS_DEFAULT_MODEL: 'tts-1' },
      importer,
    });

    await runtime.createSession({ ttsProviderId: 'openai-realtime' }).speak('hello');

    expect(spoken).toEqual(['hello']);
  });

  it('lists openai-realtime as registered, with its default model and voice', () => {
    const runtime = createSpeechRuntimeFromEnv({ OPENAI_API_KEY: 'fixture' });
    const listed = runtime.listProviders().find((entry) => entry.id === 'openai-realtime');

    expect(listed?.registered).toBe(true);
    expect(listed?.kind).toBe('tts');
    expect(listed?.defaultModel).toBe('gpt-realtime-2.1-mini');
    expect(listed?.defaultVoice).toBe('marin');
    expect(findSpeechProviderCatalogEntry('openai-realtime')?.defaultModel).toBe('gpt-realtime-2.1-mini');
  });

  it('names the default provider id for an environment and a time', () => {
    expect(getDefaultSpeechProviderId('tts', {})).toBe('openai-realtime');
    expect(getDefaultSpeechProviderId('tts', { OPENAI_TTS_DEFAULT_MODEL: '' })).toBe('openai-realtime');
    const named = { OPENAI_TTS_DEFAULT_MODEL: 'tts-1' };
    expect(getDefaultSpeechProviderId('tts', named, SHUTDOWN - 1)).toBe('openai-tts');
    expect(getDefaultSpeechProviderId('tts', named, SHUTDOWN)).toBe('openai-realtime');
    const unlisted = { OPENAI_TTS_DEFAULT_MODEL: 'a-later-speech-model' };
    expect(getDefaultSpeechProviderId('tts', unlisted, SHUTDOWN)).toBe('openai-tts');
    expect(getDefaultSpeechProviderId('stt', {})).toBe('openai-whisper');
  });
});
