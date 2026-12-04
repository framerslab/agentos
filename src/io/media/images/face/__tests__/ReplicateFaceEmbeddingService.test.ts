import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReplicateFaceEmbeddingService } from '../ReplicateFaceEmbeddingService.js';

describe('ReplicateFaceEmbeddingService prediction contract', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('requests the pinned model with an image URL and decodes its JSON output', async () => {
    const image = 'https://example.test/portrait.jpg';
    const vector = Array.from({ length: 512 }, (_, index) => (index - 256) / 512);
    const fetchPrediction = vi.fn().mockResolvedValue(Response.json({
      status: 'succeeded',
      output: JSON.stringify({ faces: [{ embedding: vector }] }),
    }));
    vi.stubGlobal('fetch', fetchPrediction);

    const service = new ReplicateFaceEmbeddingService({ apiKey: 'test-token' });
    const result = await service.extractEmbedding(image);

    expect(fetchPrediction).toHaveBeenCalledTimes(1);
    const [url, request] = fetchPrediction.mock.calls[0];
    expect(url).toBe('https://api.replicate.com/v1/predictions');
    expect(request.method).toBe('POST');
    expect(JSON.parse(request.body)).toEqual({
      version: '8ad7f30d9d568d40ba58be9970a9f453d05fd68d7d8e003d74bf11ebe6eee73f',
      input: { image },
    });
    expect(result.vector).toEqual(vector);
  });
});
