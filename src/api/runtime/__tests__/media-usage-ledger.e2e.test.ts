import { randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { editImage } from '../../editImage.js';
import { generateImage } from '../../generateImage.js';
import { generateMusic } from '../../generateMusic.js';
import { generateSFX } from '../../generateSFX.js';
import { generateVideo } from '../../generateVideo.js';
import { transferStyle } from '../../transferStyle.js';
import { upscaleImage } from '../../upscaleImage.js';
import { variateImage } from '../../variateImage.js';
import { clearRecordedAgentOSUsage, getRecordedAgentOSUsage, readRecordedAgentOSUsageEvents, recordAgentOSUsage } from '../usageLedger.js';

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

it('counts a generated image only when the entry holds one, and adds the two token counts when OpenAI gives no total', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
    created: 1, data: [output, {}], usage: { input_tokens: 8, output_tokens: 15 },
  }));
  const result = await generateImage({ model: 'openai:gpt-image-2.5-flare', apiKey: 'test-key', prompt: 'A red kite.', usageLedger });
  expect(result.images).toHaveLength(1);
  expect(await getRecordedAgentOSUsage(usageLedger)).toMatchObject({ calls: 1, media: { images: 1 }, totalTokens: 23 });
});

it('keeps the tokens and cost of a row whose media counts are not whole numbers, zero or more', async () => {
  const entry = { recordedAt: '2026-01-01T00:00:00.000Z', sessionId: 'demo', promptTokens: 4, completionTokens: 1, totalTokens: 5 };
  const stored = [
    { ...entry, media: { images: 'two' } },
    { ...entry, media: null },
    { ...entry, media: { images: -1.5, videos: 2 } },
  ];
  await appendFile(usageLedger.path, stored.map((row) => JSON.stringify(row)).join('\n') + '\n');
  expect(await recordAgentOSUsage({
    providerId: 'provider', usage: { totalTokens: 100, media: { images: Number.NaN } }, options: { ...usageLedger, sessionId: 'demo' },
  })).toBe(true);

  const events = await readRecordedAgentOSUsageEvents(usageLedger);
  expect(events.map((event) => event.media)).toEqual([undefined, undefined, { videos: 2 }, undefined]);
  expect(await getRecordedAgentOSUsage(usageLedger)).toMatchObject({ calls: 4, totalTokens: 115, media: { videos: 2 } });
});

it('reads an empty session id as a session of its own', async () => {
  await recordAgentOSUsage({ providerId: 'provider', usage: { media: { images: 3 } }, options: { ...usageLedger, sessionId: 'alice' } });
  expect(await getRecordedAgentOSUsage({ ...usageLedger, sessionId: '' })).toMatchObject({ calls: 0 });
  expect(await getRecordedAgentOSUsage({ ...usageLedger, sessionId: 'alice' })).toMatchObject({ calls: 1, media: { images: 3 } });
});
