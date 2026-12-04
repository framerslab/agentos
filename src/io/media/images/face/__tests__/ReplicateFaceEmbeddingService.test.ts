import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReplicateFaceEmbeddingService } from '../ReplicateFaceEmbeddingService.js';

const MODEL_VERSION = 'configured-version';

describe('ReplicateFaceEmbeddingService prediction contract', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([undefined, '', '   '])('requires a configured modelId (%j) before fetching', async (modelId) => {
    const fetchPrediction = vi.fn();
    vi.stubGlobal('fetch', fetchPrediction);
    const service = new ReplicateFaceEmbeddingService({ apiKey: 'test-token', modelId });

    await expect(service.extractEmbedding('https://example.test/portrait.jpg')).rejects.toThrow('modelId');
    expect(fetchPrediction).not.toHaveBeenCalled();
  });

  it('calls the configured image-only model and decodes its JSON output', async () => {
    const image = 'https://example.test/portrait.jpg';
    const vector = Array.from({ length: 512 }, (_, index) => (index - 256) / 512);
    const fetchPrediction = vi.fn().mockResolvedValue(Response.json({
      status: 'succeeded',
      output: JSON.stringify({
        count: 1,
        faces: [{ embedding: vector, bbox: [10, 20, 70, 100], det_score: 0.9 }],
      }),
    }));
    vi.stubGlobal('fetch', fetchPrediction);

    const service = new ReplicateFaceEmbeddingService({
      apiKey: 'test-token', modelId: MODEL_VERSION, sendReturnEmbedding: false,
    });
    const result = await service.extractEmbedding(image);

    expect(fetchPrediction).toHaveBeenCalledTimes(1);
    const [url, request] = fetchPrediction.mock.calls[0];
    expect(url).toBe('https://api.replicate.com/v1/predictions');
    expect(request.method).toBe('POST');
    expect(JSON.parse(request.body)).toEqual({
      version: MODEL_VERSION,
      input: { image },
    });
    expect(result).toEqual({
      vector,
      boundingBox: { x: 10, y: 20, width: 60, height: 80 },
      confidence: 0.9,
    });
  });

  it.each(['object', 'array'])('keeps the custom-version request and face %s response', async (shape) => {
    const image = 'https://example.test/portrait.jpg';
    const modelId = 'custom-version';
    const vector = Array.from({ length: 512 }, (_, index) => (index - 256) / 512);
    const face = { embedding: vector };
    const fetchPrediction = vi.fn().mockResolvedValue(Response.json({
      status: 'succeeded',
      output: shape === 'object' ? face : [face],
    }));
    vi.stubGlobal('fetch', fetchPrediction);

    const service = new ReplicateFaceEmbeddingService({ apiKey: 'test-token', modelId });
    const result = await service.extractEmbedding(image);

    expect(fetchPrediction).toHaveBeenCalledTimes(1);
    const [, request] = fetchPrediction.mock.calls[0];
    expect(JSON.parse(request.body)).toEqual({
      version: modelId,
      input: { image, return_embedding: true },
    });
    expect(result.vector).toEqual(vector);
  });

  it('returns the unavailable marker when prediction creation fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 503 })));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const service = new ReplicateFaceEmbeddingService({ apiKey: 'test-token', modelId: MODEL_VERSION });
    const result = await service.extractEmbedding('https://example.test/portrait.jpg');

    expect(result.confidence).toBe(0);
    expect(result.vector).toEqual([1, ...Array<number>(511).fill(0)]);
  });
});
