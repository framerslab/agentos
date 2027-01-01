import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { DeepgramBatchSTTProvider } from '../../hearing/providers/DeepgramBatchSTTProvider.js';
import { OpenAIWhisperSpeechToTextProvider } from '../../hearing/providers/OpenAIWhisperSpeechToTextProvider.js';
import { DeepgramAuraBatchTTS } from '../../voice-pipeline/providers/DeepgramAuraBatchTTS.js';
import { DeepgramPreRecordedBatchSTT } from '../../voice-pipeline/providers/DeepgramPreRecordedBatchSTT.js';
import { ElevenLabsBatchTTS } from '../../voice-pipeline/providers/ElevenLabsBatchTTS.js';
import { OpenAIBatchTTS } from '../../voice-pipeline/providers/OpenAIBatchTTS.js';
import { OpenAIWhisperBatchSTT } from '../../voice-pipeline/providers/OpenAIWhisperBatchSTT.js';
import { DeepgramTextToSpeechProvider } from '../providers/DeepgramTextToSpeechProvider.js';
import { ElevenLabsTextToSpeechProvider } from '../providers/ElevenLabsTextToSpeechProvider.js';
import { OpenAITextToSpeechProvider } from '../providers/OpenAITextToSpeechProvider.js';

const apiKey = 'fixture';
const audio = Buffer.from('audio');
type Call = (baseUrl: string) => Promise<unknown>;

/** Route the default listen endpoint to the test server without changing the query or upload. */
function localListen(baseUrl: string): typeof fetch {
  return (input, init) => fetch(`${baseUrl}/listen${new URL(String(input)).search}`, init);
}

/** Read the upload before answering and close even the connections that never get an answer. */
async function withServer(reply: RequestListener, run: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = createServer((req, res) => {
    req.once('end', () => reply(req, res));
    req.resume();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}

const refusals: Array<{ message: string; limit: number; call: Call }> = [
  {
    message: 'OpenAI TTS synthesis failed (400): no',
    limit: 60_000,
    call: (baseUrl) => new OpenAITextToSpeechProvider({ apiKey, baseUrl, model: 'tts-1' }).synthesize('hello'),
  },
  {
    message: 'OpenAI TTS failed: 400 no',
    limit: 60_000,
    call: (baseUrl) => new OpenAIBatchTTS({ apiKey, baseUrl, model: 'tts-1' }).synthesize('hello'),
  },
  {
    message: 'ElevenLabs synthesis failed (400): no',
    limit: 60_000,
    call: (baseUrl) => new ElevenLabsTextToSpeechProvider({ apiKey, baseUrl }).synthesize('hello'),
  },
  {
    message: 'ElevenLabs TTS failed: 400 no',
    limit: 60_000,
    call: (baseUrl) => new ElevenLabsBatchTTS({ apiKey, baseUrl }).synthesize('hello'),
  },
  {
    message: 'Deepgram Aura synthesis failed (400): no',
    limit: 60_000,
    call: (baseUrl) => new DeepgramTextToSpeechProvider({ apiKey, baseUrl }).synthesize('hello'),
  },
  {
    message: 'Deepgram Aura TTS failed: 400 no',
    limit: 60_000,
    call: (baseUrl) => new DeepgramAuraBatchTTS({ apiKey, baseUrl }).synthesize('hello'),
  },
  {
    message: 'Deepgram transcription failed (400): no',
    limit: 300_001,
    call: (baseUrl) => new DeepgramBatchSTTProvider({ apiKey, fetchImpl: localListen(baseUrl) }).transcribe({ data: audio }),
  },
  {
    message: 'deepgram_http_400: no',
    limit: 30_000,
    call: (baseUrl) => new DeepgramPreRecordedBatchSTT({ apiKey, baseUrl }).transcribe(audio),
  },
  {
    message: 'OpenAI Whisper transcription failed (400): no',
    limit: 300_001,
    call: (baseUrl) => new OpenAIWhisperSpeechToTextProvider({ apiKey, baseUrl }).transcribe({ data: audio }),
  },
  {
    message: 'whisper_http_400: no',
    limit: 60_000,
    call: (baseUrl) => new OpenAIWhisperBatchSTT({ apiKey, baseUrl }).transcribe(audio),
  },
];

describe('HTTP refusals', () => {
  it.each(refusals)('keeps the exact message "$message" and allows $limit ms', async ({ message, limit, call }) => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      await withServer((_req, res) => {
        res.writeHead(400);
        res.end('no');
      }, async (baseUrl) => {
        await expect(call(baseUrl)).rejects.toMatchObject({ message });
      });
      expect(timeout.mock.calls).toEqual([[limit]]);
    } finally {
      timeout.mockRestore();
    }
  });
});

/** Fail a stalled test even if the provider sends no timeout signal. */
function within<T>(call: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms);
    call.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const timeoutMs = 1000;
