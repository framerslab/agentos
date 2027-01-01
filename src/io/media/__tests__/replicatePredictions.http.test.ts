import { describe, expect, it, vi } from 'vitest';
import { ReplicateAudioProvider } from '../audio/providers/ReplicateAudioProvider.js';
import { SunoProvider } from '../audio/providers/SunoProvider.js';
import { UdioProvider } from '../audio/providers/UdioProvider.js';
import { ReplicateFaceEmbeddingService } from '../images/face/ReplicateFaceEmbeddingService.js';
import { ReplicateImageProvider } from '../images/providers/ReplicateImageProvider.js';
import { ReplicateVideoProvider } from '../video/providers/ReplicateVideoProvider.js';
import type { ReplicateCreate, ReplicatePoll } from '../replicatePredictions.js';
import { jobServer } from './jobServer.js';

const server = jobServer();
const apiKey = 'test-key';
const prompt = 'rain';
const output = 'https://example.org/output';

function starting() {
  return { status: 'starting', urls: { get: server.origin + '/a' } };
}

function face() {
  return new ReplicateFaceEmbeddingService({ apiKey, baseUrl: server.origin, modelId: 'version' });
}

type Client = 'audio' | 'video' | 'image' | 'versioned image' | 'face' | 'suno' | 'udio';

async function generate(client: Client): Promise<unknown> {
  const config = { apiKey, baseURL: server.origin, pollIntervalMs: 1 };
  if (client === 'face') return face().extractEmbedding(output);
  if (client === 'video') {
    const provider = new ReplicateVideoProvider();
    await provider.initialize(config);
    return provider.generateVideo({ prompt });
  }
  if (client === 'image' || client === 'versioned image') {
    const provider = new ReplicateImageProvider();
    await provider.initialize(config);
    return provider.generateImage({ prompt, modelId: client === 'image' ? 'owner/model' : 'owner/model:v1' });
  }
  const provider = client === 'audio' ? new ReplicateAudioProvider()
    : client === 'suno' ? new SunoProvider() : new UdioProvider();
  await provider.initialize(config);
  return provider.generateMusic({ prompt });
}

const refusals: Array<[Client, 'create' | 'poll', string]> = [
  ['audio', 'create', 'Replicate audio prediction submission failed (422): no'],
  ['audio', 'poll', 'Replicate audio prediction polling failed (500): no'],
  ['video', 'create', 'Replicate video generation submission failed (422): no'],
  ['video', 'poll', 'Replicate prediction polling failed (500): no'],
  ['image', 'create', 'Replicate model prediction failed (422): no'],
  ['versioned image', 'create', 'Replicate image generation failed (422): no'],
  ['image', 'poll', 'Replicate prediction polling failed (500): no'],
  ['face', 'poll', 'Replicate prediction polling failed (500): no'],
  ['suno', 'create', 'Suno prediction submission failed (422): no'],
  ['suno', 'poll', 'Suno prediction polling failed (500): no'],
  ['udio', 'create', 'Udio prediction submission failed (422): no'],
  ['udio', 'poll', 'Udio prediction polling failed (500): no'],
];

