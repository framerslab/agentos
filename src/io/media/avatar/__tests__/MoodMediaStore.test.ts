import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { MoodMediaStore } from '../MoodMediaStore';
import type { MoodMediaManifest } from '../../avatar/moodMedia';

describe('MoodMediaStore', () => {
  let adapter: StorageAdapter;
  let store: MoodMediaStore;

  beforeEach(async () => {
    adapter = await resolveStorageAdapter({
      priority: ['better-sqlite3', 'sqljs'],
      filePath: ':memory:',
      quiet: true,
    });
    store = new MoodMediaStore({ adapter });
  });

  afterEach(async () => {
    await adapter.close();
  });

  it('saves, loads, upserts, removes, and lists character mood manifests', async () => {
    const manifest: MoodMediaManifest = {
      characterId: 'lydia-frost',
      version: 3,
      identityVersion: 'id-2026-12-25',
      neutralAsset: {
        id: 'lydia:neutral:img',
        contentHash: 'sha256:neutral01',
        kind: 'image',
        mood: 'neutral',
        url: 'https://cdn.example.com/lydia/neutral.webp',
        driftScore: 1,
      },
      entries: [
        {
          id: 'lydia:skeptical:vid',
          contentHash: 'sha256:skep01',
          kind: 'video',
          mood: 'skeptical',
          url: 'https://cdn.example.com/lydia/skeptical.mp4',
          posterUrl: 'https://cdn.example.com/lydia/skeptical.webp',
          mimeType: 'video/mp4',
          loop: true,
          durationMs: 2800,
          padAnchor: { pleasure: -0.22, arousal: 0.22, dominance: 0.38 },
          driftScore: 0.95,
        },
      ],
    };

    await store.saveManifest(manifest);
    const loaded = await store.getManifest('lydia-frost');
    expect(loaded).not.toBeNull();
    expect(loaded!.version).toBe(3);
    expect(loaded!.identityVersion).toBe('id-2026-12-25');
    expect(loaded!.neutralAsset.url).toBe('https://cdn.example.com/lydia/neutral.webp');
    expect(loaded!.neutralAsset.contentHash).toBe('sha256:neutral01');

    const video = loaded!.entries.find((e) => e.id === 'lydia:skeptical:vid');
    expect(video?.kind).toBe('video');
    expect(video?.loop).toBe(true);
    expect(video?.padAnchor).toEqual({ pleasure: -0.22, arousal: 0.22, dominance: 0.38 });
    expect(video?.driftScore).toBe(0.95);

    await store.upsertAsset('lydia-frost', {
      id: 'lydia:amused:img',
      contentHash: 'sha256:amused01',
      kind: 'image',
      mood: 'amused',
      url: 'https://cdn.example.com/lydia/amused.webp',
    });
    const afterUpsert = await store.getManifest('lydia-frost');
    expect(afterUpsert?.entries.some((e) => e.id === 'lydia:amused:img')).toBe(true);

    await store.removeAsset('lydia-frost', 'lydia:amused:img');
    const afterRemove = await store.getManifest('lydia-frost');
    expect(afterRemove?.entries.some((e) => e.id === 'lydia:amused:img')).toBe(false);

    expect(await store.listCharacterIds()).toEqual(['lydia-frost']);
  });

  it('refuses raw inline data: blobs by default to keep SQL lean', async () => {
    await expect(
      store.upsertAsset('lydia-frost', {
        id: 'lydia:blob',
        kind: 'image',
        mood: 'happy',
        url: 'data:image/png;base64,iVBORw0KGgo=',
      }),
    ).rejects.toThrow(/data: URI blob/i);
  });
});
