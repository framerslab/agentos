import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { FalAudioProvider } from '../audio/providers/FalAudioProvider.js';
import { FalImageProvider } from '../images/providers/FalImageProvider.js';
import { FallbackVideoProxy } from '../video/FallbackVideoProxy.js';
import { FalVideoProvider } from '../video/providers/FalVideoProvider.js';
import { jobServer } from './jobServer.js';

const server = jobServer();
const apiKey = 'test-key';
const prompt = 'rain';
const video = { url: 'https://example.org/video.mp4' };

function submitted() {
  return { request_id: 'r1', status_url: server.origin + '/status', response_url: server.origin + '/result' };
}

type Kind = 'image' | 'video' | 'audio';
type Failure = 'completed with error' | 'failed' | 'failed without detail' | 'poll' | 'result';

async function generate(kind: Kind): Promise<unknown> {
  const config = { apiKey, baseURL: server.origin, pollIntervalMs: 1 };
  if (kind === 'image') {
    const provider = new FalImageProvider();
    await provider.initialize(config);
    return provider.generateImage({ prompt });
  }
  if (kind === 'audio') {
    const provider = new FalAudioProvider();
    await provider.initialize(config);
    return provider.generateMusic({ prompt });
  }
  const provider = new FalVideoProvider();
  await provider.initialize(config);
  return provider.generateVideo({ prompt });
}

const failures: Array<[Kind, Failure, string]> = [
  ['image', 'completed with error', 'Fal.ai request r1 failed: E (T)'],
  ['image', 'failed', 'Fal.ai image generation failed for request r1: why'],
  ['image', 'failed without detail', 'Fal.ai image generation failed for request r1: E'],
  ['video', 'failed', 'Fal.ai video generation failed for request r1.'],
  ['audio', 'completed with error', 'Fal.ai audio generation failed for request r1 [T]: E'],
  ['audio', 'failed', 'Fal.ai audio generation failed for request r1: unknown error'],
  ['image', 'poll', 'Fal.ai status polling failed (500): no'],
  ['video', 'poll', 'Fal.ai status polling failed (500): no'],
  ['audio', 'poll', 'Fal.ai audio status polling failed (500): no'],
  ['image', 'result', 'Fal.ai result fetch failed (500): no'],
  ['video', 'result', 'Fal.ai result fetch failed (500): no'],
  ['audio', 'result', 'Fal.ai audio result fetch failed (500): no'],
];