const stalled: Array<{ provider: string; call: Call }> = [
  {
    provider: 'OpenAITextToSpeechProvider',
    call: (baseUrl) => new OpenAITextToSpeechProvider({ apiKey, baseUrl, model: 'tts-1', timeoutMs }).synthesize('hello'),
  },
  {
    provider: 'ElevenLabsTextToSpeechProvider',
    call: (baseUrl) => new ElevenLabsTextToSpeechProvider({ apiKey, baseUrl, timeoutMs }).synthesize('hello'),
  },
  {
    provider: 'ElevenLabsTextToSpeechProvider dialogue',
    call: (baseUrl) => new ElevenLabsTextToSpeechProvider({ apiKey, baseUrl, timeoutMs })
      .synthesizeDialogue([{ text: 'hello', voiceId: 'reader' }]),
  },
  {
    provider: 'DeepgramTextToSpeechProvider',
    call: (baseUrl) => new DeepgramTextToSpeechProvider({ apiKey, baseUrl, timeoutMs }).synthesize('hello'),
  },
  {
    provider: 'DeepgramBatchSTTProvider',
    call: (baseUrl) => new DeepgramBatchSTTProvider({
      apiKey, fetchImpl: localListen(baseUrl), timeoutMs,
    }).transcribe({ data: audio }),
  },
  {
    provider: 'OpenAIWhisperSpeechToTextProvider',
    call: (baseUrl) => new OpenAIWhisperSpeechToTextProvider({ apiKey, baseUrl, timeoutMs }).transcribe({ data: audio }),
  },
];

it.each(stalled)('$provider times out when the server accepts the upload but never answers', async ({ call }) => {
  let received = 0;
  await withServer(() => { received++; }, async (baseUrl) => {
    await expect(within(call(baseUrl), 20_000)).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(received).toBe(1);
  });
});

it.each(stalled)('$provider times out when the answer stops after its first byte', async ({ call }) => {
  await withServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write(' ');
  }, async (baseUrl) => {
    const outcome = await within(call(baseUrl), 20_000).then(() => 'answered', (error: Error) => error.message);
    expect(outcome).not.toMatch(/^(answered|still pending)/);
  });
});

it.each([
  { given: 5000.5, limit: 5001 },
  { given: Number.POSITIVE_INFINITY, limit: 2_147_483_647 },
  { given: 0, limit: 60_000 },
  { given: -0.5, limit: 60_000 },
  { given: Number.NaN, limit: 60_000 },
])('reads a limit of $given as $limit ms', async ({ given, limit }) => {
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  try {
    await withServer((_req, res) => res.end('audio'), async (baseUrl) => {
      await new OpenAITextToSpeechProvider({ apiKey, baseUrl, model: 'tts-1', timeoutMs: given }).synthesize('hello');
    });
    expect(timeout.mock.calls).toEqual([[limit]]);
  } finally {
    timeout.mockRestore();
  }
});

it('keeps a relative speech URL and the requested model and voice for a custom transport', async () => {
  await withServer((_req, res) => res.end('audio'), async (baseUrl) => {
    const provider = new OpenAITextToSpeechProvider({
      apiKey,
      baseUrl: '',
      fetchImpl: (input, init) => {
        expect(input).toBe('/audio/speech');
        expect(init?.body).toBe('{"model":"custom","voice":"reader","input":"hello","response_format":"mp3","speed":1.1}');
        return fetch(`${baseUrl}${input}`, init);
      },
    });
    await provider.synthesize('hello', { model: 'custom', voice: 'reader', speed: 1.1 });
  });
});

describe('Deepgram speech', () => {
  it('sends mip_opt_out only when the provider opts out', async () => {
    const urls: string[] = [];
    await withServer((req, res) => {
      urls.push(req.url ?? '');
      res.end('audio');
    }, async (baseUrl) => {
      await new DeepgramTextToSpeechProvider({ apiKey, baseUrl }).synthesize('hello');
      await new DeepgramTextToSpeechProvider({ apiKey, baseUrl, mipOptOut: true }).synthesize('hello');
    });
    expect(urls).toEqual([
      '/speak?model=aura-2-thalia-en&encoding=mp3',
      '/speak?model=aura-2-thalia-en&encoding=mp3&mip_opt_out=true',
    ]);
  });

  it('keeps each caller\'s encoding of a custom voice name', async () => {
    const urls: string[] = [];
    await withServer((req, res) => {
      urls.push(req.url ?? '');
      res.end('audio');
    }, async (baseUrl) => {
      const voice = 'a b~';
      await new DeepgramTextToSpeechProvider({ apiKey, baseUrl, voice }).synthesize('hello');
      await new DeepgramAuraBatchTTS({ apiKey, baseUrl, voice }).synthesize('hello');
    });
    expect(urls).toEqual(['/speak?model=a%20b~&encoding=mp3', '/speak?model=a+b%7E&encoding=mp3']);
  });

  it('sends a chunk only after the one before it has been answered and joins the audio in order', async () => {
    let answerFirst!: () => void;
    const held = new Promise<void>((resolve) => { answerFirst = resolve; });
    let sent = 0;
    const provider = new DeepgramTextToSpeechProvider({
      apiKey,
      fetchImpl: async () => {
        if (++sent > 1) return new Response('two');
        await held;
        return new Response('one');
      },
    });
    const result = provider.synthesize('x'.repeat(2100));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sent).toBe(1);
    answerFirst();
    expect((await result).audioBuffer.toString()).toBe('onetwo');
    expect(sent).toBe(2);
  });
});

