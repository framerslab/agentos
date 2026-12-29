import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { embedText } from '../../../api/embedText.js';
import { generateText } from '../../../api/generateText.js';
import { shutdownProviderManagers } from '../../../api/model.js';
import { LanguageService } from '../../../cognition/nlp/language/LanguageService.js';
import { OpenAITranslationProvider } from '../../../cognition/nlp/language/providers/OpenAITranslationProvider.js';
import { OpenAIWhisperSpeechToTextProvider } from '../../../io/hearing/providers/OpenAIWhisperSpeechToTextProvider.js';
import { OpenAIImageProvider } from '../../../io/media/images/providers/OpenAIImageProvider.js';
import { OpenAITextToSpeechProvider } from '../../../io/speech/providers/OpenAITextToSpeechProvider.js';
import { OpenAIBatchTTS } from '../../../io/voice-pipeline/providers/OpenAIBatchTTS.js';
import { OpenAIWhisperBatchSTT } from '../../../io/voice-pipeline/providers/OpenAIWhisperBatchSTT.js';
import { ApiKeyPool } from '../ApiKeyPool.js';

const FIRST = 'sk-test-first';
const SECOND = 'sk-test-second';
const KEYS = `${FIRST},${SECOND}`;
const QUOTA = { message: 'You exceeded your current quota', type: 'insufficient_quota', code: 'insufficient_quota' };
const INVALID = { message: 'Incorrect API key', type: 'invalid_request_error', code: 'invalid_api_key' };
const BAD_REQUEST = { message: 'Invalid input', type: 'invalid_request_error', code: 'invalid_value' };
const REFUSALS = { 400: BAD_REQUEST, 401: INVALID, 429: QUOTA };
const IMAGE = { created: 1, data: [{ url: 'https://example.test/image.png' }] };
let testEndpoint: string;
let endpointNumber = 0;
const AUDIO = Buffer.from('synthetic audio');
/**
 * A fixed clock before 6 January 2027, when OpenAI shuts down tts-1: OpenAIBatchTTS names no model by itself and
 * refuses the one it is given from that date, so these tests name tts-1 and read no real date.
 */
