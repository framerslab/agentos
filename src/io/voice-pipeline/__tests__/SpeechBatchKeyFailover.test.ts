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

    responder = async () => {
      throw new DOMException('Timed out', 'TimeoutError');
    };
    await expect(tts.synthesize('late line')).rejects.toThrow(/Timed out/);
    expect(seen).toEqual([`Bearer ${k1}`, `Bearer ${k1}`, `Bearer ${k1}`]);
    expect(events).toEqual([]);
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
    expect(calls.map((c) => c.key)).toEqual([k1, k2]);
    expect(calls[0].url).toBe('https://api.elevenlabs.io/v1/text-to-speech/voice-el-1?output_format=mp3_44100_128');
    expect(events).toEqual([
      { provider: 'elevenlabs', fromSlot: 1, toSlot: 2, total: 2, reason: 'quota', status: 401 },
    ]);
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