describe('Transcription requests', () => {
  it('uses the full endpoint and rounds the timeout up for each key attempt', async () => {
    const urls: string[] = [];
    await withServer((req, res) => {
      urls.push(req.url ?? '');
      if (urls.length === 1) {
        res.writeHead(401);
        res.end('no');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('hi');
    }, async (baseUrl) => {
      const provider = new OpenAIWhisperSpeechToTextProvider({
        apiKey: 'first,second',
        baseUrl,
        endpoint: `${baseUrl}/custom`,
        timeoutMs: 5000.5,
      });
      const timeout = vi.spyOn(AbortSignal, 'timeout');
      try {
        await expect(provider.transcribe({ data: audio })).resolves.toMatchObject({ text: 'hi' });
        expect(timeout.mock.calls).toEqual([[5001], [5001]]);
      } finally {
        timeout.mockRestore();
      }
    });
    expect(urls).toEqual(['/custom', '/custom']);
  });

  it.each([
    { bytes: 1_000_000, limit: 310_000 },
    { bytes: 32_044, limit: 300_321 },
  ])('allows $limit ms for $bytes bytes of audio by default', async ({ bytes, limit }) => {
    await withServer((_req, res) => {
      res.end('{}');
    }, async (baseUrl) => {
      const provider = new DeepgramBatchSTTProvider({ apiKey, fetchImpl: localListen(baseUrl) });
      const timeout = vi.spyOn(AbortSignal, 'timeout');
      try {
        await provider.transcribe({ data: Buffer.alloc(bytes) });
        expect(timeout).toHaveBeenCalledWith(limit);
      } finally {
        timeout.mockRestore();
      }
    });
  });

  it.each([
    { suffix: '?tenant=a', url: '/listen?tenant=a&model=nova-3&language=en&smart_format=true&mip_opt_out=true' },
    { suffix: '#primary', url: '/listen?model=nova-3&language=en&smart_format=true&mip_opt_out=true' },
  ])('adds its fields to an endpoint that ends in $suffix', async ({ suffix, url }) => {
    const urls: string[] = [];
    await withServer((req, res) => {
      urls.push(req.url ?? '');
      res.end(JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: 'hi' }] }] } }));
    }, async (baseUrl) => {
      await new DeepgramPreRecordedBatchSTT({ apiKey, baseUrl: `${baseUrl}/listen${suffix}`, mipOptOut: true }).transcribe(audio);
    });
    expect(urls).toEqual([url]);
  });

  it('shares what it learned about a key with every client that sends to the same address', async () => {
    const keys: string[] = [];
    await withServer((req, res) => {
      keys.push(req.headers.authorization ?? '');
      const refused = req.headers.authorization === 'Bearer spent';
      res.writeHead(refused ? 401 : 200, { 'Content-Type': 'text/plain' });
      res.end(refused ? 'no' : 'hi');
    }, async (baseUrl) => {
      const config = { apiKey: 'spent,good', keyPool: { strategy: 'ordered' as const } };
      await new OpenAIWhisperSpeechToTextProvider({ ...config, baseUrl }).transcribe({ data: audio });
      await new OpenAIWhisperSpeechToTextProvider({ ...config, endpoint: `${baseUrl}/audio/transcriptions` }).transcribe({ data: audio });
    });
    expect(keys).toEqual(['Bearer spent', 'Bearer good', 'Bearer good']);
  });

  it('keeps the query fields, order and escaping of each listen request', async () => {
    const urls: string[] = [];
    await withServer((req, res) => {
      urls.push(req.url ?? '');
      res.end(JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: 'hi' }] }] } }));
    }, async (baseUrl) => {
      const config = { apiKey, model: 'a b~', language: 'en-US', mipOptOut: true };
      await new DeepgramBatchSTTProvider({ ...config, fetchImpl: localListen(baseUrl) })
        .transcribe({ data: audio }, { enableSpeakerDiarization: true });
      await new DeepgramPreRecordedBatchSTT({ ...config, baseUrl: `${baseUrl}/custom` }).transcribe(audio);
    });
    expect(urls).toEqual([
      '/listen?model=a%20b~&punctuate=true&diarize=true&language=en-US&mip_opt_out=true',
      '/custom?model=a+b%7E&language=en-US&smart_format=true&mip_opt_out=true',
    ]);
  });
});