const SPEECH_ENDPOINT_SERVED = (): number => Date.parse('2026-12-24T00:00:00Z');
const TRANSCRIPT = { text: 'bonjour', duration: 1 };
const COMPLETION = {
  id: 'test-completion', object: 'chat.completion', created: 1, model: 'gpt-4o-mini',
  choices: [{ index: 0, message: { role: 'assistant', content: 'bonjour' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
};

interface Client {
  name: string;
  request: (apiKey: string) => Promise<unknown>;
  response: () => Response;
  output: unknown;
}

const clients: Client[] = [
  {
    name: 'speech TTS',
    request: async (apiKey) => (await new OpenAITextToSpeechProvider({ apiKey, model: 'tts-1' }).synthesize('hello')).audioBuffer,
    response: () => new Response('synthetic audio'),
    output: AUDIO,
  },
  {
    name: 'hearing Whisper',
    request: async (apiKey) => (await new OpenAIWhisperSpeechToTextProvider({ apiKey, baseUrl: testEndpoint })
      .transcribe({ data: AUDIO, mimeType: 'audio/wav' })).text,
    response: () => Response.json(TRANSCRIPT),
    output: 'bonjour',
  },
  {
    name: 'image generation',
    request: async (apiKey) => {
      const provider = new OpenAIImageProvider();
      await provider.initialize({ apiKey, baseURL: testEndpoint });
      return (await provider.generateImage({ prompt: 'a cat' })).images[0].url;
    },
    response: () => Response.json(IMAGE),
    output: IMAGE.data[0].url,
  },
  {
    name: 'image editing',
    request: async (apiKey) => {
      const provider = new OpenAIImageProvider();
      await provider.initialize({ apiKey, baseURL: testEndpoint });
      return (await provider.editImage({
        image: Buffer.from('test image'), prompt: 'a cat', modelId: 'gpt-image-2.5-sunburst',
      })).images[0].url;
    },
    response: () => Response.json(IMAGE),
    output: IMAGE.data[0].url,
  },
  {
    name: 'batch TTS',
    request: async (apiKey) =>
      (await new OpenAIBatchTTS({ apiKey, model: 'tts-1', now: SPEECH_ENDPOINT_SERVED }).synthesize('hello')).audio,
    response: () => new Response('synthetic audio'),
    output: AUDIO,
  },
  {
    name: 'batch Whisper',
    request: async (apiKey) => (await new OpenAIWhisperBatchSTT({ apiKey }).transcribe(AUDIO)).transcript,
    response: () => Response.json(TRANSCRIPT),
    output: 'bonjour',
  },
  {
    name: 'embeddings',
    request: async (apiKey) => {
      vi.stubEnv('OPENAI_API_KEY', apiKey);
      return (await embedText({ provider: 'openai', model: 'text-embedding-3-small', input: 'hello', baseUrl: testEndpoint })).embeddings;
    },
    response: () => Response.json({
      object: 'list', data: [{ object: 'embedding', index: 0, embedding: [1, 0] }],
      model: 'text-embedding-3-small', usage: { prompt_tokens: 1, total_tokens: 1 },
    }),
    output: [[1, 0]],
  },
  {
    name: 'translation through the chat provider',
    request: async (apiKey) => {
      const provider = new OpenAITranslationProvider('translation-test', { apiKey });
      await provider.initialize();
      return (await provider.translate('hello', 'en', 'fr')).output;
    },
    response: () => Response.json(COMPLETION),
    output: 'bonjour',
  },
  {
    name: 'chat',
    request: async (apiKey) => (await generateText({
      apiKey, provider: 'openai', model: 'gpt-4o-mini', prompt: 'hello', fallbackProviders: [],
    })).text,
    response: () => Response.json(COMPLETION),
    output: 'bonjour',
  },
];

beforeEach(() => {
  vi.stubEnv('AGENTOS_KEY_POOL_STRATEGY_OPENAI', 'ordered');
  testEndpoint = `https://example.test/openai/${++endpointNumber}`;
});

afterEach(async () => {
  await shutdownProviderManagers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function stubFetch(client: Client, status?: keyof typeof REFUSALS) {
  const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/models')) {
      return Response.json({ object: 'list', data: [{ id: 'gpt-4o-mini', created: 1, owned_by: 'openai' }] });
    }
    const authorization = new Headers(init?.headers).get('authorization');
    if (authorization === `Bearer ${SECOND}` || (!status && authorization === `Bearer ${FIRST}`)) {
      return client.response();
    }
    const refusal = status ?? 401;
    return Response.json({ error: REFUSALS[refusal] }, { status: refusal });
  });
  vi.stubGlobal('fetch', fetchStub);
  const requests = () => fetchStub.mock.calls.filter(([input]) => !String(input).endsWith('/models'));
  return {
    keys: () => requests().map(([, init]) => new Headers(init?.headers).get('authorization')),
    bodies: () => requests().map(([, init]) => init?.body),
  };
}

describe.each(clients)('$name', (client) => {
  it.each([[429, 'billing'], [401, 'auth']] as const)('fails over on HTTP %s', async (status, kind) => {
    const failed = vi.spyOn(ApiKeyPool.prototype, 'markFailed');
    const sent = stubFetch(client, status);

    await expect(client.request(KEYS)).resolves.toEqual(client.output);
    expect(sent.keys()).toEqual([`Bearer ${FIRST}`, `Bearer ${SECOND}`]);
    expect(sent.bodies()[1]).toEqual(sent.bodies()[0]);
    expect(failed).toHaveBeenCalledWith(FIRST, kind, expect.objectContaining({ status }));
  });

  it('uses the single configured key', async () => {
    const sent = stubFetch(client);
    await expect(client.request(FIRST)).resolves.toEqual(client.output);
    expect(sent.keys()).toEqual([`Bearer ${FIRST}`]);
  });

  it('returns HTTP 400 after one attempt', async () => {
    const failed = vi.spyOn(ApiKeyPool.prototype, 'markFailed');
    const sent = stubFetch(client, 400);
    await expect(client.request(KEYS)).rejects.toThrow(/400|Invalid input/i);
    expect(sent.keys()).toEqual([`Bearer ${FIRST}`]);
    expect(failed).not.toHaveBeenCalled();
  });
});

it.each(['embeddings', 'image generation', 'image editing', 'hearing Whisper'])('retains %s key failures across calls', async (name) => {
  const client = clients.find((candidate) => candidate.name === name)!;
  const sent = stubFetch(client, 429);
  await expect(client.request(KEYS)).resolves.toEqual(client.output);
  await expect(client.request(KEYS)).resolves.toEqual(client.output);
  expect(sent.keys()).toEqual([`Bearer ${FIRST}`, `Bearer ${SECOND}`, `Bearer ${SECOND}`]);
});

it.each(['batch TTS', 'batch Whisper'])('gives each %s key attempt a timeout of its own', async (name) => {
  const client = clients.find((candidate) => candidate.name === name)!;
  // Each timeout the provider arms is a controller the test fires by hand.
  const timeouts: AbortController[] = [];
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const controller = new AbortController();
    timeouts.push(controller);
    return controller.signal;
  });
  const signals: Array<AbortSignal | null | undefined> = [];
  vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    signals.push(init?.signal);
    // The first key is refused just before its timeout runs out.
    if (signals.length === 1) return Response.json({ error: INVALID }, { status: 401 });
    // The first attempt's timeout then fires while the second key's request runs.
    timeouts[0].abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    if (init?.signal?.aborted) throw init.signal.reason;
    return client.response();
  }));

  await expect(client.request(KEYS)).resolves.toEqual(client.output);
  expect(signals).toHaveLength(2);
  expect(signals[1]).not.toBe(signals[0]);
  expect(timeout.mock.calls).toEqual([[60_000], [60_000]]);
});

