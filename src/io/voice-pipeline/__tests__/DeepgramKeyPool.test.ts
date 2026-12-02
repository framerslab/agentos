import { EventEmitter, once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listedErrorFields } from '../../../core/logging/events.js';
import { SpeechRuntime } from '../../speech/SpeechRuntime.js';
import { getKeyPool, resetAllPools } from '../../../core/providers/ApiKeyPoolRegistry.js';
import { createVoiceProvidersFromEnv } from '../env-constructor.js';
import { DeepgramAuraBatchTTS } from '../providers/DeepgramAuraBatchTTS.js';
import { DeepgramAuraStreamingTTS } from '../providers/DeepgramAuraStreamingTTS.js';
import { DeepgramPreRecordedBatchSTT } from '../providers/DeepgramPreRecordedBatchSTT.js';
import { DeepgramStreamingSTT } from '../providers/DeepgramStreamingSTT.js';
import { deepgramHealthProbe, readDeepgramUpgradeRefusal } from '../providers/deepgramKeyPool.js';
import { StreamingTTSChain } from '../providers/StreamingTTSChain.js';
import { defaultCapabilities } from '../HealthyProvider.js';
import type { StreamingTTSSession } from '../types.js';

const KEYS = 'dg-test-1,dg-test-2';
const FIRST = 'Token dg-test-1';
const SECOND = 'Token dg-test-2';

interface StubWebSocketServer {
  clients: Set<{ terminate(): void }>;
  close(): void;
}

