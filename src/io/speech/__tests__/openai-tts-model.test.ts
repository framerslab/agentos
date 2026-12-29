import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { expectNoNetwork, refuseFetch } from '../../voice-pipeline/__tests__/no-network.js';
import { SpeechRuntime } from '../SpeechRuntime.js';
import { OpenAITextToSpeechProvider } from '../providers/OpenAITextToSpeechProvider.js';

vi.mock('ws', async () => (await import('../../voice-pipeline/__tests__/no-network.js')).refusedWs());

/**
 * Every model OpenAI's /v1/audio/speech takes (tts-1, tts-1-hd, gpt-4o-mini-tts)
 * shuts down on 2027-01-06, so neither the runtime nor the provider names one by
 * itself: the host names it, and a synthesis with none is refused before any request.
 *
 * With no OPENAI_TTS_DEFAULT_MODEL the runtime's default speech provider is
 * openai-realtime (openai-speech-default.test.ts), so the tests of openai-tts with
 * no model named open their session on it by id.
 */
type FetchStub = Mock<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>;

describe('OpenAI TTS model choice', () => {
  const audioFetch = (): FetchStub => vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('fixture audio'));
  const speechRequests = (fetchStub: FetchStub) =>
    fetchStub.mock.calls.filter(([input]) => String(input).endsWith('/audio/speech'));
  const sentModel = (fetchStub: FetchStub) =>
    JSON.parse(String(speechRequests(fetchStub)[0]![1]?.body)).model;
  const stubFetch = () => {
    const fetchStub = audioFetch();
    vi.stubGlobal('fetch', fetchStub);
    return fetchStub;
  };
  const sessionFor = (env: Record<string, string>, ttsProviderId?: string) => {
    const session = new SpeechRuntime({ env }).createSession(ttsProviderId ? { ttsProviderId } : {});
    const errors: unknown[] = [];
    session.on('error', (event) => errors.push(event));
    return { session, errors };
  };

  beforeEach(refuseFetch);
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reaches no network', expectNoNetwork);

  it('openai-tts in a runtime with only OPENAI_API_KEY refuses to speak before any request', async () => {
    const fetchStub = stubFetch();
    const { session, errors } = sessionFor({ OPENAI_API_KEY: 'fixture' }, 'openai-tts');

    await expect(session.speak('hello')).rejects.toThrow(/OPENAI_TTS_DEFAULT_MODEL/);
    expect(speechRequests(fetchStub)).toHaveLength(0);
    expect(errors).toHaveLength(1);
  });

  it('sends the model OPENAI_TTS_DEFAULT_MODEL names', async () => {
    const fetchStub = stubFetch();
    const { session } = sessionFor({ OPENAI_API_KEY: 'fixture', OPENAI_TTS_DEFAULT_MODEL: 'tts-1-hd' });

    const result = await session.speak('hello');
    expect(speechRequests(fetchStub)).toHaveLength(1);
    expect(sentModel(fetchStub)).toBe('tts-1-hd');
    expect(result.usage?.modelUsed).toBe('tts-1-hd');
  });

  it('openai-tts sends the model a call names when the runtime names none', async () => {
    const fetchStub = stubFetch();
    const { session } = sessionFor({ OPENAI_API_KEY: 'fixture' }, 'openai-tts');

    await session.speak('hello', { model: 'gpt-4o-mini-tts' });
    expect(sentModel(fetchStub)).toBe('gpt-4o-mini-tts');
  });

  it('a provider built without a model lists its voices and refuses to synthesize until one is named', async () => {
    const fetchImpl = audioFetch();
    const provider = new OpenAITextToSpeechProvider({ apiKey: 'fixture', fetchImpl });

    await expect(provider.listAvailableVoices()).resolves.toContainEqual(expect.objectContaining({ id: 'nova' }));
    await expect(provider.synthesize('hello')).rejects.toThrow(/2027-01-06/);
    expect(fetchImpl).not.toHaveBeenCalled();

    await provider.synthesize('hello', { model: 'tts-1' });
    expect(sentModel(fetchImpl)).toBe('tts-1');
  });
});