it('passes the environment key list through LanguageService to the chat pool', async () => {
  vi.stubEnv('OPENAI_API_KEY', KEYS);
  const client = clients.find((candidate) => candidate.name === 'translation through the chat provider')!;
  const sent = stubFetch(client, 429);
  const service = new LanguageService({
    defaultLanguage: 'en',
    supportedLanguages: ['en', 'fr'],
    translationProviderConfigs: [{ id: 'openai_chat' }],
  });
  await service.initialize();
  try {
    const result = await service.maybeTranslateForDisplay('hello', 'en', 'fr');
    expect(result?.output).toBe('bonjour');
    expect(sent.keys()).toEqual([`Bearer ${FIRST}`, `Bearer ${SECOND}`]);
  } finally {
    await service.shutdown();
  }
});

it.each(['before', 'after'] as const)(
  'keeps a billing failure when a health check succeeds %s the refusal',
  async (order) => {
    let now = 100;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let refuseSynthesis!: (response: Response) => void;
    let acceptProbe!: (response: Response) => void;
    const firstSynthesis = new Promise<Response>((resolve) => { refuseSynthesis = resolve; });
    const healthProbe = new Promise<Response>((resolve) => { acceptProbe = resolve; });
    const synthesisKeys: Array<string | null> = [];
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/models')) return healthProbe;
      synthesisKeys.push(new Headers(init?.headers).get('authorization'));
      return synthesisKeys.length === 1 ? firstSynthesis : new Response('synthetic audio');
    });
    vi.stubGlobal('fetch', fetchStub);
    const provider = new OpenAIBatchTTS({ apiKey: KEYS, model: 'tts-1', now: SPEECH_ENDPOINT_SERVED });
    const synthesis = provider.synthesize('first call');
    now += 10;
    const health = provider.healthCheck();

    if (order === 'before') {
      acceptProbe(Response.json({ data: [] }));
      await expect(health).resolves.toMatchObject({ ok: true });
    }
    now += 10;
    refuseSynthesis(Response.json({ error: QUOTA }, { status: 429 }));
    await expect(synthesis).resolves.toMatchObject({ audio: AUDIO });
    if (order === 'after') {
      acceptProbe(Response.json({ data: [] }));
      await expect(health).resolves.toMatchObject({ ok: true });
    }

    await expect(provider.synthesize('next call')).resolves.toMatchObject({ audio: AUDIO });
    expect(synthesisKeys).toEqual([`Bearer ${FIRST}`, `Bearer ${SECOND}`, `Bearer ${SECOND}`]);
  }
);
