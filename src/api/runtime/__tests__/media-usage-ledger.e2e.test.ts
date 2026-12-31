import { randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { editImage } from '../../editImage.js';
import { generateMusic } from '../../generateMusic.js';
import { generateSFX } from '../../generateSFX.js';
import { generateVideo } from '../../generateVideo.js';
import { transferStyle } from '../../transferStyle.js';
import { upscaleImage } from '../../upscaleImage.js';
import { variateImage } from '../../variateImage.js';
import { clearRecordedAgentOSUsage, getRecordedAgentOSUsage, readRecordedAgentOSUsageEvents } from '../usageLedger.js';

const usageLedger = { path: join(tmpdir(), `agentos-media-${randomUUID()}.jsonl`) };
const image = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const openai = { provider: 'openai', apiKey: 'test-key', image, usageLedger };
const output = { b64_json: 'ZWRpdGVk' };

afterEach(async () => {
  vi.restoreAllMocks();
  await clearRecordedAgentOSUsage(usageLedger);
});

it('records the edited image and the tokens OpenAI reported', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
    created: 1, data: [output, {}], usage: { input_tokens: 8, output_tokens: 15, total_tokens: 23 },
  }));
  await editImage({ ...openai, prompt: 'Add sunglasses.' });
  expect(await getRecordedAgentOSUsage(usageLedger)).toMatchObject({
    calls: 1, media: { images: 1 }, promptTokens: 8, completionTokens: 15, totalTokens: 23,
  });
});

it('counts two variations as two images in one call', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ created: 1, data: [output, output] }));
  await variateImage({ ...openai, n: 2 });
  expect(await getRecordedAgentOSUsage(usageLedger)).toMatchObject({ calls: 1, media: { images: 2 }, totalTokens: 0 });
});

it('counts an upscale when the provider reports no tokens or cost', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ image: 'dXBzY2FsZWQ=', finish_reason: 'SUCCESS' }));
  await upscaleImage({ provider: 'stability', apiKey: 'test-key', image, usageLedger });
  expect(await getRecordedAgentOSUsage(usageLedger)).toMatchObject({ calls: 1, media: { images: 1 }, totalTokens: 0, costUSD: 0 });
});

it('records the provider, model and image from a style transfer', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ created: 1, data: [output] }));
  const result = await transferStyle({ ...openai, styleReference: image, prompt: 'Match the reference.' });
  expect(await readRecordedAgentOSUsageEvents(usageLedger)).toMatchObject([
    { providerId: result.provider, modelId: result.model, source: 'transferStyle' },
  ]);
  expect(await getRecordedAgentOSUsage(usageLedger)).toMatchObject({ calls: 1, media: { images: 1 }, totalTokens: 0 });
});

it('counts videos separately from tokens', async () => {
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ id: 'task' }))
    .mockResolvedValue(Response.json({ id: 'task', status: 'SUCCEEDED', output: ['https://example.com/video.mp4'] }));
  await generateVideo({ provider: 'runway', apiKey: 'test-key', prompt: 'A bird in flight.', usageLedger });
  expect(await getRecordedAgentOSUsage(usageLedger)).toMatchObject({ calls: 1, media: { videos: 1 }, totalTokens: 0 });
});

it.each([
  { name: 'generateMusic', generate: generateMusic },
  { name: 'generateSFX', generate: generateSFX },
])('$name counts audio clips separately from tokens', async ({ generate }) => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('audio'));
  await generate({ provider: 'stable-audio', apiKey: 'test-key', prompt: 'A drum roll.', usageLedger });
  expect(await getRecordedAgentOSUsage(usageLedger)).toMatchObject({ calls: 1, media: { audioClips: 1 }, totalTokens: 0 });
});

it('leaves the ledger empty when the edit fails', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ created: 1, data: [] }));
  await expect(editImage({ ...openai, prompt: 'Add sunglasses.' })).rejects.toThrow('returned no image');
  expect(await readRecordedAgentOSUsageEvents(usageLedger)).toEqual([]);
});

it('skips a file entry with a text image count', async () => {
  const entry = {
    recordedAt: '2026-01-01T00:00:00.000Z', sessionId: 'demo',
    promptTokens: 0, completionTokens: 0, totalTokens: 0, media: { images: 'two' },
  };
  await appendFile(usageLedger.path, JSON.stringify(entry));
  expect(await readRecordedAgentOSUsageEvents(usageLedger)).toEqual([]);
});
