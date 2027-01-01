import { describe, expect, it, vi } from 'vitest';
import { AssemblyAISTTProvider } from '../../hearing/providers/AssemblyAISTTProvider.js';
import { ReplicateSegmentationProvider } from '../../segmentation/providers/ReplicateSegmentationProvider.js';
import { FalAudioProvider } from '../audio/providers/FalAudioProvider.js';
import { ReplicateAudioProvider } from '../audio/providers/ReplicateAudioProvider.js';
import { SunoProvider } from '../audio/providers/SunoProvider.js';
import { UdioProvider } from '../audio/providers/UdioProvider.js';
import { FalImageProvider } from '../images/providers/FalImageProvider.js';
import { FluxImageProvider } from '../images/providers/FluxImageProvider.js';
import { ReplicateImageProvider } from '../images/providers/ReplicateImageProvider.js';
import { FalVideoProvider } from '../video/providers/FalVideoProvider.js';
import { ReplicateVideoProvider } from '../video/providers/ReplicateVideoProvider.js';
import { RunwayVideoProvider } from '../video/providers/RunwayVideoProvider.js';
import { jobServer } from './jobServer.js';

const server = jobServer();
const apiKey = 'key-a,key-b';
const prompt = 'rain';
const url = 'https://example.org/output';

function falSubmit() {
  return { request_id: 'r1', status_url: server.origin + '/status', response_url: server.origin + '/result' };
}

function prediction() {
  return { status: 'starting', urls: { get: server.origin + '/poll' } };
}

function jobKey(): string {
  const keys = server.received.map(({ headers }) =>
    String(headers.authorization ?? headers['x-key']).replace(/^(Key|Bearer|Token) /, ''),
  );
  expect(keys.length).toBeGreaterThanOrEqual(2);
  expect(keys[0]).toMatch(/^key-[ab]$/);
  expect(new Set(keys).size).toBe(1);
  return keys[0];
}

type Job = () => Promise<unknown>;

async function mediaJob(
  provider: FalImageProvider | FalVideoProvider | FalAudioProvider | ReplicateImageProvider
    | ReplicateVideoProvider | ReplicateAudioProvider | RunwayVideoProvider | FluxImageProvider
    | SunoProvider | UdioProvider,
): Promise<Job> {
  await provider.initialize({ apiKey, baseURL: server.origin, pollIntervalMs: 1 });
  if ('generateImage' in provider) return () => provider.generateImage({ prompt });
  if ('generateVideo' in provider) return () => provider.generateVideo({ prompt });
  return () => provider.generateMusic({ prompt });
}

async function segmentationJob(): Promise<Job> {
  const provider = new ReplicateSegmentationProvider();
  await provider.initialize({ apiKey });
  server.forwardOrigin = 'https://api.replicate.com';
  return async () => {
    await expect(provider.segment({
      modelId: 'meta/sam-2',
      image: Buffer.from('image'),
      mode: 'automatic',
      providerOptions: { replicate: { pollIntervalMs: 1 } },
    })).rejects.toThrow('Replicate segmentation failed: stopped');
  };
}

async function transcriptionJob(): Promise<Job> {
  const provider = new AssemblyAISTTProvider({
    apiKey,
    fetchImpl: (input, init) => fetch(String(input).replace('https://api.assemblyai.com', server.origin), init),
  });
  return () => provider.transcribe({ data: Buffer.from('audio') });
}

const jobs: Array<[string, () => Promise<Job>]> = [
  ['Fal image', () => mediaJob(new FalImageProvider())],
  ['Fal video', () => mediaJob(new FalVideoProvider())],
  ['Fal audio', () => mediaJob(new FalAudioProvider())],
  ['Replicate image', () => mediaJob(new ReplicateImageProvider())],
  ['Replicate video', () => mediaJob(new ReplicateVideoProvider())],
  ['Replicate audio', () => mediaJob(new ReplicateAudioProvider())],
  ['Suno', () => mediaJob(new SunoProvider())],
  ['Udio', () => mediaJob(new UdioProvider())],
  ['Runway', () => mediaJob(new RunwayVideoProvider())],
  ['Flux', () => mediaJob(new FluxImageProvider())],
  ['AssemblyAI', transcriptionJob],
  ['Replicate segmentation', segmentationJob],
];

