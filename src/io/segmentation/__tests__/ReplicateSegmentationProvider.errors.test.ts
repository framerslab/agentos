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

  it('counts a limit that is no number as unset', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(processing))
      .mockResolvedValueOnce(Response.json(processing))
      .mockResolvedValue(Response.json({ status: 'failed', error: 'stopped' }));
    await expect(provider.segment({
      ...request, providerOptions: { replicate: { pollIntervalMs: 1, timeoutMs: Number.NaN } },
    })).rejects.toThrow('Replicate segmentation failed: stopped');
  });

  it('refuses a model name it cannot look up before it draws a key', async () => {
    await provider.initialize({ apiKey: 'key-a,key-b' });
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('no', { status: 422 }));
    for (let i = 0; i < 2; i++) {
      await expect(provider.segment({ ...request, modelId: 'sam2' })).rejects.toMatchObject({ code: 'invalid_request' });
    }
    expect(send).not.toHaveBeenCalled();
    await expect(provider.segment(request)).rejects.toMatchObject({ code: 'provider_failed' });
    expect(send.mock.calls[0][1]?.headers).toMatchObject({ Authorization: 'Token key-a' });
  });
});
