import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { MoodMediaStore } from '../MoodMediaStore.js';
import { resolveMoodMedia, type MoodMediaManifest } from '../../../avatar/moodMedia.js';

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
        identityVersion: 'id-2026-12-20',
        kind: 'image',
        mood: 'neutral',
        url: 'https://cdn.example.com/lydia/neutral.webp',
        driftScore: 1,
      },
      moodAliases: {
        celebrating: 'happy',
      },
      entries: [
        {
          id: 'lydia:happy:img',
          contentHash: 'sha256:happy01',
          kind: 'image',
          mood: 'happy',
          url: 'https://cdn.example.com/lydia/happy.webp',
          driftScore: 0.96,
        },
        {
          id: 'lydia:skeptical:vid',
          contentHash: 'sha256:skep01',
          kind: 'video',
          mood: 'skeptical',
          url: 'https://cdn.example.com/lydia/skeptical.mp4',
          posterUrl: 'https://cdn.example.com/lydia/skeptical.webp',
          loop: true,
          durationMs: 3200,
          aliases: ['doubtful'],
          padAnchor: { pleasure: -0.22, arousal: 0.22, dominance: 0.38 },
          intensityRange: [0.2, 0.8],
          driftScore: 0.95,
          metadata: { provider: 'wilds' },
        },
      ],
    };

    await store.saveManifest(manifest);

    const loaded = await store.getManifest('lydia-frost');
    expect(loaded).not.toBeNull();
    expect(loaded?.version).toBe(3);
    expect(loaded?.identityVersion).toBe('id-2026-12-25');
    expect(loaded?.neutralAsset.identityVersion).toBe('id-2026-12-20');
    expect(loaded?.neutralAsset.url).toBe('https://cdn.example.com/lydia/neutral.webp');
    expect(loaded?.moodAliases).toEqual({ celebrating: 'happy' });

    const aliased = resolveMoodMedia(loaded!, { mood: 'celebrating' });
    expect(aliased.matchReason).toBe('exact_mood');
    expect(aliased.asset?.url).toBe('https://cdn.example.com/lydia/happy.webp');

    const video = loaded?.entries.find((e) => e.id === 'lydia:skeptical:vid');
    expect(video?.kind).toBe('video');
    expect(video?.loop).toBe(true);
    expect(video?.aliases).toEqual(['doubtful']);
    expect(video?.intensityRange).toEqual([0.2, 0.8]);
    expect(video?.metadata).toEqual({ provider: 'wilds' });

    await store.upsertAsset('lydia-frost', {
      id: 'lydia:angry:img',
      kind: 'image',
      mood: 'angry',
      url: 'https://cdn.example.com/lydia/angry.webp',
      driftScore: 0.92,
    });
    const afterUpsert = await store.getManifest('lydia-frost');
    expect(afterUpsert?.entries.some((e) => e.id === 'lydia:angry:img')).toBe(true);

    await store.removeAsset('lydia-frost', 'lydia:angry:img');
    const afterRemove = await store.getManifest('lydia-frost');
    expect(afterRemove?.entries.some((e) => e.id === 'lydia:angry:img')).toBe(false);

    expect(await store.listCharacterIds()).toEqual(['lydia-frost']);
  });

  it('assigns distinct generated IDs to distinct unnamed variants while deduplicating repeated neutral assets', async () => {
    const manifest: MoodMediaManifest = {
      characterId: 'lydia-variants',
      version: 1,
      neutralAsset: {
        kind: 'image',
        mood: 'neutral',
        url: 'https://cdn.example.com/lydia/neutral.webp',
      },
      entries: [
        {
          kind: 'image',
          mood: 'neutral',
          url: 'https://cdn.example.com/lydia/neutral.webp',
        },
        {
          kind: 'image',
          mood: 'neutral',
          url: 'https://cdn.example.com/lydia/neutral.webp',
          intensityRange: [0.5, 1],
        },
        {
          kind: 'image',
          mood: 'happy',
          url: 'https://cdn.example.com/lydia/happy-mild.webp',
          intensityRange: [0, 0.4],
        },
        {
          kind: 'image',
          mood: 'happy',
          url: 'https://cdn.example.com/lydia/happy-intense.webp',
          intensityRange: [0.6, 1],
        },
      ],
    };

    await store.saveManifest(manifest);
    const loaded = await store.getManifest('lydia-variants');
    expect(loaded).not.toBeNull();
    const happyEntries = loaded!.entries.filter((e) => e.mood === 'happy');
    expect(happyEntries).toHaveLength(2);
    expect(new Set(happyEntries.map((e) => e.id)).size).toBe(2);
    // Exact repeat of neutralAsset deduplicates, while neutral variant with a distinct intensityRange is kept
    const neutralEntries = loaded!.entries.filter((e) => e.mood === 'neutral');
    expect(neutralEntries).toHaveLength(2);
    expect(neutralEntries.some((e) => e.intensityRange?.[0] === 0.5 && e.intensityRange?.[1] === 1)).toBe(true);

    // Consecutive upsertAsset calls without explicit IDs also keep distinct variants
    await store.upsertAsset('lydia-variants', {
      kind: 'image',
      mood: 'angry',
      url: 'https://cdn.example.com/lydia/angry-mild.webp',
      intensityRange: [0, 0.4],
    });
    await store.upsertAsset('lydia-variants', {
      kind: 'image',
      mood: 'angry',
      url: 'https://cdn.example.com/lydia/angry-intense.webp',
      intensityRange: [0.6, 1],
    });
    const afterUpsert = await store.getManifest('lydia-variants');
    expect(afterUpsert!.entries.filter((e) => e.mood === 'angry')).toHaveLength(2);
  });

  it('serializes concurrent first saves without mixing manifests', async () => {
    const m1: MoodMediaManifest = {
      characterId: 'concurrent-char',
      version: 1,
      identityVersion: 'v1',
      neutralAsset: {
        id: 'c:neutral:1',
        kind: 'image',
        mood: 'neutral',
        url: 'https://cdn.example.com/c/neutral-1.webp',
      },
      entries: [
        {
          id: 'c:happy:1',
          kind: 'image',
          mood: 'happy',
          url: 'https://cdn.example.com/c/happy-1.webp',
        },
      ],
    };
    const m2: MoodMediaManifest = {
      characterId: 'concurrent-char',
      version: 2,
      identityVersion: 'v2',
      neutralAsset: {
        id: 'c:neutral:2',
        kind: 'image',
        mood: 'neutral',
        url: 'https://cdn.example.com/c/neutral-2.webp',
      },
      entries: [
        {
          id: 'c:angry:2',
          kind: 'image',
          mood: 'angry',
          url: 'https://cdn.example.com/c/angry-2.webp',
        },
      ],
    };

    await Promise.all([store.saveManifest(m1), store.saveManifest(m2)]);
    const loaded = await store.getManifest('concurrent-char');
    expect(loaded).not.toBeNull();
    // Result must be wholly m1 OR wholly m2 — never a mixed hybrid of both
    const ids = new Set(loaded!.entries.map((e) => e.id));
    const isWholeM1 = loaded!.version === 1 && ids.size === 2 && ids.has('c:neutral:1') && ids.has('c:happy:1');
    const isWholeM2 = loaded!.version === 2 && ids.size === 2 && ids.has('c:neutral:2') && ids.has('c:angry:2');
    expect(isWholeM1 || isWholeM2).toBe(true);
  });

  it('refuses raw inline data: URI blobs and unsafe URLs by default', async () => {
    await expect(
      store.upsertAsset('lydia-frost', {
        kind: 'image',
        mood: 'happy',
        url: 'data:image/png;base64,AAAA',
      }),
    ).rejects.toThrow(/data: URI blob/i);

    await expect(
      store.upsertAsset('lydia-frost', {
        kind: 'image',
        mood: 'happy',
        url: 'javascript:alert(1)',
      }),
    ).rejects.toThrow(/unsafe mood media URL/i);
  });
});
