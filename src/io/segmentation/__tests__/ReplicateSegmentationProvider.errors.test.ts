import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReplicateSegmentationProvider } from '../providers/ReplicateSegmentationProvider.js';
import type { SegmentationRequest } from '../types.js';

const request: SegmentationRequest = {
  modelId: 'meta/sam-2:v1',
  image: Buffer.from('image'),
  mode: 'automatic',
  providerOptions: { replicate: { pollIntervalMs: 1 } },
};
const processing = { status: 'processing', urls: { get: 'https://api.replicate.com/v1/predictions/p1' } };

describe('Replicate segmentation before mask decoding', () => {
  let provider: ReplicateSegmentationProvider;
  beforeEach(async () => {
    provider = new ReplicateSegmentationProvider();
    await provider.initialize({ apiKey: 'test-key' });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('submits without Prefer and reports a refused create', async () => {
    const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('no', { status: 422 }));
    await expect(provider.segment(request)).rejects.toMatchObject({
      code: 'provider_failed', message: 'Replicate returned 422: no',
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]?.headers).toEqual({
      Authorization: 'Token test-key', 'Content-Type': 'application/json',
    });
  });

  it('reports the status of a refused poll', async () => {
    const send = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(processing))
      .mockResolvedValue(new Response('no', { status: 500 }));
    await expect(provider.segment(request)).rejects.toMatchObject({
      code: 'provider_failed', message: 'Replicate poll returned 500.',
    });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('reports a timeout when the prediction stays in processing', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(processing));
    await expect(provider.segment({
      ...request, providerOptions: { replicate: { pollIntervalMs: 1, timeoutMs: 20 } },
    })).rejects.toMatchObject({ code: 'timeout', message: 'Replicate segmentation timed out.' });
  });
});