describe('Replicate predictions', () => {
  it.each(refusals)('preserves the %s error for a refused %s', async (client, phase, message) => {
    server.answer = ({ method }) => {
      if (phase === 'create') return { status: 422, body: 'no' };
      if (method === 'POST') return { body: starting() };
      return { status: 500, body: 'no' };
    };
    await expect(generate(client)).rejects.toMatchObject({ message });
    expect(server.received).toHaveLength(phase === 'create' ? 1 : 2);
  });

  it('returns the stand-in vector for a refused face create', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    server.answer = () => ({ status: 422, body: 'no' });
    const embedding = await face().extractEmbedding(output);
    expect(embedding.vector[0]).toBe(1);
    expect(embedding.confidence).toBe(0);
    expect(warning).toHaveBeenCalledWith(
      '[face-embedding] Replicate 422 — returning synthetic embedding so pipeline proceeds. Body: no',
    );
    expect(server.received).toHaveLength(1);
  });

  it.each(['suno', 'udio'])('preserves the %s request and polls with the same key', async (id) => {
    const provider = id === 'suno' ? new SunoProvider() : new UdioProvider();
    await provider.initialize({ apiKey: 'key-a,key-b', baseURL: server.origin, pollIntervalMs: 1 });
    let polls = 0;
    server.answer = ({ method }) => {
      if (method === 'POST') return { body: starting() };
      if (++polls === 1) return { status: 429, body: 'busy' };
      return { body: { id: 'p1', status: 'succeeded', output: [{ audio: output }] } };
    };
    const result = await provider.generateMusic({ prompt, durationSec: 15 });
    const [create] = server.received;
    expect(create.path).toBe('/predictions');
    expect(create.headers.prefer).toBe('wait=60');
    expect(create.headers['content-type']).toBe('application/json');
    expect(create.body).toBe(JSON.stringify(id === 'suno'
      ? { model: 'suno-ai/suno', input: { prompt, make_instrumental: true, duration: 15 } }
      : { model: 'udio/udio', input: { prompt, duration: 15 } }));
    expect(server.received.map(({ path }) => path)).toEqual(['/predictions', '/a', '/a']);
    for (const request of server.received) expect(request.headers.authorization).toBe('Token key-a');
    expect(result.audio[0]).toEqual({
      url: output, mimeType: 'audio/mpeg', providerMetadata: { predictionId: 'p1' },
    });
  });

  it('keeps the original video poll URL when later answers change it or omit it', async () => {
    let polls = 0;
    server.answer = ({ method }) => {
      if (method === 'POST') return { body: starting() };
      polls++;
      if (polls === 1) return { body: { status: 'processing', urls: { get: server.origin + '/b' } } };
      if (polls === 2) return { body: { status: 'processing' } };
      return { body: { status: 'succeeded', output } };
    };
    await generate('video');
    expect(server.received.map(({ path }) => path)).toEqual(['/predictions', '/a', '/a', '/a']);
  });

  it('ends a prediction that is still running at its limit', async () => {
    const provider = new ReplicateVideoProvider();
    await provider.initialize({ apiKey, baseURL: server.origin, pollIntervalMs: 1, timeoutMs: 40 });
    server.answer = () => ({ body: starting() });
    await expect(provider.generateVideo({ prompt })).rejects.toThrow('Replicate video generation timed out after 40ms.');
    expect(server.received[1].path).toBe('/a');
  });

  it.each(['suno', 'udio'] as const)('takes the first string of a %s output list, not a cover before it', async (client) => {
    server.answer = () => ({ body: { id: 'p1', status: 'succeeded', output: [{ url: 'https://example.org/cover.jpg' }, output] } });
    await expect(generate(client)).resolves.toMatchObject({ audio: [{ url: output }] });
  });
});

function request(): ReplicateCreate & ReplicatePoll {
  return {
    apiKey, baseURL: server.origin, path: '/predictions', body: { version: 'v1', input: { prompt } },
    pollIntervalMs: 1, timeoutMs: 2000, followUrl: true,
    errors: {
      create: () => new Error('create failed'),
      poll: () => new Error('poll failed'),
      timeout: () => new Error('timed out'),
    },
  };
}

describe('prediction polling', () => {
  it('follows the URL of the last answer', async () => {
    const { runReplicatePrediction } = await import('../replicatePredictions.js');
    server.answer = ({ method, path }) => {
      if (method === 'POST') return { body: starting() };
      if (path === '/a') return { body: { status: 'processing', urls: { get: server.origin + '/b' } } };
      return { body: { status: 'succeeded', output } };
    };
    await expect(runReplicatePrediction(request())).resolves.toMatchObject({ output });
    expect(server.received.map(({ path }) => path)).toEqual(['/predictions', '/a', '/b']);
  });

  it('stops when a processing prediction no longer names a URL', async () => {
    const { runReplicatePrediction } = await import('../replicatePredictions.js');
    server.answer = ({ method }) => ({ body: method === 'POST' ? starting() : { status: 'processing' } });
    await expect(runReplicatePrediction(request())).resolves.toEqual({ status: 'processing' });
    expect(server.received.map(({ path }) => path)).toEqual(['/predictions', '/a']);
  });

  it('aborts the wait with the caller’s reason and sends no more polls', async () => {
    const { runReplicatePrediction } = await import('../replicatePredictions.js');
    const controller = new AbortController();
    const reason = new Error('stopped');
    server.answer = ({ method }) => {
      if (method === 'POST') return { body: starting() };
      setTimeout(() => controller.abort(reason), 20);
      return { body: { status: 'processing', urls: { get: server.origin + '/b' } } };
    };
    const start = Date.now();
    await expect(runReplicatePrediction({
      ...request(), signal: controller.signal, timeoutMs: 60_000, pollIntervalMs: 20_000,
    })).rejects.toBe(reason);
    expect(Date.now() - start).toBeLessThan(15_000);
    expect(server.received.map(({ path }) => path)).toEqual(['/predictions', '/a']);
  });
});
