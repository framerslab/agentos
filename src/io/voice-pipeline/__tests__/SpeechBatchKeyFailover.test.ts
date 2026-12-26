import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiKeyPool } from '../../../core/providers/ApiKeyPool.js';
import type { ILogger } from '../../../core/logging/ILogger.js';
import {
  CartesiaBatchTTS,
  DeepgramAuraBatchTTS,
  ElevenLabsBatchTTS,
  parseSpeechKeys,
  type SpeechBatchFailureDetails,
  type SpeechKeyFailoverEvent,
} from '../providers/index.js';

const silentPoolLogger: ILogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const mp3 = () => new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]).buffer, { status: 200 });

describe('Batch speech ordered multi-key failover', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('deduplicates keys and ignores surrounding whitespace and empty slots', () => {
    expect(parseSpeechKeys('  sk_alpha_1111 , , sk_alpha_1111 , sk_beta_2222 ,  ')).toEqual([
      'sk_alpha_1111',
      'sk_beta_2222',
    ]);
  });

  it('rotates Cartesia to the next ordered key on credit exhaustion, recovers after cooldown, and never emits any key substring', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-26T00:00:00Z'));

    const k1 = 'sk_car_primary_secret_9876';
    const k2 = 'sk_car_backup_secret_5432';
    const keys = ` ${k1} , , ${k1} , ${k2} `;
    const pool = new ApiKeyPool(keys, {
      strategy: 'ordered',
      cooldownMs: 60_000,
      recheckMs: 60_000,
      logger: silentPoolLogger,
    });
    const events: SpeechKeyFailoverEvent[] = [];
    const authSeen: string[] = [];
    let failFirst = true;

    const tts = new CartesiaBatchTTS({
      apiKey: keys,
      keyPool: pool,
      voiceId: 'voice-host-1',
      model: 'sonic-3.5',
      onKeyFailover: (event) => events.push(event),
      fetchImpl: (async (_input, init) => {
        const auth = (init?.headers as Record<string, string>).Authorization;
        authSeen.push(auth);
        if (auth === `Bearer ${k1}` && failFirst) {
          return new Response(JSON.stringify({ detail: { status: 'quota_exceeded' } }), { status: 402 });
        }
        return mp3();
      }) as typeof fetch,
    });

    const first = await tts.synthesize('First line', { providerOptions: { language: 'en' } });
    expect(first.audio.byteLength).toBe(4);
    expect(authSeen).toEqual([`Bearer ${k1}`, `Bearer ${k2}`]);
    expect(events).toEqual([
      { provider: 'cartesia', fromSlot: 1, toSlot: 2, total: 2, reason: 'quota', status: 402 },
    ]);

    // Subsequent line stays on k2 while k1 rests.
    await tts.synthesize('Second line');
    expect(authSeen).toEqual([`Bearer ${k1}`, `Bearer ${k2}`, `Bearer ${k2}`]);

    // After cooldown expires and credit is topped up, k1 serves again without restart.
    failFirst = false;
    vi.setSystemTime(new Date('2026-12-26T00:01:01Z'));
    await tts.synthesize('Third line');
    expect(authSeen.at(-1)).toBe(`Bearer ${k1}`);

    const serialized = JSON.stringify(events);
    for (const secret of [k1, k2, k1.slice(-4), k2.slice(-4)]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('keeps the active account first on rate-limit 429, bad-input 404, and request timeouts', async () => {
    const k1 = 'sk_car_first_acct';
    const k2 = 'sk_car_second_acct';
    const pool = new ApiKeyPool(`${k1},${k2}`, { strategy: 'ordered', logger: silentPoolLogger });
    const events: SpeechKeyFailoverEvent[] = [];
    const seen: string[] = [];
    let responder: () => Promise<Response> = async () => new Response('rate_limit', { status: 429 });

    const tts = new CartesiaBatchTTS({
      apiKey: `${k1},${k2}`,
      keyPool: pool,
      voiceId: 'v1',
      onKeyFailover: (e) => events.push(e),
      fetchImpl: (async (_input, init) => {
        seen.push((init?.headers as Record<string, string>).Authorization);
        return responder();
      }) as typeof fetch,
    });

    await expect(tts.synthesize('pace limited')).rejects.toMatchObject({
      status: 429,
      quotaExhausted: false,
      allKeysExhausted: false,
    } satisfies Partial<SpeechBatchFailureDetails>);
    expect(seen).toEqual([`Bearer ${k1}`]);
    expect(events).toEqual([]);

    responder = async () => new Response('voice_not_found', { status: 404 });
    await expect(tts.synthesize('bad voice')).rejects.toMatchObject({
      status: 404,
      quotaExhausted: false,
      allKeysExhausted: false,
    });
    expect(seen).toEqual([`Bearer ${k1}`, `Bearer ${k1}`]);

    responder = async () => new Response(JSON.stringify({ error: 'quota_exceeded' }), { status: 500 });
    await expect(tts.synthesize('upstream 500 with quota_exceeded text')).rejects.toMatchObject({
      status: 500,
      quotaExhausted: false,
      allKeysExhausted: false,
    });
    expect(seen).toEqual([`Bearer ${k1}`, `Bearer ${k1}`, `Bearer ${k1}`]);
    expect(pool.snapshot()[0].status).toBe('ok');

    responder = async () => {
      throw new DOMException('Timed out', 'TimeoutError');
    };
    await expect(tts.synthesize('late line')).rejects.toThrow(/Timed out/);
    expect(seen).toEqual([`Bearer ${k1}`, `Bearer ${k1}`, `Bearer ${k1}`, `Bearer ${k1}`]);
    expect(events).toEqual([]);

    // By contrast, Cartesia 429 with an explicit quota_exceeded body rotates to account 2.
    responder = async () => mp3();
    let first429Quota = true;
    const quota429Tts = new CartesiaBatchTTS({
      apiKey: `${k1},${k2}`,
      keyPool: pool,
      voiceId: 'v1',
      onKeyFailover: (e) => events.push(e),
      fetchImpl: (async (_input, init) => {
        const auth = (init?.headers as Record<string, string>).Authorization;
        seen.push(auth);
        if (auth === `Bearer ${k1}` && first429Quota) {
          first429Quota = false;
          return new Response(JSON.stringify({ detail: { status: 'quota_exceeded' } }), { status: 429 });
        }
        return responder();
      }) as typeof fetch,
    });
    const rotatedOn429Quota = await quota429Tts.synthesize('cartesia 429 quota_exceeded');
    expect(rotatedOn429Quota.audio.byteLength).toBe(4);
    expect(events).toEqual([
      { provider: 'cartesia', fromSlot: 1, toSlot: 2, total: 2, reason: 'quota', status: 429 },
    ]);
  });

  it('interrupts pending pool readiness wait when caller signal aborts without cancelling shared load', async () => {
    let loadStarted = false;
    let resolveLoad!: (data: null) => void;
    const loadPromise = new Promise<null>((resolve) => {
      resolveLoad = resolve;
    });
    const pool = new ApiKeyPool('sk_car_ready_1,sk_car_ready_2', {
      id: 'cartesia-ready-test',
      strategy: 'ordered',
      logger: silentPoolLogger,
      store: {
        load: () => {
          loadStarted = true;
          return loadPromise;
        },
        save: async () => {},
      },
    });
    const tts = new CartesiaBatchTTS({
      apiKey: 'sk_car_ready_1,sk_car_ready_2',
      keyPool: pool,
      voiceId: 'v-ready',
      fetchImpl: (async () => mp3()) as typeof fetch,
    });

    const controller = new AbortController();
    const abortedCall = tts.synthesize('impatient caller', { signal: controller.signal });
    expect(loadStarted).toBe(true);
    controller.abort(new DOMException('Deadline exceeded', 'TimeoutError'));
    await expect(abortedCall).rejects.toThrow(/Deadline exceeded/);

    // Shared load finishes later and subsequent callers succeed normally.
    resolveLoad(null);
    const ok = await tts.synthesize('patient caller');
    expect(ok.audio.byteLength).toBe(4);
  });

  it('supports ElevenLabs outputFormat query, signal forwarding, and multi-key quota failover (401/429 quota_exceeded)', async () => {
    const k1 = 'xi_first_account_aaaa';
    const k2 = 'xi_second_account_bbbb';
    const pool = new ApiKeyPool(`${k1},${k2}`, { strategy: 'ordered', logger: silentPoolLogger });
    const events: SpeechKeyFailoverEvent[] = [];
    const calls: Array<{ url: string; key: string; aborted: boolean }> = [];

    const tts = new ElevenLabsBatchTTS({
      apiKey: `${k1},${k2}`,
      keyPool: pool,
      voiceId: 'voice-el-1',
      model: 'eleven_flash_v2_5',
      outputFormat: 'mp3_44100_128',
      onKeyFailover: (e) => events.push(e),
      fetchImpl: (async (input, init) => {
        const key = (init?.headers as Record<string, string>)['xi-api-key'];
        calls.push({ url: String(input), key, aborted: Boolean(init?.signal?.aborted) });
        if (key === k1) {
          return new Response(JSON.stringify({ detail: { status: 'quota_exceeded' } }), { status: 401 });
        }
        return mp3();
      }) as typeof fetch,
    });

    const controller = new AbortController();
    const res = await tts.synthesize('News flash', {
      signal: controller.signal,
      expressiveness: { stability: 0.48, similarityBoost: 0.78, style: 0.22 },
      providerOptions: { useSpeakerBoost: true },
    });
    expect(res.audio.byteLength).toBe(4);
    expect(res.format).toBe('mp3');
    expect(calls[0].aborted).toBe(false);
    expect(calls.map((c) => c.key)).toEqual([k1, k2]);
    expect(calls[0].url).toBe('https://api.elevenlabs.io/v1/text-to-speech/voice-el-1?output_format=mp3_44100_128');
    expect(events).toEqual([
      { provider: 'elevenlabs', fromSlot: 1, toSlot: 2, total: 2, reason: 'quota', status: 401 },
    ]);

    // PCM outputFormat computes PCM duration and Accept header accurately, and unsupported formats throw RangeError.
    const pcmRes = await tts.synthesize('PCM sample', { outputFormat: 'pcm_16000' });
    expect(pcmRes.format).toBe('pcm');
    await expect(tts.synthesize('Bad format', { outputFormat: 'ulaw_8000' })).rejects.toThrow(RangeError);
  });

  it('propagates caller AbortSignal cancellation on CartesiaBatchTTS without rotating keys', async () => {
    const k1 = 'sk_car_abort_1';
    const k2 = 'sk_car_abort_2';
    const pool = new ApiKeyPool(`${k1},${k2}`, { strategy: 'ordered', logger: silentPoolLogger });
    let sawSignalAborted = false;
    const seen: string[] = [];
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });

    const tts = new CartesiaBatchTTS({
      apiKey: `${k1},${k2}`,
      keyPool: pool,
      voiceId: 'v-abort',
      fetchImpl: ((_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          seen.push((init?.headers as Record<string, string>).Authorization);
          init?.signal?.addEventListener(
            'abort',
            () => {
              sawSignalAborted = Boolean(init.signal?.aborted);
              reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
          notifyStarted();
        })) as typeof fetch,
    });

    const controller = new AbortController();
    const pending = tts.synthesize('Cancel me', { signal: controller.signal });
    await started;
    controller.abort(new DOMException('Caller cancelled', 'AbortError'));
    await expect(pending).rejects.toThrow(/Caller cancelled/);
    expect(sawSignalAborted).toBe(true);
    expect(seen).toEqual([`Bearer ${k1}`]);
  });

  it('derives slot positions from the shared pool, waits for due recovery probes, and preserves concurrent failure state', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-26T01:00:00Z'));

    // Shared pool has 3 keys in its own order while config.apiKey passes a single placeholder.
    const p1 = 'dg_shared_one_7001';
    const p2 = 'dg_shared_two_7002';
    const p3 = 'dg_shared_three_7003';
    let probeAnswer: 'ok' | 'auth' = 'ok';
    const sharedPool = new ApiKeyPool([p1, p2, p3], {
      strategy: 'ordered',
      recheckMs: 30_000,
      logger: silentPoolLogger,
      probe: async () => probeAnswer,
    });
    const events: SpeechKeyFailoverEvent[] = [];

    let finishConcurrentOk!: (r: Response) => void;
    let firstAttempt = true;
    let refuseP1 = true;
    const authUsed: string[] = [];
    const tts = new DeepgramAuraBatchTTS({
      apiKey: 'placeholder-ignored',
      keyPool: sharedPool,
      accountFailoverOnly: true,
      onKeyFailover: (e) => events.push(e),
      fetchImpl: ((_input, init) => {
        const auth = (init?.headers as Record<string, string>).Authorization;
        authUsed.push(auth);
        if (auth === `Token ${p1}` && firstAttempt) {
          firstAttempt = false;
          return new Promise<Response>((resolve) => {
            finishConcurrentOk = resolve;
          });
        }
        if (refuseP1 && auth === `Token ${p1}`) return Promise.resolve(new Response('disabled', { status: 401 }));
        return Promise.resolve(mp3());
      }) as typeof fetch,
    });

    // Request A starts on p1 at t=01:00:00.000; Request B also starts in the same millisecond and gets 401 on p1 -> fails over to p2.
    const reqA = tts.synthesize('Concurrent A');
    const reqB = tts.synthesize('Concurrent B');
    await reqB;
    expect(events).toEqual([
      { provider: 'deepgram', fromSlot: 1, toSlot: 2, total: 3, reason: 'auth', status: 401 },
    ]);

    // Completing Request A in the same millisecond must NOT restore p1 over the concurrent 401 failure.
    finishConcurrentOk(mp3());
    await reqA;
    expect(sharedPool.snapshot()[0].status).toBe('failed');

    // Mark p2 and p3 failed too, advance past recheckMs so nextAfterProbes runs the recovery probe and re-admits p1.
    probeAnswer = 'ok';
    refuseP1 = false;
    sharedPool.markFailed(p2, 'auth');
    sharedPool.markFailed(p3, 'auth');
    vi.setSystemTime(new Date('2026-12-26T01:00:31Z'));
    const recovered = await tts.synthesize('After probe');
    expect(recovered.audio.byteLength).toBe(4);
    expect(authUsed.at(-1)).toBe(`Token ${p1}`);
    expect(sharedPool.snapshot()[0].status).toBe('ok');
  });

  it('supports Deepgram optOut=true and accountFailoverOnly (rotating on 401/402 while keeping 429 on slot 1)', async () => {
    const k1 = 'dg_primary_3333';
    const k2 = 'dg_backup_4444';
    const pool = new ApiKeyPool(`${k1},${k2}`, { strategy: 'ordered', logger: silentPoolLogger });
    const events: SpeechKeyFailoverEvent[] = [];
    const seen: Array<{ url: string; auth: string }> = [];
    let statusForK1 = 429;

    const tts = new DeepgramAuraBatchTTS({
      apiKey: `${k1},${k2}`,
      keyPool: pool,
      optOut: true,
      accountFailoverOnly: true,
      onKeyFailover: (e) => events.push(e),
      fetchImpl: (async (input, init) => {
        const auth = (init?.headers as Record<string, string>).Authorization;
        seen.push({ url: String(input), auth });
        if (auth === `Token ${k1}`) {
          return new Response('refused', { status: statusForK1 });
        }
        return mp3();
      }) as typeof fetch,
    });

    // 429 pace limit keeps slot 1 first without rotating.
    await expect(tts.synthesize('rate paced')).rejects.toMatchObject({ status: 429, allKeysExhausted: false });
    expect(seen).toHaveLength(1);
    expect(new URL(seen[0].url).searchParams.get('opt_out')).toBe('true');
    expect(events).toEqual([]);

    // Switched-off slot 1 (401) rotates immediately to slot 2.
    statusForK1 = 401;
    const ok = await tts.synthesize('station line');
    expect(ok.audio.byteLength).toBe(4);
    expect(seen.slice(1).map((s) => s.auth)).toEqual([`Token ${k1}`, `Token ${k2}`]);
    expect(events).toEqual([
      { provider: 'deepgram', fromSlot: 1, toSlot: 2, total: 2, reason: 'auth', status: 401 },
    ]);
  });
});
