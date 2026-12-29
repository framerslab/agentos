import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

import { OpenAIBatchTTS, OPENAI_BATCH_TTS_NO_MODEL_MESSAGE } from '../providers/OpenAIBatchTTS.js';

/** The first millisecond of the day OpenAI shuts down tts-1 and tts-1-hd, as the retirement table holds it. */
const SHUTDOWN = Date.parse('2027-01-06T00:00:00Z');
/** A fixed clock before the shutdown, so the tests that send a request read no real date. */
const beforeShutdown = (): number => Date.parse('2026-12-24T00:00:00Z');

describe('OpenAIBatchTTS', () => {
  let tts: OpenAIBatchTTS;

  beforeEach(() => {
    mockFetch.mockReset();
    tts = new OpenAIBatchTTS({ apiKey: 'test-key', model: 'tts-1', now: beforeShutdown });
  });

  it('has correct providerId', () => {
    expect(tts.providerId).toBe('openai-tts-1');
  });

  it('providerId reflects model', () => {
    const hd = new OpenAIBatchTTS({ apiKey: 'k', model: 'tts-1-hd' });
    expect(hd.providerId).toBe('openai-tts-1-hd');
  });

  it('synthesize calls OpenAI speech endpoint', async () => {
    const fakeAudio = Buffer.from('fake-audio-data');
    mockFetch.mockResolvedValue({
      ok: true,
      arrayBuffer: () => Promise.resolve(fakeAudio.buffer),
    });

    const result = await tts.synthesize('Hello world');

    expect(mockFetch).toHaveBeenCalledOnce();
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/audio/speech');
    expect(opts.method).toBe('POST');
    const body = JSON.parse(opts.body);
    expect(body.model).toBe('tts-1');
    expect(body.input).toBe('Hello world');
    expect(body.voice).toBe('nova');
    expect(body.response_format).toBe('mp3');
    expect(result.provider).toBe('openai-tts-1');
    expect(result.format).toBe('mp3');
    expect(result.audio).toBeInstanceOf(Buffer);
  });

  it('passes voice and speed from config', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      arrayBuffer: () => Promise.resolve(Buffer.from('audio').buffer),
    });

    await tts.synthesize('Test', { voice: 'echo', speed: 1.5 });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.voice).toBe('echo');
    expect(body.speed).toBe(1.5);
  });

  it('throws on API error', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      text: () => Promise.resolve('Rate limited'),
    });

    await expect(tts.synthesize('Test')).rejects.toThrow('OpenAI TTS failed: 429');
  });

  it('passes an AbortSignal to fetch so hung calls cannot block forever', async () => {
    // Regression for 2026-05-18: a slow / unhealthy upstream wedged
    // the SentenceChunkedTTSManager's flush for minutes, blocking the
    // narrator turn pipeline. The fix attaches AbortSignal.timeout
    // so a single hung call aborts in bounded time.
    mockFetch.mockResolvedValue({
      ok: true,
      arrayBuffer: () => Promise.resolve(Buffer.from('a').buffer),
    });

    await tts.synthesize('Hi');

    const [, opts] = mockFetch.mock.calls[0];
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  });

  it('honors expressiveness.speed when no top-level speed is set and reports it', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      arrayBuffer: () => Promise.resolve(Buffer.from('audio').buffer),
    });

    const result = await tts.synthesize('Quick', {
      expressiveness: { speed: 1.25, stability: 0.2 },
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.speed).toBe(1.25);
    // OpenAI has no prosody knobs beyond speed — only speed is reported.
    expect(result.appliedExpressiveness).toEqual(['speed']);
  });

  it('keeps top-level speed authoritative over expressiveness.speed', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      arrayBuffer: () => Promise.resolve(Buffer.from('audio').buffer),
    });

    await tts.synthesize('Quick', { speed: 0.8, expressiveness: { speed: 1.25 } });
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).speed).toBe(0.8);
  });

  it('reports nothing when expressiveness carries only unsupported knobs', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      arrayBuffer: () => Promise.resolve(Buffer.from('audio').buffer),
    });

    const result = await tts.synthesize('Plain', {
      expressiveness: { stability: 0.9, style: 0.4 },
    });
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.speed).toBeUndefined();
    expect(result.appliedExpressiveness).toBeUndefined();
  });

  describe('with no model', () => {
    it('is built without a throw, under the id openai-tts', () => {
      const bare = new OpenAIBatchTTS({ apiKey: 'test-key' });

      expect(bare.providerId).toBe('openai-tts');
      expect(bare.priority).toBe(90);
      expect(bare.capabilities.streaming).toBe(false);
    });

    it('names the shutdown, the three models and the Realtime provider in its message', () => {
      expect(OPENAI_BATCH_TTS_NO_MODEL_MESSAGE).toContain('6 January 2027');
      expect(OPENAI_BATCH_TTS_NO_MODEL_MESSAGE).toContain('tts-1, tts-1-hd and gpt-4o-mini-tts');
      expect(OPENAI_BATCH_TTS_NO_MODEL_MESSAGE).toContain('OpenAIRealtimeBatchTTS');
      expect(OPENAI_BATCH_TTS_NO_MODEL_MESSAGE).toContain('gpt-realtime-2.1-mini');
    });

    it('answers its health check not ok with the message, and probes no key', async () => {
      const healthProbe = vi.fn(async () => ({ ok: true, status: 200, latencyMs: 1 }));
      const bare = new OpenAIBatchTTS({ apiKey: 'test-key', healthProbe });

      expect(await bare.healthCheck()).toEqual({
        ok: false,
        error: { class: 'unknown', message: OPENAI_BATCH_TTS_NO_MODEL_MESSAGE },
      });
      expect(healthProbe).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('throws the message from synthesize, before any request, on any date', async () => {
      for (const now of [beforeShutdown, () => SHUTDOWN, () => SHUTDOWN + 365 * 86_400_000]) {
        const bare = new OpenAIBatchTTS({ apiKey: 'test-key', now });
        await expect(bare.synthesize('Hello')).rejects.toThrow(OPENAI_BATCH_TTS_NO_MODEL_MESSAGE);
      }
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('reads an empty model as none', async () => {
      const bare = new OpenAIBatchTTS({ apiKey: 'test-key', model: '' });

      expect(bare.providerId).toBe('openai-tts');
      await expect(bare.synthesize('Hello')).rejects.toThrow(OPENAI_BATCH_TTS_NO_MODEL_MESSAGE);
    });
  });

  describe.each(['tts-1', 'tts-1-hd', 'gpt-4o-mini-tts'])('with the model %s a host names', (model) => {
    const audio = (): void => {
      mockFetch.mockResolvedValue({ ok: true, arrayBuffer: () => Promise.resolve(Buffer.from('audio').buffer) });
    };

    it('posts to /v1/audio/speech in the last millisecond before the shutdown', async () => {
      audio();
      const named = new OpenAIBatchTTS({ apiKey: 'test-key', model, now: () => SHUTDOWN - 1 });

      const result = await named.synthesize('Hello');

      expect(mockFetch).toHaveBeenCalledOnce();
      expect(mockFetch.mock.calls[0][0]).toBe('https://api.openai.com/v1/audio/speech');
      expect(JSON.parse(mockFetch.mock.calls[0][1].body).model).toBe(model);
      expect(result.provider).toBe(`openai-${model}`);
    });

    it('throws the retirement error on the shutdown date and after it, before any request', async () => {
      audio();
      for (const at of [SHUTDOWN, SHUTDOWN + 1, SHUTDOWN + 365 * 86_400_000]) {
        const named = new OpenAIBatchTTS({ apiKey: 'test-key', model, now: () => at });
        await expect(named.synthesize('Hello')).rejects.toThrow('speech retirement admission refused');
      }
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('reads the clock at each call, so a provider built before the date stops on it', async () => {
      audio();
      let at = SHUTDOWN - 1;
      const named = new OpenAIBatchTTS({ apiKey: 'test-key', model, now: () => at });

      await named.synthesize('Hello');
      at = SHUTDOWN;

      await expect(named.synthesize('Hello')).rejects.toThrow('speech retirement admission refused');
      expect(mockFetch).toHaveBeenCalledOnce();
    });

    it('answers its health check from the probe before the date, and not ok from it with no probe', async () => {
      const healthProbe = vi.fn(async () => ({ ok: true, status: 200, latencyMs: 7 }));
      let at = SHUTDOWN - 1;
      const named = new OpenAIBatchTTS({ apiKey: 'test-key', model, now: () => at, healthProbe });

      expect(await named.healthCheck()).toEqual({ ok: true, latencyMs: 7 });
      at = SHUTDOWN;

      expect(await named.healthCheck()).toEqual({
        ok: false,
        error: { class: 'unknown', message: 'speech retirement admission refused' },
      });
      expect(healthProbe).toHaveBeenCalledOnce();
    });
  });

  describe('with a baseUrl', () => {
    beforeEach(() => {
      mockFetch.mockImplementation(async () => new Response('audio'));
    });

    it.each([
      ['tts-1', 'tts-1'],
      ['kokoro', 'kokoro'],
      // As a compatible server was called before OpenAI's own endpoint lost its default.
      [undefined, 'tts-1'],
    ])("of the host's own server, asked for %s, sends %s before and after the day OpenAI's models end", async (model, sent) => {
      for (const at of [SHUTDOWN - 1, SHUTDOWN, SHUTDOWN + 365 * 86_400_000]) {
        mockFetch.mockClear();
        const local = new OpenAIBatchTTS({ apiKey: 'local', baseUrl: 'http://localhost:8880/v1', model, now: () => at });

        const clip = await local.synthesize('Hello');

        expect(mockFetch).toHaveBeenCalledOnce();
        expect(mockFetch.mock.calls[0][0]).toBe('http://localhost:8880/v1/audio/speech');
        expect(JSON.parse(mockFetch.mock.calls[0][1].body).model).toBe(sent);
        expect(local.providerId).toBe(`openai-${sent}`);
        expect(clip.provider).toBe(`openai-${sent}`);
      }
    });

    it("of the host's own server answers its health check from the probe after that day", async () => {
      const healthProbe = vi.fn(async () => ({ ok: true, status: 200, latencyMs: 3 }));
      const local = new OpenAIBatchTTS({
        apiKey: 'local',
        baseUrl: 'http://localhost:8880/v1',
        now: () => SHUTDOWN,
        healthProbe,
      });

      expect(await local.healthCheck()).toEqual({ ok: true, latencyMs: 3 });
      expect(healthProbe).toHaveBeenCalledOnce();
    });

    it.each(['https://api.openai.com/v1', 'https://API.openai.com/v1/', 'https://eu.api.openai.com/v1', '', ' '])(
      'of %j is OpenAI: no default model, and no speech from the day its models end',
      async (baseUrl) => {
        const bare = new OpenAIBatchTTS({ apiKey: 'test-key', baseUrl, now: beforeShutdown });
        const named = new OpenAIBatchTTS({ apiKey: 'test-key', baseUrl, model: 'tts-1', now: () => SHUTDOWN });

        await expect(bare.synthesize('Hello')).rejects.toThrow(OPENAI_BATCH_TTS_NO_MODEL_MESSAGE);
        await expect(named.synthesize('Hello')).rejects.toThrow('speech retirement admission refused');
        expect(mockFetch).not.toHaveBeenCalled();
      }
    );
  });
});
