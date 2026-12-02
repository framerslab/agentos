import { afterEach, describe, expect, it, vi } from 'vitest';
import { ElevenLabsStreamingSTT } from '../providers/ElevenLabsStreamingSTT.js';

/** Reads one field from the multipart body the session builds by hand. */
function formField(body: Buffer, name: string): string | undefined {
  const match = body
    .toString('latin1')
    .match(new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)\\r\\n`));
  return match?.[1];
}

/**
 * Pushes one chunk of audio through a session, flushes it, and returns the
 * body of the single request the session sent to ElevenLabs.
 */
async function transcribeOnce(model?: string): Promise<Buffer> {
  const bodies: Buffer[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(init?.body as unknown as Buffer);
      return new Response(JSON.stringify({ text: 'hello', words: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    })
  );

  const stt = new ElevenLabsStreamingSTT({ apiKey: 'xi-test', model });
  const session = await stt.startSession({ language: 'en' });
  const errors: unknown[] = [];
  session.on('error', (err: unknown) => errors.push(err));
  try {
    session.pushAudio({
      samples: new Float32Array(1600).fill(0.25),
      sampleRate: 16000,
      timestamp: 0,
    });
    await session.flush();
  } finally {
    session.close();
  }

  expect(errors).toEqual([]);
  expect(bodies).toHaveLength(1);
  return bodies[0];
}

describe('ElevenLabsStreamingSTT', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    { status: 401, body: 'unauthorized' },
    { status: 403, body: JSON.stringify({ error: { code: 'invalid_api_key' } }) },
  ])('uses the next ordered key after a health probe returns $status for the primary', async ({
    status, body,
  }) => {
    const stt = new ElevenLabsStreamingSTT({
      apiKey: 'xi-test-1,xi-test-2',
      keyPool: { strategy: 'ordered' },
    });
    const keys: Array<string | null> = [];
    let refusePrimary = false;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const key = new Headers(init?.headers).get('xi-api-key');
      keys.push(key);
      return refusePrimary && key === 'xi-test-1'
        ? new Response(body, { status })
        : new Response(null, { status: 200 });
    }));

    await expect(stt.healthCheck()).resolves.toMatchObject({ ok: true });
    await expect(stt.healthCheck()).resolves.toMatchObject({ ok: true });
    refusePrimary = true;
    await expect(stt.healthCheck()).resolves.toMatchObject({ ok: false });
    await expect(stt.healthCheck()).resolves.toMatchObject({ ok: true });

    expect(keys).toEqual(['xi-test-1', 'xi-test-1', 'xi-test-1', 'xi-test-2']);
  });

  it('keeps the ordered primary after a health probe returns a service error', async () => {
    const healthProbe = vi.fn(async () => ({ ok: false, status: 503, latencyMs: 1 }));
    const stt = new ElevenLabsStreamingSTT({
      apiKey: 'xi-test-1,xi-test-2',
      keyPool: { strategy: 'ordered' },
      healthProbe,
    });

    await expect(stt.healthCheck()).resolves.toMatchObject({ ok: false });
    await expect(stt.healthCheck()).resolves.toMatchObject({ ok: false });

    expect(healthProbe.mock.calls).toEqual([['xi-test-1'], ['xi-test-1']]);
  });

  it('uses the next ordered key in later sessions after a transcription returns 401', async () => {
    const stt = new ElevenLabsStreamingSTT({
      apiKey: 'xi-test-1,xi-test-2',
      keyPool: { strategy: 'ordered' },
    });
    const keys: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const key = new Headers(init?.headers).get('xi-api-key');
      keys.push(key);
      return key === 'xi-test-1'
        ? new Response('unauthorized', { status: 401 })
        : Response.json({ text: 'hello', words: [] });
    }));
    const errors = vi.fn();
    const transcripts = vi.fn();
    for (let i = 0; i < 3; i++) {
      const session = await stt.startSession();
      session.on('error', errors);
      session.on('transcript', transcripts);
      try {
        session.pushAudio({ samples: new Float32Array(1600), sampleRate: 16000, timestamp: 0 });
        await session.flush();
      } finally {
        session.close();
      }
    }

    expect(keys).toEqual(['xi-test-1', 'xi-test-2', 'xi-test-2']);
    expect(errors).toHaveBeenCalledOnce();
    expect(transcripts).toHaveBeenCalledTimes(2);
  });

  it('sends model_id scribe_v2 when no model is configured', async () => {
    // ElevenLabs requires model_id and lists scribe_v1 as deprecated in favour of scribe_v2.
    expect(formField(await transcribeOnce(), 'model_id')).toBe('scribe_v2');
  });

  it('sends a configured model as model_id', async () => {
    expect(formField(await transcribeOnce('scribe_v2_medical'), 'model_id')).toBe(
      'scribe_v2_medical'
    );
  });
});