describe('Fal queue', () => {
  it.each(failures)('preserves the %s error for %s', async (kind, failure, message) => {
    server.answer = ({ method, path }) => {
      if (method === 'POST') return { body: submitted() };
      if (path === '/result') {
        return { status: 500, body: failure === 'failed' ? 'why' : failure === 'failed without detail' ? '' : 'no' };
      }
      if (failure === 'poll') return { status: 500, body: 'no' };
      if (failure === 'failed') return { body: { status: 'FAILED' } };
      if (failure === 'failed without detail') return { body: { status: 'FAILED', error: 'E' } };
      if (failure === 'completed with error') return { body: { status: 'COMPLETED', error: 'E', error_type: 'T' } };
      return { body: { status: 'COMPLETED' } };
    };
    await expect(generate(kind)).rejects.toMatchObject({ message });
    const readsResult = failure === 'result' || (failure.startsWith('failed') && kind === 'image');
    expect(server.received).toHaveLength(readsResult ? 3 : 2);
  });

  it.each(['returned', 'omitted', 'failed'])('keeps image reads on the gateway with %s queue paths', async (mode) => {
    const provider = new FalImageProvider();
    await provider.initialize({ apiKey, baseURL: server.origin + '/fal', pollIntervalMs: 1 });
    const id = mode === 'omitted' ? 'r2' : 'r1';
    const path = '/fal-ai/flux/requests/' + id;
    const remote = 'https://queue.fal.run' + path;
    const suffix = mode === 'omitted' ? '' : '?detail=1';
    server.answer = (request) => {
      if (request.method === 'POST') {
        return { body: mode === 'omitted' ? { request_id: id } : {
          request_id: id, status_url: remote + '/status' + suffix, response_url: remote + suffix,
        } };
      }
      if (request.path.includes('/status')) return { body: { status: mode === 'failed' ? 'FAILED' : 'COMPLETED' } };
      if (mode === 'failed') return { status: 422, body: 'why' };
      return { body: { images: [{ url: 'https://example.org/image.png' }] } };
    };
    const call = provider.generateImage({ prompt, modelId: 'fal-ai/flux/dev' });
    if (mode === 'failed') await expect(call).rejects.toThrow('failed for request r1: why');
    else await expect(call).resolves.toMatchObject({ providerId: 'fal' });
    expect(server.received.map((request) => request.path)).toEqual([
      '/fal/fal-ai/flux/dev', '/fal' + path + '/status' + suffix, '/fal' + path + suffix,
    ]);
    for (const request of server.received) expect(request.headers.authorization).toBe('Key ' + apiKey);
  });

  it('ends a job that is still queued at its limit', async () => {
    const provider = new FalVideoProvider();
    await provider.initialize({ apiKey, baseURL: server.origin, pollIntervalMs: 1, timeoutMs: 40 });
    server.answer = ({ method }) => ({ body: method === 'POST' ? submitted() : { status: 'IN_QUEUE' } });
    await expect(provider.generateVideo({ prompt })).rejects.toThrow('timed out after 40ms for request r1.');
    expect(server.received[1].path).toBe('/status');
  });

  it('lets a completed job deliver its result past the polling limit without starting the fallback', async () => {
    const first = new FalVideoProvider();
    const fallback = new FalVideoProvider();
    await first.initialize({ apiKey, baseURL: server.origin, pollIntervalMs: 1, timeoutMs: 300 });
    await fallback.initialize({ apiKey, baseURL: server.origin + '/fallback' });
    const proxy = new FallbackVideoProxy([first, fallback], new EventEmitter());
    server.answer = ({ method, path }) => {
      if (method === 'POST') return { body: submitted() };
      if (path === '/status') return { body: { status: 'COMPLETED' } };
      return { delayMs: 600, body: { video } };
    };
    const result = await proxy.generateVideo({ prompt });
    expect(result.videos[0].url).toBe(video.url);
    expect(server.received.map(({ method }) => method)).toEqual(['POST', 'GET', 'GET']);
    expect(server.received.some(({ path }) => path.startsWith('/fallback'))).toBe(false);
  });

  it('allows an infinite polling limit', async () => {
    const provider = new FalVideoProvider();
    await provider.initialize({ apiKey, baseURL: server.origin, pollIntervalMs: 1, timeoutMs: Infinity });
    let polls = 0;
    server.answer = ({ method, path }) => {
      if (method === 'POST') return { body: submitted() };
      if (path === '/status') return { body: { status: ++polls === 1 ? 'IN_QUEUE' : 'COMPLETED' } };
      return { body: { video } };
    };
    await provider.generateVideo({ prompt });
    expect(polls).toBe(2);
  });

  it('aborts the wait between polls with the caller’s reason', async () => {
    const { runFalQueueJob } = await import('../falQueue.js');
    const controller = new AbortController();
    const reason = new Error('stopped');
    server.answer = ({ method }) => {
      if (method === 'POST') return { body: submitted() };
      setTimeout(() => controller.abort(reason), 20);
      return { body: { status: 'IN_QUEUE' } };
    };
    const start = Date.now();
    await expect(runFalQueueJob({
      baseURL: server.origin, model: 'fal-ai/flux/dev', body: { prompt }, apiKey, kind: 'image',
      pollIntervalMs: 20_000, timeoutMs: 60_000, signal: controller.signal,
      failureMessage: () => 'failed',
    })).rejects.toBe(reason);
    expect(Date.now() - start).toBeLessThan(15_000);
    expect(server.received).toHaveLength(2);
  });
});
