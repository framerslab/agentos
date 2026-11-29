import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { embedText } from '../../../api/embedText.js';
import { generateText } from '../../../api/generateText.js';
import { shutdownProviderManagers } from '../../../api/model.js';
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
const AUDIO = Buffer.from('synthetic audio');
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
    request: async (apiKey) => (await new OpenAITextToSpeechProvider({ apiKey }).synthesize('hello')).audioBuffer,
    response: () => new Response('synthetic audio'),
    output: AUDIO,
  },
  {
    name: 'hearing Whisper',
    request: async (apiKey) => (await new OpenAIWhisperSpeechToTextProvider({ apiKey })
      .transcribe({ data: AUDIO, mimeType: 'audio/wav' })).text,
    response: () => Response.json(TRANSCRIPT),
    output: 'bonjour',
  },
  {
    name: 'image generation',
    request: async (apiKey) => {
      const provider = new OpenAIImageProvider();
      await provider.initialize({ apiKey });
      return (await provider.generateImage({ prompt: 'a cat' })).images[0].url;
    },
    response: () => Response.json(IMAGE),
    output: IMAGE.data[0].url,
  },
  {
    name: 'image editing',
    request: async (apiKey) => {
      const provider = new OpenAIImageProvider();
      await provider.initialize({ apiKey });
      return (await provider.editImage({ image: Buffer.from('test image'), prompt: 'a cat' })).images[0].url;
    },
    response: () => Response.json(IMAGE),
    output: IMAGE.data[0].url,
  },
  {
    name: 'batch TTS',
    request: async (apiKey) => (await new OpenAIBatchTTS({ apiKey }).synthesize('hello')).audio,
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
      return (await embedText({ provider: 'openai', model: 'text-embedding-3-small', input: 'hello' })).embeddings;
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
});

afterEach(async () => {
  await shutdownProviderManagers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function stubFetch(client: Client, status?: keyof typeof REFUSALS) {
  const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/models')) return Response.json({ object: 'list', data: [] });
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