describe('Deepgram key pools', () => {
  const requests: string[] = [];
  const upgrades: string[] = [];
  const refusals = new Map<string, { status: number; body?: string; truncatedUpgrade?: boolean }>();
  let server: ReturnType<typeof createServer>;
  let sockets: StubWebSocketServer;
  let httpUrl: string;
  let wsUrl: string;

  beforeEach(async () => {
    requests.length = 0;
    upgrades.length = 0;
    refusals.clear();
    vi.stubEnv('AGENTOS_KEY_POOL_STRATEGY', 'round-robin');
    vi.stubEnv('AGENTOS_KEY_POOL_STRATEGY_DEEPGRAM', 'ordered');
    server = createServer((request, response) => {
      const key = request.headers.authorization ?? '';
      requests.push(key);
      request.resume();
      const refusal = !request.url?.startsWith('/v1/projects') && refusals.get(key);
      if (refusal) {
        response.writeHead(refusal.status, { 'Content-Type': 'application/json' });
        response.end(refusal.body);
      } else if (request.url?.startsWith('/v1/listen')) {
        response.end(JSON.stringify({
          results: { channels: [{ alternatives: [{ transcript: 'hello' }] }] },
        }));
      } else {
        response.end(Buffer.from([1, 2]));
      }
    });
    // The repository's ambient ws declaration only describes the client.
    const { WebSocketServer } = (await import('ws')) as unknown as {
      WebSocketServer: new (options: {
        server: typeof server;
        verifyClient: (
          info: { req: IncomingMessage },
          accept: (accepted: boolean, status?: number) => void
        ) => void;
      }) => StubWebSocketServer;
    };
    sockets = new WebSocketServer({
      server,
      verifyClient({ req }, accept) {
        const key = req.headers.authorization ?? '';
        upgrades.push(key);
        const refusal = refusals.get(key);
        if (refusal?.truncatedUpgrade) {
          req.socket.end(`HTTP/1.1 ${refusal.status} Unauthorized\r\nContent-Length: 20\r\nConnection: close\r\n\r\n{`);
          return;
        }
        accept(!refusal, refusal?.status);
      },
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    httpUrl = `http://127.0.0.1:${port}/v1`;
    wsUrl = `ws://127.0.0.1:${port}/v1`;
  });

  afterEach(async () => {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetAllPools();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('uses the Deepgram environment strategy ahead of the global strategy', async () => {
    const tts = new DeepgramAuraBatchTTS({ apiKey: KEYS, baseUrl: httpUrl });
    for (const text of ['One', 'Two', 'Three']) await tts.synthesize(text);
    expect(requests).toEqual([FIRST, FIRST, FIRST]);
  });

  it('hops to the next batch TTS key after a 402', async () => {
    refusals.set(FIRST, { status: 402 });
    const tts = new DeepgramAuraBatchTTS({ apiKey: KEYS, baseUrl: httpUrl });
    await tts.synthesize('One');
    await tts.synthesize('Two');
    expect(requests).toEqual([FIRST, SECOND, SECOND]);
  });

  it.each([
    [403, { err_code: 'INVALID_AUTH', err_msg: 'Invalid credentials.' }],
    [403, { err_code: 'INVALID_API_KEY' }],
    [429, { err_code: 'Too Many Requests' }],
  ])('hops to the next batch TTS key after HTTP %i', async (status, body) => {
    refusals.set(FIRST, { status, body: JSON.stringify(body) });
    const tts = new DeepgramAuraBatchTTS({ apiKey: KEYS, baseUrl: httpUrl });
    await tts.synthesize('One');
    expect(requests).toEqual([FIRST, SECOND]);
  });

  it('opens streaming TTS on the next key after an upgrade returns 401', async () => {
    refusals.set(FIRST, { status: 401 });
    const tts = new DeepgramAuraStreamingTTS({ apiKey: KEYS, baseUrl: `${wsUrl}/speak` });
    const session = await tts.startSession();
    session.close();
    expect(upgrades).toEqual([FIRST, SECOND]);
  });

  it('rotates after a 401 whose upgrade refusal body is cut short', async () => {
    refusals.set(FIRST, { status: 401, truncatedUpgrade: true });
    const tts = new DeepgramAuraStreamingTTS({ apiKey: KEYS, baseUrl: `${wsUrl}/speak` });
    const session = await tts.startSession();
    session.close();
    expect(upgrades).toEqual([FIRST, SECOND]);
  });

  it('keeps a parsed credential refusal and its cause when the upgrade body read fails', () => {
    const response = Object.assign(new PassThrough(), {
      statusCode: 403,
      headers: { 'retry-after': '30' },
    });
    const reject = vi.fn();
    const cause = new Error('refusal body interrupted');
    readDeepgramUpgradeRefusal(response as unknown as IncomingMessage, 'upgrade refused', reject);

    response.write('{"err_code":"INVALID_AUTH"}');
    response.destroy();
    response.emit('error', cause);

    expect(reject).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: 403,
      kind: 'auth',
      retryAfter: '30',
      cause,
    }));
  });

  it('logs a Deepgram request refusal by its listed error type', async () => {
    refusals.set(FIRST, { status: 400 });
    const tts = new DeepgramAuraBatchTTS({ apiKey: 'dg-test-1', baseUrl: httpUrl });
    await expect(tts.synthesize('One').catch(listedErrorFields)).resolves.toMatchObject({
      type: 'DeepgramRequestError',
    });
  });

  it('opens streaming STT on the next key after an upgrade returns 401', async () => {
    refusals.set(FIRST, { status: 401 });
    const stt = new DeepgramStreamingSTT({ apiKey: KEYS, baseUrl: `${wsUrl}/listen` });
    const session = await stt.startSession();
    session.close();
    expect(upgrades).toEqual([FIRST, SECOND]);
  });

  it('sends a single key for pre-recorded STT', async () => {
    const stt = new DeepgramPreRecordedBatchSTT({ apiKey: KEYS, baseUrl: `${httpUrl}/listen` });
    await expect(stt.transcribe(Buffer.from([1, 2]))).resolves.toMatchObject({ transcript: 'hello' });
    expect(requests).toEqual([FIRST]);
  });

  it('shares the registry pool across the factory TTS and STT providers', async () => {
    vi.stubEnv('DEEPGRAM_API_KEY', KEYS);
    const { stt, tts } = createVoiceProvidersFromEnv({
      env: { DEEPGRAM_API_KEY: KEYS, AGENTOS_KEY_POOL_STRATEGY_DEEPGRAM: 'ordered' },
    });
    getKeyPool('DEEPGRAM_API_KEY').markFailed('dg-test-1', 'auth');
    const fetchImpl = globalThis.fetch;
    vi.stubGlobal('fetch', (_url: string, options: RequestInit) =>
      fetchImpl(`${httpUrl}/projects`, options)
    );
    expect(await tts.providers[0].healthCheck()).toMatchObject({ ok: true });
    expect(await stt.providers[0].healthCheck()).toMatchObject({ ok: true });
    expect(requests).toEqual([SECOND, SECOND]);
  });

  it('shares a speech runtime failure with the voice factory using the same explicit environment', async () => {
    vi.stubEnv('DEEPGRAM_API_KEY', 'dg-test-other');
    const env = { DEEPGRAM_API_KEY: KEYS, AGENTOS_KEY_POOL_STRATEGY_DEEPGRAM: 'ordered' };
    const fetchImpl = globalThis.fetch;
    vi.stubGlobal('fetch', (url: string, options: RequestInit) =>
      fetchImpl(String(url).replace('https://api.deepgram.com/v1', httpUrl), options)
    );
    refusals.set(FIRST, { status: 402 });
    const runtime = new SpeechRuntime({ env });
    const { tts } = createVoiceProvidersFromEnv({ env });
    await expect(runtime.getSTT()?.transcribe({ data: Buffer.from([1, 2]), mimeType: 'audio/wav' }))
      .resolves.toMatchObject({ text: 'hello' });
    expect(await tts.providers[0].healthCheck()).toMatchObject({ ok: true });
    expect(requests).toEqual([FIRST, SECOND, SECOND]);
  });

  it('re-admits a billing-failed key through the configured host even if body cleanup fails', async () => {
    const probes: Array<{ url: string; method?: string }> = [];
    const fetchImpl = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string, options: RequestInit) => {
      if (input.endsWith('/projects')) {
        probes.push({ url: input, method: options.method });
        const res = await fetchImpl(`${httpUrl}/projects`, options);
        await res.body?.cancel();
        return new Response(new ReadableStream({
          cancel: () => Promise.reject(new Error('cleanup interrupted')),
        }), { status: res.status });
      }
      return fetchImpl(input, options);
    });
    refusals.set(FIRST, { status: 402 });
    const tts = new DeepgramAuraBatchTTS({
      apiKey: KEYS,
      baseUrl: httpUrl,
      keyPool: { strategy: 'ordered', recheckMs: 60_000 },
    });
    await tts.synthesize('One');
    expect(requests).toEqual([FIRST, SECOND]);
    refusals.set(SECOND, { status: 429 });
    await expect(tts.synthesize('Two')).rejects.toMatchObject({ code: 'ALL_KEYS_FAILED' });
    refusals.clear();

    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);
    try {
      await tts.synthesize('Three');
    } finally {
      clock.mockRestore();
    }
    expect(probes).toEqual([{ url: `${httpUrl}/projects`, method: undefined }]);
    expect(requests).toEqual([FIRST, SECOND, SECOND, FIRST, FIRST]);
  });

  it('keeps a successful Deepgram health result when body cleanup rejects', async () => {
    vi.stubGlobal('fetch', async () => new Response(new ReadableStream({
      cancel: () => Promise.reject(new Error('cleanup interrupted')),
    })));
    await expect(deepgramHealthProbe('dg-test-1')).resolves.toMatchObject({ ok: true, status: 200 });
  });

  it('uses the configured HTTP transport and API prefix for a failed key recheck', async () => {
    const outbound = vi.fn(async () => new Response(null, { status: 500 }));
    vi.stubGlobal('fetch', outbound);
    let failPrimary = true;
    const requests: Array<[string, string | null]> = [];
    const apiBase = 'https://deepgram.example.test/proxy/v1';
    const provider = new DeepgramPreRecordedBatchSTT({
      apiKey: KEYS,
      baseUrl: `${apiBase}/listen`,
      keyPool: { strategy: 'ordered', recheckMs: 60_000 },
      fetchImpl: async (url, init) => {
        const auth = new Headers(init?.headers).get('authorization');
        requests.push([new URL(url).pathname, auth]);
        if (url === `${apiBase}/projects`) return new Response(null, { status: 200 });
        if (auth === FIRST && failPrimary) return new Response(null, { status: 401 });
        if (auth === SECOND && !failPrimary) return new Response(null, { status: 429 });
        return Response.json({
          results: { channels: [{ alternatives: [{ transcript: 'hello' }] }] },
        });
      },
    });
    await provider.transcribe(Buffer.from([1, 2]));
    failPrimary = false;
    await expect(provider.transcribe(Buffer.from([1, 2]))).rejects.toMatchObject({ code: 'ALL_KEYS_FAILED' });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    try {
      await provider.transcribe(Buffer.from([1, 2]));
    } finally {
      clock.mockRestore();
    }
    expect(outbound).not.toHaveBeenCalled();
    expect(requests).toContainEqual(['/proxy/v1/projects', FIRST]);
  });

  it('reports an exhausted pool and lets the TTS chain use its next provider', async () => {
    refusals.set(FIRST, { status: 401 });
    refusals.set(SECOND, { status: 402 });
    const tts = new DeepgramAuraStreamingTTS({ apiKey: KEYS, baseUrl: `${wsUrl}/speak` });
    await expect(tts.startSession()).rejects.toMatchObject({
      code: 'ALL_KEYS_FAILED',
      details: { kinds: expect.arrayContaining(['auth', 'billing']), retryAfterMs: expect.any(Number) },
    });
    const fallbackSession = Object.assign(new EventEmitter(), {
      pushTokens() {},
      async flush() {},
      cancel() {},
      close() {},
    }) as unknown as StreamingTTSSession;
    const chain = new StreamingTTSChain([tts, {
      providerId: 'fallback',
      priority: 30,
      capabilities: defaultCapabilities({ streaming: true }),
      healthCheck: async () => ({ ok: true }),
      startSession: async () => fallbackSession,
    }]);
    const session = await chain.startSession();
    expect(chain.currentProviderId).toBe('fallback');
    session.close();
    expect(upgrades).toEqual([FIRST, SECOND]);
  });

  it('keeps the key in rotation when a 403 denies access to a model', async () => {
    refusals.set(FIRST, {
      status: 403,
      body: JSON.stringify({
        err_code: 'INSUFFICIENT_PERMISSIONS',
        err_msg: 'This project cannot access the requested model aura-2-thalia-en.',
      }),
    });
    const tts = new DeepgramAuraBatchTTS({ apiKey: KEYS, baseUrl: httpUrl });
    await expect(tts.synthesize('One')).rejects.toThrow(/403/);
    refusals.clear();
    await tts.synthesize('Two');
    expect(requests).toEqual([FIRST, FIRST]);
  });
});