describe('job keys', () => {
  it.each(jobs)('%s draws once per job and rotates between jobs', async (name, start) => {
    const run = await start();
    server.answer = ({ method, path }) => {
      if (name.startsWith('Fal')) {
        if (method === 'POST') return { body: falSubmit() };
        if (path === '/status') return { body: { status: 'COMPLETED' } };
        return { body: { images: [{ url }], video: { url }, audio: { url } } };
      }
      if (name === 'AssemblyAI') {
        if (path === '/v2/upload') return { body: { upload_url: url } };
        if (path === '/v2/transcript') return { body: { id: 't1' } };
        return { body: { status: 'completed', text: 'rain' } };
      }
      if (name === 'Runway' || name === 'Flux') {
        if (method === 'POST') return { body: { id: 't1' } };
        return name === 'Runway'
          ? { body: { status: 'SUCCEEDED', output: [url] } }
          : { body: { status: 'Ready', result: { sample: url } } };
      }
      if (path === '/v1/models/meta/sam-2') return { body: { latest_version: { id: 'v1' } } };
      if (method === 'POST') return { body: prediction() };
      return name === 'Replicate segmentation'
        ? { body: { status: 'failed', error: 'stopped' } }
        : { body: { status: 'succeeded', output: url } };
    };
    const keys: string[] = [];
    for (let i = 0; i < 3; i++) {
      server.received.length = 0;
      await run();
      expect(server.received.some(({ method }) => method === 'GET')).toBe(true);
      keys.push(jobKey());
    }
    expect(keys).toEqual(['key-a', 'key-a', 'key-b']);
  });

  it('retries a throttled prediction poll with the same key', async () => {
    const run = await mediaJob(new ReplicateVideoProvider());
    let polls = 0;
    server.answer = ({ method }) => {
      if (method === 'POST') return { body: prediction() };
      if (++polls === 1) return { status: 429, body: 'later' };
      return { body: { status: 'succeeded', output: url } };
    };
    await run();
    expect(polls).toBe(2);
    expect(server.received).toHaveLength(3);
    jobKey();
  });

  it('retries a throttled result fetch with the same key', async () => {
    const run = await mediaJob(new FalVideoProvider());
    let reads = 0;
    server.answer = ({ method, path }) => {
      if (method === 'POST') return { body: falSubmit() };
      if (path === '/status') return { body: { status: 'COMPLETED' } };
      if (++reads === 1) return { status: 429, body: 'later' };
      return { body: { video: { url } } };
    };
    await run();
    expect(server.received.map(({ path }) => path).slice(1)).toEqual(['/status', '/result', '/result']);
    jobKey();
  });

  it.each([false, true])('keeps the last 429 at the deadline (late wakeup: %s)', async (late) => {
    const provider = new ReplicateVideoProvider();
    await provider.initialize({ apiKey, baseURL: server.origin, pollIntervalMs: late ? 20 : 1, timeoutMs: 40 });
    let now = Date.now();
    if (late) vi.spyOn(Date, 'now').mockImplementation(() => now);
    let polls = 0;
    server.answer = ({ method }) => {
      if (method === 'POST') return { body: prediction() };
      if (++polls === 2 && late) setTimeout(() => { now += 40; }, 10);
      return { status: 429, body: 'later' };
    };
    await expect(provider.generateVideo({ prompt })).rejects.toThrow('polling failed (429): later');
    expect(polls).toBeGreaterThanOrEqual(2);
    if (late) expect(polls).toBe(2);
    jobKey();
  });

  it('returns the refusal when Retry-After would pass the deadline', async () => {
    const provider = new ReplicateVideoProvider();
    await provider.initialize({ apiKey, baseURL: server.origin, pollIntervalMs: 1, timeoutMs: 1000 });
    server.answer = ({ method }) => method === 'POST'
      ? { body: prediction() }
      : { status: 429, headers: { 'Retry-After': '10' }, body: 'busy' };
    await expect(provider.generateVideo({ prompt })).rejects.toThrow('polling failed (429): busy');
    expect(server.received).toHaveLength(2);
  });
});
