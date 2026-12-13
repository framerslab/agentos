/**
 * @module media/video/__tests__/ReplicateVideoProvider.test
 *
 * Unit tests for {@link ReplicateVideoProvider} (Replicate predictions API).
 *
 * Uses mocked `fetch` to simulate the Replicate create-prediction → poll flow.
 *
 * ## What is tested
 *
 * - Initialization with valid/invalid API keys and custom config
 * - Prediction creation sends correct URL, headers, and body
 * - Synchronous completion (prediction finishes within Prefer wait)
 * - Asynchronous polling when prediction is still processing
 * - Timeout during polling throws descriptive error
 * - Failed prediction throws descriptive error
 * - Canceled prediction throws descriptive error
 * - Image-to-video passes image as base64 data URL
 * - Output extraction handles string, array, and object formats
 * - Uninitialized provider rejects calls
 * - supports() returns correct capabilities
 * - shutdown resets initialization state
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ReplicateVideoProvider } from '../providers/ReplicateVideoProvider.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type FetchSpy = ReturnType<typeof vi.fn>;

/**
 * Create a mock Response-like object for fetch.
 * @param body - JSON-serialisable response body.
 * @param ok - Whether the response has a 2xx status.
 * @param status - HTTP status code.
 */
function mockResponse(body: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: vi.fn(async () => body),
    text: vi.fn(async () => JSON.stringify(body)),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ReplicateVideoProvider', () => {
  let provider: ReplicateVideoProvider;
  let fetchSpy: FetchSpy;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    provider = new ReplicateVideoProvider();
    fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // -------------------------------------------------------------------------
  // Initialization
  // -------------------------------------------------------------------------

  it('should initialize with a valid API key', async () => {
    await provider.initialize({ apiKey: 'r8_test_key' });
    expect(provider.isInitialized).toBe(true);
    expect(provider.providerId).toBe('replicate');
    expect(provider.defaultModelId).toBe('kwaivgi/kling-v2.5-turbo-pro');
  });

  it('should throw on initialize without API key', async () => {
    await expect(provider.initialize({})).rejects.toThrow(/requires apiKey/);
  });

  it('should throw on initialize with empty API key', async () => {
    await expect(provider.initialize({ apiKey: '' })).rejects.toThrow(/requires apiKey/);
  });

  it('should use custom defaultModelId when provided', async () => {
    await provider.initialize({ apiKey: 'key', defaultModelId: 'tencent/hunyuan-video' });
    expect(provider.defaultModelId).toBe('tencent/hunyuan-video');
  });

  // -------------------------------------------------------------------------
  // Synchronous completion (Prefer: wait)
  // -------------------------------------------------------------------------

  it('should return immediately when prediction completes synchronously', async () => {
    await provider.initialize({ apiKey: 'r8_key_123', pollIntervalMs: 1 });

    // Single call — prediction succeeds within the wait window
    fetchSpy.mockResolvedValueOnce(mockResponse({
      id: 'pred-sync',
      status: 'succeeded',
      output: 'https://replicate.delivery/video.mp4',
    }));

    const result = await provider.generateVideo({
      modelId: 'klingai/kling-v1',
      prompt: 'A sunset over the ocean',
    });

    expect(result.videos).toHaveLength(1);
    expect(result.videos[0].url).toBe('https://replicate.delivery/video.mp4');
    expect(result.providerId).toBe('replicate');
    expect(result.modelId).toBe('klingai/kling-v1');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // Submission with correct headers
  // -------------------------------------------------------------------------

  it('should submit with correct URL, headers, and body', async () => {
    await provider.initialize({ apiKey: 'r8_key_xyz', pollIntervalMs: 1 });

    fetchSpy.mockResolvedValueOnce(mockResponse({
      id: 'pred-1',
      status: 'succeeded',
      output: 'https://replicate.delivery/video.mp4',
    }));

    await provider.generateVideo({
      modelId: 'klingai/kling-v1',
      prompt: 'test prompt',
      durationSec: 5,
      aspectRatio: '16:9',
      seed: 42,
    });

    const [submitUrl, submitOpts] = fetchSpy.mock.calls[0];
    expect(submitUrl).toBe('https://api.replicate.com/v1/predictions');
    expect(submitOpts.headers.Authorization).toBe('Token r8_key_xyz');
    expect(submitOpts.headers['Content-Type']).toBe('application/json');
    expect(submitOpts.headers.Prefer).toBe('wait=60');

    const body = JSON.parse(submitOpts.body);
    // predictions.create names the model in `version`; it has no `model` field.
    expect(body.version).toBe('klingai/kling-v1');
    expect(body).not.toHaveProperty('model');
    expect(body.input.prompt).toBe('test prompt');
    expect(body.input.duration).toBe(5);
    expect(body.input.aspect_ratio).toBe('16:9');
    expect(body.input.seed).toBe(42);
  });

  // -------------------------------------------------------------------------
  // Asynchronous polling
  // -------------------------------------------------------------------------

  it('should poll when prediction is still processing', async () => {
    await provider.initialize({ apiKey: 'key', pollIntervalMs: 1 });

    // Call 1: Create prediction (still processing)
    fetchSpy.mockResolvedValueOnce(mockResponse({
      id: 'pred-async',
      status: 'processing',
      urls: { get: 'https://api.replicate.com/v1/predictions/pred-async' },
    }));
    // Call 2: Poll (still processing)
    fetchSpy.mockResolvedValueOnce(mockResponse({
      id: 'pred-async',
      status: 'processing',
      urls: { get: 'https://api.replicate.com/v1/predictions/pred-async' },
    }));
    // Call 3: Poll (succeeded)
    fetchSpy.mockResolvedValueOnce(mockResponse({
      id: 'pred-async',
      status: 'succeeded',
      output: 'https://replicate.delivery/video.mp4',
    }));

    const result = await provider.generateVideo({
      modelId: 'klingai/kling-v1',
      prompt: 'async test',
    });

    expect(result.videos[0].url).toBe('https://replicate.delivery/video.mp4');
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    // Verify polling uses the correct URL and auth
    const [pollUrl, pollOpts] = fetchSpy.mock.calls[1];
    expect(pollUrl).toBe('https://api.replicate.com/v1/predictions/pred-async');
    expect(pollOpts.headers.Authorization).toBe('Token key');
  });

  // -------------------------------------------------------------------------
  // Image-to-video
  // -------------------------------------------------------------------------

  it('should pass image as base64 data URL for image-to-video', async () => {
    await provider.initialize({ apiKey: 'key', pollIntervalMs: 1 });

    fetchSpy.mockResolvedValueOnce(mockResponse({
      id: 'pred-i2v',
      status: 'succeeded',
      output: 'https://replicate.delivery/i2v.mp4',
    }));

    const imageBuffer = Buffer.from('fake-image-bytes');

    const result = await provider.imageToVideo({
      modelId: 'klingai/kling-v1',
      prompt: 'animate this photo',
      image: imageBuffer,
      durationSec: 5,
    });

    expect(result.videos[0].url).toBe('https://replicate.delivery/i2v.mp4');

    const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(body.input.image).toContain('data:image/png;base64,');
    expect(body.input.prompt).toBe('animate this photo');
    expect(body.input.duration).toBe(5);
  });

  it('should throw when imageToVideo called while not initialized', async () => {
    const imageBuffer = Buffer.from('fake-image-bytes');
    await expect(
      provider.imageToVideo({
        modelId: 'klingai/kling-v1',
        prompt: 'test',
        image: imageBuffer,
      }),
    ).rejects.toThrow(/not initialized/);
  });

  // -------------------------------------------------------------------------
  // Output extraction
  // -------------------------------------------------------------------------

  it('should extract video URL from array output', async () => {
    await provider.initialize({ apiKey: 'key', pollIntervalMs: 1 });

    fetchSpy.mockResolvedValueOnce(mockResponse({
      id: 'pred-arr',
      status: 'succeeded',
      output: ['https://replicate.delivery/video.mp4'],
    }));

    const result = await provider.generateVideo({
      modelId: 'klingai/kling-v1',
      prompt: 'array output',
    });

    expect(result.videos[0].url).toBe('https://replicate.delivery/video.mp4');
  });

  it('should extract video URL from object output with url property', async () => {
    await provider.initialize({ apiKey: 'key', pollIntervalMs: 1 });

    fetchSpy.mockResolvedValueOnce(mockResponse({
      id: 'pred-obj',
      status: 'succeeded',
      output: { url: 'https://replicate.delivery/video.mp4' },
    }));

    const result = await provider.generateVideo({
      modelId: 'klingai/kling-v1',
      prompt: 'object output',
    });

    expect(result.videos[0].url).toBe('https://replicate.delivery/video.mp4');
  });

  // -------------------------------------------------------------------------
  // Error handling
  // -------------------------------------------------------------------------

  it('should throw on failed prediction', async () => {
    await provider.initialize({ apiKey: 'key', pollIntervalMs: 1 });

    fetchSpy.mockResolvedValueOnce(mockResponse({
      id: 'pred-fail',
      status: 'failed',
      error: 'Model execution failed: out of memory',
    }));

    await expect(
      provider.generateVideo({ modelId: 'klingai/kling-v1', prompt: 'fail' }),
    ).rejects.toThrow(/Replicate video generation failed.*out of memory/);
  });

  it('should throw on canceled prediction', async () => {
    await provider.initialize({ apiKey: 'key', pollIntervalMs: 1 });

    fetchSpy.mockResolvedValueOnce(mockResponse({
      id: 'pred-cancel',
      status: 'canceled',
    }));

    await expect(
      provider.generateVideo({ modelId: 'klingai/kling-v1', prompt: 'cancel' }),
    ).rejects.toThrow(/canceled/);
  });

  it('should throw on submission HTTP error', async () => {
    await provider.initialize({ apiKey: 'key' });

    fetchSpy.mockResolvedValueOnce(mockResponse({ detail: 'unauthorized' }, false, 401));

    await expect(
      provider.generateVideo({ modelId: 'klingai/kling-v1', prompt: 'fail' }),
    ).rejects.toThrow(/submission failed \(401\)/);
  });

  it('should throw when not initialized', async () => {
    await expect(
      provider.generateVideo({ modelId: 'klingai/kling-v1', prompt: 'fail' }),
    ).rejects.toThrow(/not initialized/);
  });

  it('should throw on timeout', async () => {
    await provider.initialize({ apiKey: 'key', pollIntervalMs: 1, timeoutMs: 10 });

    fetchSpy
      .mockResolvedValueOnce(mockResponse({
        id: 'pred-slow',
        status: 'processing',
        urls: { get: 'https://api.replicate.com/v1/predictions/pred-slow' },
      }))
      .mockResolvedValue(mockResponse({
        id: 'pred-slow',
        status: 'processing',
        urls: { get: 'https://api.replicate.com/v1/predictions/pred-slow' },
      }));

    await expect(
      provider.generateVideo({ modelId: 'klingai/kling-v1', prompt: 'slow' }),
    ).rejects.toThrow(/timed out/);
  });

  it('should throw when prediction succeeds but has no output', async () => {
    await provider.initialize({ apiKey: 'key', pollIntervalMs: 1 });

    fetchSpy.mockResolvedValueOnce(mockResponse({
      id: 'pred-empty',
      status: 'succeeded',
      output: null,
    }));

    await expect(
      provider.generateVideo({ modelId: 'klingai/kling-v1', prompt: 'empty' }),
    ).rejects.toThrow(/no video output/);
  });

  it('should throw on polling HTTP error', async () => {
    await provider.initialize({ apiKey: 'key', pollIntervalMs: 1 });

    fetchSpy
      .mockResolvedValueOnce(mockResponse({
        id: 'pred-poll-err',
        status: 'processing',
        urls: { get: 'https://api.replicate.com/v1/predictions/pred-poll-err' },
      }))
      .mockResolvedValueOnce(mockResponse({ detail: 'server error' }, false, 500));

    await expect(
      provider.generateVideo({ modelId: 'klingai/kling-v1', prompt: 'poll error' }),
    ).rejects.toThrow(/polling failed \(500\)/);
  });

  // -------------------------------------------------------------------------
  // supports()
  // -------------------------------------------------------------------------

  it('should report support for text-to-video', () => {
    expect(provider.supports('text-to-video')).toBe(true);
  });

  it('should report support for image-to-video', () => {
    expect(provider.supports('image-to-video')).toBe(true);
  });

  // -------------------------------------------------------------------------
  // shutdown
  // -------------------------------------------------------------------------

  it('should reset initialization state on shutdown', async () => {
    await provider.initialize({ apiKey: 'key' });
    expect(provider.isInitialized).toBe(true);

    await provider.shutdown();
    expect(provider.isInitialized).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Model inputs (captured request bodies)
// ---------------------------------------------------------------------------

/** The first eight bytes of a PNG file. */
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);

describe('ReplicateVideoProvider model inputs', () => {
  let provider: ReplicateVideoProvider;
  let fetchSpy: FetchSpy;
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    provider = new ReplicateVideoProvider();
    fetchSpy = vi.fn().mockResolvedValue(mockResponse({
      id: 'pred-1',
      status: 'succeeded',
      output: 'https://replicate.delivery/out.mp4',
    }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    await provider.initialize({ apiKey: 'r8_key', pollIntervalMs: 1 });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  /** The JSON body of the create-prediction request. */
  function submitBody(): Record<string, any> {
    return JSON.parse(fetchSpy.mock.calls[0][1].body);
  }

  it('sends an image URL, resolution, reference images and provider options as model inputs', async () => {
    await provider.imageToVideo({
      modelId: 'google/veo-3.1',
      prompt: 'a lighthouse at dusk',
      image: 'https://cdn.example.com/start.png',
      resolution: '1080p',
      negativePrompt: 'blur',
      referenceImages: ['https://cdn.example.com/ref.png', PNG_BYTES],
      providerOptions: {
        last_frame: 'https://cdn.example.com/end.png',
        generate_audio: false,
        prompt: 'a provider option never replaces the prompt',
      },
    } as any);

    expect(fetchSpy.mock.calls[0][0]).toBe('https://api.replicate.com/v1/predictions');
    expect(submitBody()).toEqual({
      version: 'google/veo-3.1',
      input: {
        prompt: 'a lighthouse at dusk',
        image: 'https://cdn.example.com/start.png',
        resolution: '1080p',
        negative_prompt: 'blur',
        reference_images: [
          'https://cdn.example.com/ref.png',
          `data:image/png;base64,${PNG_BYTES.toString('base64')}`,
        ],
        last_frame: 'https://cdn.example.com/end.png',
        generate_audio: false,
      },
    });
  });

  it('sends the source image under the input name each model family takes', async () => {
    const cases: Array<[string, string]> = [
      ['kwaivgi/kling-v2.1', 'start_image'],
      ['luma/ray-2-720p', 'start_image'],
      ['minimax/hailuo-02', 'first_frame_image'],
      ['wan-video/wan-2.2-i2v-fast', 'image'],
    ];
    for (const [modelId, field] of cases) {
      fetchSpy.mockClear();
      await provider.imageToVideo({ modelId, prompt: 'p', image: 'https://cdn.example.com/s.png' } as any);
      const input = submitBody().input;
      expect(input[field]).toBe('https://cdn.example.com/s.png');
      for (const other of ['image', 'start_image', 'first_frame_image'].filter((name) => name !== field)) {
        expect(input).not.toHaveProperty(other);
      }
    }
  });

  it('sends the source image under the input name the provider options give, for a bare version id', async () => {
    // A bare version id names no model family, so the caller names the field.
    const version = '5c2c8f1d0e7a4b3c9a8f6e5d4c3b2a190817263544536271809f8e7d6c5b4a39';
    await provider.imageToVideo({
      modelId: version,
      prompt: 'p',
      image: 'https://cdn.example.com/s.png',
      providerOptions: { replicate: { imageInputName: 'start_image', cfg_scale: 0.5 } },
    } as any);

    expect(submitBody()).toEqual({
      version,
      input: { prompt: 'p', start_image: 'https://cdn.example.com/s.png', cfg_scale: 0.5 },
    });
  });

  it('sends resolution and reference images for text-to-video', async () => {
    await provider.generateVideo({
      modelId: 'google/veo-3.1',
      prompt: 'the same cat in three rooms',
      resolution: '720p',
      referenceImages: ['https://cdn.example.com/cat.png'],
    } as any);

    expect(submitBody().input).toEqual({
      prompt: 'the same cat in three rooms',
      resolution: '720p',
      reference_images: ['https://cdn.example.com/cat.png'],
    });
  });

  it('takes only its own entry from a provider-keyed options bag', async () => {
    await provider.imageToVideo({
      modelId: 'minimax/video-01',
      prompt: 'p',
      image: 'https://cdn.example.com/s.png',
      providerOptions: {
        replicate: { subject_reference: 'https://cdn.example.com/face.png' },
        fal: { end_image_url: 'https://cdn.example.com/end.png' },
      },
    } as any);

    expect(submitBody().input).toEqual({
      prompt: 'p',
      first_frame_image: 'https://cdn.example.com/s.png',
      subject_reference: 'https://cdn.example.com/face.png',
    });
  });

  it('runs kwaivgi/kling-v2.5-turbo-pro by default', async () => {
    const fresh = new ReplicateVideoProvider();
    await fresh.initialize({ apiKey: 'r8_key', pollIntervalMs: 1 });

    const result = await fresh.imageToVideo({ prompt: 'p', image: 'https://cdn.example.com/s.png' } as any);

    expect(submitBody()).toEqual({
      version: 'kwaivgi/kling-v2.5-turbo-pro',
      input: { prompt: 'p', start_image: 'https://cdn.example.com/s.png' },
    });
    expect(result.modelId).toBe('kwaivgi/kling-v2.5-turbo-pro');
  });

  it('maps endImage to the closing-frame field each model family expects', async () => {
    const cases: Array<[string, string, string]> = [
      ['minimax/hailuo-02', 'first_frame_image', 'last_frame_image'],
      ['google/veo-3.1', 'image', 'last_frame'],
      ['wan-video/wan-2.2-i2v-fast', 'image', 'last_image'],
      ['wavespeedai/wan-2.1-i2v-480p', 'image', 'last_image'],
      ['kwaivgi/kling-v2.5-turbo-pro', 'start_image', 'end_image'],
      ['luma/ray-2-720p', 'start_image', 'end_image'],
      ['kwang/video-v1', 'image', 'end_image'],
      ['swan/i2v', 'image', 'end_image'],
      ['acme/custom-video', 'image', 'end_image'],
    ];
    const allEndFields = ['end_image', 'last_frame_image', 'last_frame', 'last_image'];

    for (const [modelId, startField, endField] of cases) {
      fetchSpy.mockClear();
      await provider.imageToVideo({
        modelId,
        prompt: 'p',
        image: 'https://cdn.example.com/start.png',
        endImage: 'https://cdn.example.com/end.png',
      });
      const input = submitBody().input;
      expect(input[startField]).toBe('https://cdn.example.com/start.png');
      expect(input[endField]).toBe('https://cdn.example.com/end.png');
      expect(input).not.toHaveProperty('loop');
      for (const other of allEndFields.filter((name) => name !== endField)) {
        expect(input).not.toHaveProperty(other);
      }
    }
  });

  it('locks the closing frame to image when loop: true and endImage is omitted', async () => {
    await provider.imageToVideo({
      modelId: 'kwaivgi/kling-v2.5-turbo-pro',
      prompt: 'candle flickers',
      image: PNG_BYTES,
      loop: true,
    });
    const pngDataUrl = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
    expect(submitBody().input).toEqual({
      prompt: 'candle flickers',
      start_image: pngDataUrl,
      end_image: pngDataUrl,
    });

    fetchSpy.mockClear();
    await provider.imageToVideo({
      modelId: 'google/veo-3.1',
      prompt: 'lighthouse beam',
      image: 'https://cdn.example.com/start.png',
      loop: true,
    });
    expect(submitBody().input).toEqual({
      prompt: 'lighthouse beam',
      image: 'https://cdn.example.com/start.png',
      last_frame: 'https://cdn.example.com/start.png',
    });

    fetchSpy.mockClear();
    await provider.imageToVideo({
      modelId: 'minimax/hailuo-02',
      prompt: 'waves lap',
      image: 'https://cdn.example.com/start.png',
      loop: true,
    });
    expect(submitBody().input).toEqual({
      prompt: 'waves lap',
      first_frame_image: 'https://cdn.example.com/start.png',
      last_frame_image: 'https://cdn.example.com/start.png',
    });
  });

  it('encodes a Buffer endImage and lets typed endImage take precedence over loop and providerOptions', async () => {
    await provider.imageToVideo({
      modelId: 'google/veo-3.1',
      prompt: 'day into night',
      image: 'https://cdn.example.com/day.png',
      endImage: PNG_BYTES,
      loop: true,
      providerOptions: {
        replicate: {
          last_frame: 'https://cdn.example.com/ignored.png',
          generate_audio: false,
        },
      },
    });

    expect(submitBody().input).toEqual({
      prompt: 'day into night',
      image: 'https://cdn.example.com/day.png',
      last_frame: `data:image/png;base64,${PNG_BYTES.toString('base64')}`,
      generate_audio: false,
    });
  });

  it('routes closing frames via endImageInputName alongside imageInputName and strips both meta-keys', async () => {
    const version = '5c2c8f1d0e7a4b3c9a8f6e5d4c3b2a190817263544536271809f8e7d6c5b4a39';
    await provider.imageToVideo({
      modelId: version,
      prompt: 'p',
      image: 'https://cdn.example.com/s.png',
      loop: true,
      providerOptions: {
        replicate: {
          imageInputName: 'start_image',
          endImageInputName: 'tail_frame',
          cfg_scale: 0.5,
        },
      },
    });
    expect(submitBody()).toEqual({
      version,
      input: {
        prompt: 'p',
        start_image: 'https://cdn.example.com/s.png',
        tail_frame: 'https://cdn.example.com/s.png',
        cfg_scale: 0.5,
      },
    });

    fetchSpy.mockClear();
    await provider.imageToVideo({
      modelId: version,
      prompt: 'p',
      image: 'https://cdn.example.com/s.png',
      providerOptions: {
        replicate: {
          imageInputName: 'start_image',
          endImageInputName: 'tail_frame',
          cfg_scale: 0.5,
        },
      },
    });
    expect(submitBody()).toEqual({
      version,
      input: {
        prompt: 'p',
        start_image: 'https://cdn.example.com/s.png',
        cfg_scale: 0.5,
      },
    });
  });

  it('sends native loop: true only on luma/* models without duplicating start_image, and omits loop when endImage is set', async () => {
    await provider.generateVideo({
      modelId: 'luma/ray-2-720p',
      prompt: 'aurora shimmers',
      loop: true,
    });
    expect(submitBody().input).toEqual({
      prompt: 'aurora shimmers',
      loop: true,
    });

    fetchSpy.mockClear();
    await provider.imageToVideo({
      modelId: 'luma/ray-2-720p',
      prompt: 'aurora shimmers',
      image: 'https://cdn.example.com/sky.png',
      loop: true,
    });
    expect(submitBody().input).toEqual({
      prompt: 'aurora shimmers',
      start_image: 'https://cdn.example.com/sky.png',
      loop: true,
    });

    fetchSpy.mockClear();
    await provider.imageToVideo({
      modelId: 'luma/ray-2-720p',
      prompt: 'aurora dawn to dusk',
      image: 'https://cdn.example.com/dawn.png',
      endImage: 'https://cdn.example.com/dusk.png',
      loop: true,
    });
    expect(submitBody().input).toEqual({
      prompt: 'aurora dawn to dusk',
      start_image: 'https://cdn.example.com/dawn.png',
      end_image: 'https://cdn.example.com/dusk.png',
    });

    fetchSpy.mockClear();
    await provider.generateVideo({
      modelId: 'google/veo-3.1',
      prompt: 'aurora shimmers',
      loop: true,
    });
    expect(submitBody().input).toEqual({
      prompt: 'aurora shimmers',
    });

    fetchSpy.mockClear();
    await provider.imageToVideo({
      modelId: 'luma/ray-2-720p',
      prompt: 'aurora shimmers',
      image: 'https://cdn.example.com/sky.png',
      loop: false,
    });
    expect(submitBody().input).toEqual({
      prompt: 'aurora shimmers',
      start_image: 'https://cdn.example.com/sky.png',
    });

    fetchSpy.mockClear();
    await provider.generateVideo({
      modelId: 'google/veo-3.1',
      prompt: 'stray endImage on t2v',
      endImage: 'https://cdn.example.com/ignored.png',
    } as any);
    expect(submitBody().input).toEqual({
      prompt: 'stray endImage on t2v',
    });
  });

  it('enforces Luma mutual exclusivity against conflicting providerOptions while preserving provider-option-only requests', async () => {
    const endImageOptions = { replicate: { loop: true, concepts: ['zoom_in'] } };
    await provider.imageToVideo({
      modelId: 'luma/ray-2-720p',
      prompt: 'dawn to dusk',
      image: 'https://cdn.example.com/dawn.png',
      endImage: 'https://cdn.example.com/dusk.png',
      providerOptions: endImageOptions,
    });
    expect(submitBody().input).toEqual({
      prompt: 'dawn to dusk',
      start_image: 'https://cdn.example.com/dawn.png',
      end_image: 'https://cdn.example.com/dusk.png',
      concepts: ['zoom_in'],
    });
    expect(endImageOptions).toEqual({ replicate: { loop: true, concepts: ['zoom_in'] } });

    fetchSpy.mockClear();
    await provider.imageToVideo({
      modelId: 'luma/ray-2-720p',
      prompt: 'aurora loop',
      image: 'https://cdn.example.com/sky.png',
      loop: true,
      providerOptions: {
        replicate: {
          end_image: 'https://cdn.example.com/conflicting-end.png',
          endImageInputName: 'custom_end_image',
          custom_end_image: 'https://cdn.example.com/conflicting-custom.png',
          concepts: ['zoom_in'],
        },
      },
    });
    expect(submitBody().input).toEqual({
      prompt: 'aurora loop',
      start_image: 'https://cdn.example.com/sky.png',
      loop: true,
      concepts: ['zoom_in'],
    });

    fetchSpy.mockClear();
    await provider.imageToVideo({
      modelId: 'luma/ray-2-720p',
      prompt: 'opt-only loop',
      image: 'https://cdn.example.com/sky.png',
      providerOptions: {
        replicate: { loop: true },
      },
    });
    expect(submitBody().input).toEqual({
      prompt: 'opt-only loop',
      start_image: 'https://cdn.example.com/sky.png',
      loop: true,
    });

    fetchSpy.mockClear();
    await provider.imageToVideo({
      modelId: 'luma/ray-2-720p',
      prompt: 'opt-only end',
      image: 'https://cdn.example.com/sky.png',
      providerOptions: {
        replicate: { end_image: 'https://cdn.example.com/sky-end.png' },
      },
    });
    expect(submitBody().input).toEqual({
      prompt: 'opt-only end',
      start_image: 'https://cdn.example.com/sky.png',
      end_image: 'https://cdn.example.com/sky-end.png',
    });
  });
});
