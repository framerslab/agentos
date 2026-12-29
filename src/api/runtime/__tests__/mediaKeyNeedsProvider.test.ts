/**
 * A key given to a video, music or sound-effect call goes to the vendor the call names. With none named the call is
 * refused before any request, whatever vendors the environment holds keys of, and what an image call settles for
 * itself is not left on the caller's options.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateImage } from '../../generateImage.js';
import { generateMusic } from '../../generateMusic.js';
import { generateSFX } from '../../generateSFX.js';
import { generateVideo } from '../../generateVideo.js';

const VENDORS = ['RUNWAY_API_KEY', 'REPLICATE_API_TOKEN', 'FAL_API_KEY', 'GEMINI_API_KEY', 'SUNO_API_KEY', 'STABILITY_API_KEY', 'ELEVENLABS_API_KEY'];

describe('a media key and the vendor it goes to', () => {
  let request: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    request = vi.fn(async () => { throw new Error('no request belongs here'); });
    vi.stubGlobal('fetch', request);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it.each([
    ['generateVideo', (apiKey: string) => generateVideo({ prompt: 'p', apiKey })],
    ['generateMusic', (apiKey: string) => generateMusic({ prompt: 'p', apiKey })],
    ['generateSFX', (apiKey: string) => generateSFX({ prompt: 'p', apiKey })],
  ])('%s refuses a key with no provider, with vendor keys in the environment and without', async (name, call) => {
    for (const value of ['host-key', '']) {
      for (const vendor of VENDORS) vi.stubEnv(vendor, value);
      const refused = await call('customer-key').then(() => undefined, (error: Error) => error);
      expect(refused?.message).toMatch(new RegExp(`^${name}: an apiKey`));
      expect(refused?.message).not.toContain('customer-key');
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('generateVideo refuses a base URL with no provider as well', async () => {
    vi.stubEnv('RUNWAY_API_KEY', 'host-key');
    await expect(generateVideo({ prompt: 'p', baseUrl: 'https://video.example' })).rejects.toThrow(/^generateVideo: an apiKey or baseUrl needs provider/);
    expect(request).not.toHaveBeenCalled();
  });

  it("generateImage leaves the caller's options as they were", async () => {
    vi.stubEnv('REPLICATE_API_TOKEN', 'host-key');
    const options = { prompt: 'p', provider: 'replicate', policyTier: 'mature' as const };
    await generateImage(options).catch(() => undefined);
    expect(options).toEqual({ prompt: 'p', provider: 'replicate', policyTier: 'mature' });
  });
});
