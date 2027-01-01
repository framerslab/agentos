import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAudioGenerator } from '../../../io/media/audio/IAudioGenerator.js';
import { generateMusic } from '../../generateMusic.js';

const options = { prompt: 'a slow waltz', providerPreferences: { blocked: ['musicgen-local'] } };
const requests: Array<{ url: string; body: Record<string, unknown> }> = [];

beforeEach(() => {
  for (const name of ['SUNO_API_KEY', 'UDIO_API_KEY', 'STABILITY_API_KEY', 'REPLICATE_API_TOKEN', 'FAL_API_KEY']) {
    vi.stubEnv(name, '');
  }
  requests.length = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    requests.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return Response.json({ id: 'p1', status: 'succeeded', output: 'https://example.org/music.mp3' });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function expectMusicGen() {
  expect(requests).toHaveLength(1);
  expect(requests[0].url).toBe('https://api.replicate.com/v1/predictions');
  expect(requests[0].body.version).toMatch(/^meta\/musicgen:[0-9a-f]{64}$/);
}

describe('generateMusic provider selection', () => {
  it('runs as if an unnamed Suno or Udio key were not set', async () => {
    vi.stubEnv('SUNO_API_KEY', 'suno-key');
    vi.stubEnv('UDIO_API_KEY', 'udio-key');
    vi.stubEnv('REPLICATE_API_TOKEN', 'replicate-key');
    const result = await generateMusic(options);
    expectMusicGen();
    expect(result).toMatchObject({ provider: 'replicate-audio', model: 'meta/musicgen' });
  });

  it('gives the model, trimmed, to the first provider that may run', async () => {
    vi.stubEnv('SUNO_API_KEY', 'suno-key');
    vi.stubEnv('REPLICATE_API_TOKEN', 'replicate-key');
    const result = await generateMusic({ ...options, model: ' elevenlabs/music ' });
    expect(requests.map(({ url }) => url)).toEqual(['https://api.replicate.com/v1/models/elevenlabs/music/predictions']);
    expect(result.model).toBe('elevenlabs/music');
  });

  it('draws by weight among the providers that may run', async () => {
    vi.stubEnv('SUNO_API_KEY', 'suno-key');
    vi.stubEnv('STABILITY_API_KEY', 'stability-key');
    vi.stubEnv('REPLICATE_API_TOKEN', 'replicate-key');
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const result = await generateMusic({
      ...options, providerPreferences: { blocked: ['musicgen-local'], weights: { 'stable-audio': 0 } },
    });
    expectMusicGen();
    expect(result.provider).toBe('replicate-audio');
  });

  it('counts a blank key as no key', async () => {
    vi.stubEnv('STABILITY_API_KEY', '   ');
    vi.stubEnv('REPLICATE_API_TOKEN', 'replicate-key');
    await expect(generateMusic(options)).resolves.toMatchObject({ provider: 'replicate-audio' });
    vi.stubEnv('REPLICATE_API_TOKEN', '   ');
    await expect(generateMusic(options)).rejects.toThrow('No music provider configured');
    expect(requests).toHaveLength(1);
  });

  it('makes no request with only a built-in Suno key and local music blocked', async () => {
    vi.stubEnv('SUNO_API_KEY', 'suno-key');
    await expect(generateMusic(options)).rejects.toThrow('No music provider configured');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not treat a preference as an explicit provider', async () => {
    vi.stubEnv('SUNO_API_KEY', 'suno-key');
    vi.stubEnv('REPLICATE_API_TOKEN', 'replicate-key');
    await expect(generateMusic({
      ...options, providerPreferences: { preferred: ['suno'], blocked: ['musicgen-local'] },
    })).rejects.toThrow('No music provider configured');
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['suno', 'udio'])('still accepts an explicit %s provider', async (provider) => {
    const result = await generateMusic({ ...options, provider, apiKey: 'explicit-key' });
    expect(result.provider).toBe(provider);
    expect(requests).toHaveLength(1);
    expect(requests[0].body.model).toBe(provider === 'suno' ? 'suno-ai/suno' : 'udio/udio');
  });

  it('leaves the built-ins out of the fallbacks of a named provider', async () => {
    vi.stubEnv('SUNO_API_KEY', 'suno-key');
    vi.stubEnv('UDIO_API_KEY', 'udio-key');
    vi.mocked(fetch).mockResolvedValueOnce(new Response('no', { status: 422 }));
    await expect(generateMusic({ ...options, provider: 'replicate-audio', apiKey: 'key' }))
      .rejects.toThrow('submission failed (422)');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('auto-detects a host factory registered under suno', async () => {
    vi.resetModules();
    const { registerAudioProviderFactory } = await import('../../../io/media/audio/index.js');
    const { generateMusic: run } = await import('../../generateMusic.js');
    const fake: IAudioGenerator = {
      providerId: 'suno',
      isInitialized: true,
      initialize: async () => {},
      supports: () => true,
      generateMusic: async () => ({
        created: 1, modelId: 'custom', providerId: 'suno', audio: [{ url: 'https://example.org/custom.mp3' }],
      }),
    };
    registerAudioProviderFactory('suno', () => fake);
    vi.stubEnv('SUNO_API_KEY', 'custom-key');
    await expect(run(options)).resolves.toMatchObject({ provider: 'suno', model: 'custom' });
    expect(fetch).not.toHaveBeenCalled();
  });
});
