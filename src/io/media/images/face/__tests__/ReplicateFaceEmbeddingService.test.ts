import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReplicateFaceEmbeddingService } from '../ReplicateFaceEmbeddingService.js';

const PINNED_VERSION = '8ad7f30d9d568d40ba58be9970a9f453d05fd68d7d8e003d74bf11ebe6eee73f';

describe('ReplicateFaceEmbeddingService prediction contract', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    { name: 'default', config: {} },
    { name: 'explicit version', config: { modelId: PINNED_VERSION } },
  ])('calls the pinned model and decodes its output ($name)', async ({ config }) => {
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

    const service = new ReplicateFaceEmbeddingService({ apiKey: 'test-token', ...config });
    const result = await service.extractEmbedding(image);

    expect(fetchPrediction).toHaveBeenCalledTimes(1);
    const [url, request] = fetchPrediction.mock.calls[0];
    expect(url).toBe('https://api.replicate.com/v1/predictions');
    expect(request.method).toBe('POST');
    expect(JSON.parse(request.body)).toEqual({
      version: PINNED_VERSION,
      input: { image },
    });
    expect(result).toEqual({
      vector,
      boundingBox: { x: 10, y: 20, width: 60, height: 80 },
      confidence: 0.9,
    });
  });
});
