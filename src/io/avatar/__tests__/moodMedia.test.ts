import { describe, expect, it } from 'vitest';
import {
  CANONICAL_AVATAR_MOODS,
  inspectMoodMediaCatalog,
  isSafeMoodMediaUrl,
  normalizeMoodMediaManifest,
  padToAvatarMoodMetrics,
  resolveMoodMedia,
  type MoodMediaManifest,
} from '../client';
import type { AvatarConfig, AvatarIdentityPackage } from '../../../api/types';
import type { PersonaAvatarConfig } from '../../../cognition/substrate/personas/IPersonaDefinition';

function makeManifest(): MoodMediaManifest {
  return {
    characterId: 'anchor-sabrina',
    version: 2,
    identityVersion: 'pkg-v2',
    neutralAsset: {
      id: 'sabrina:neutral:img',
      kind: 'image',
      mood: 'neutral',
      url: 'https://cdn.example.com/sabrina/neutral.webp',
      driftScore: 1,
    },
    entries: [
      {
        id: 'sabrina:skeptical:vid',
        contentHash: 'sha256:aaa111',
        kind: 'video',
        mood: 'skeptical',
        url: 'https://cdn.example.com/sabrina/skeptical.mp4',
        posterUrl: 'https://cdn.example.com/sabrina/skeptical-poster.webp',
        mimeType: 'video/mp4',
        loop: true,
        durationMs: 3200,
        driftScore: 0.94,
      },
      {
        id: 'sabrina:skeptical:img',
        contentHash: 'sha256:aaa222',
        kind: 'image',
        mood: 'skeptical',
        url: 'https://cdn.example.com/sabrina/skeptical.webp',
        driftScore: 0.91,
      },
      {
        id: 'sabrina:angry:mild',
        kind: 'image',
        mood: 'angry',
        url: 'https://cdn.example.com/sabrina/angry-mild.webp',
        intensityRange: [0.0, 0.55],
        driftScore: 0.9,
      },
      {
        id: 'sabrina:angry:intense',
        kind: 'video',
        mood: 'angry',
        url: 'https://cdn.example.com/sabrina/angry-intense.mp4',
        posterUrl: 'https://cdn.example.com/sabrina/angry-intense.webp',
        loop: true,
        intensityRange: [0.55, 1.0],
        driftScore: 0.93,
      },
      {
        id: 'sabrina:amused:img',
        kind: 'image',
        mood: 'amused',
        url: 'https://cdn.example.com/sabrina/amused.webp',
        driftScore: 0.92,
      },
      {
        id: 'sabrina:shocked:failed',
        kind: 'video',
        mood: 'shocked',
        url: 'https://cdn.example.com/sabrina/shocked.mp4',
        status: 'failed',
      },
    ],
  };
}

describe('moodMedia (io/avatar/client)', () => {
  it('validates safe URLs and rejects script/HTML schemes', () => {
    expect(isSafeMoodMediaUrl('https://cdn.example.com/a.mp4')).toBe(true);
    expect(isSafeMoodMediaUrl('/cast/sabrina/amused.webp')).toBe(true);
    expect(isSafeMoodMediaUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(true);
    expect(isSafeMoodMediaUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeMoodMediaUrl('data:text/html;base64,PHNjcmlwdD4=')).toBe(false);
    expect(isSafeMoodMediaUrl('//evil.example.com/x.png')).toBe(false);
  });

  it('normalizes legacy AvatarIdentityPackage anchors into typed image + video/emote entries', () => {
    const pkg: AvatarIdentityPackage = {
      id: 'pkg-1',
      characterId: 'maya',
      identity: {
        displayName: 'Maya',
        ageBand: 'young_adult',
        faceDescriptor: 'warm brown eyes',
      },
      anchors: {
        neutralPortrait: 'https://cdn.example.com/maya/neutral.png',
        expressionSheet: {
          neutral: 'https://cdn.example.com/maya/neutral.png',
          happy: 'https://cdn.example.com/maya/happy.png',
          angry: 'https://cdn.example.com/maya/angry.png',
        },
        animatedEmotes: {
          happy: 'https://cdn.example.com/maya/happy-loop.mp4',
          amused: 'https://cdn.example.com/maya/amused.gif',
        },
      },
      driftGuard: { faceSimilarity: 0.7, rejectBelowThreshold: true, maxRegenerationAttempts: 3 },
      generationConfig: { baseModel: 'flux', provider: 'replicate' },
      createdAt: '2026-12-25T00:00:00Z',
      updatedAt: '2026-12-25T00:00:00Z',
    };

    const manifest = normalizeMoodMediaManifest(pkg);
    expect(manifest).not.toBeNull();
    expect(manifest!.characterId).toBe('maya');
    expect(manifest!.identityVersion).toBe('pkg-1');
    const happyVideo = manifest!.entries.find((e) => e.mood === 'happy' && e.kind === 'video');
    expect(happyVideo?.url).toBe('https://cdn.example.com/maya/happy-loop.mp4');
    expect(happyVideo?.posterUrl).toBe('https://cdn.example.com/maya/happy.png');
    const amusedGif = manifest!.entries.find((e) => e.mood === 'amused' && e.kind === 'animated_emote');
    expect(amusedGif?.url).toBe('https://cdn.example.com/maya/amused.gif');
  });

  it('normalizes PersonaAvatarConfig.moodToAvatarStateMap and AvatarConfig cleanly', () => {
    const personaAvatar: PersonaAvatarConfig = {
      type: 'animated_image',
      sourceUrl: 'https://cdn.example.com/p/neutral.webp',
      moodToAvatarStateMap: {
        curious: { sourceUrl: 'https://cdn.example.com/p/curious.mp4' },
        bad: { sourceUrl: 'javascript:alert(1)' },
      },
    };
    const manifest = normalizeMoodMediaManifest(personaAvatar, 'persona-1');
    expect(manifest?.entries.some((e) => e.mood === 'curious' && e.kind === 'video')).toBe(true);
    expect(manifest?.entries.some((e) => e.mood === 'bad')).toBe(false);

    const avatarCfg: AvatarConfig = {
      enabled: true,
      runtimeMode: 'video_loop',
      anchors: { neutralPortrait: 'https://cdn.example.com/a/neutral.png' },
    };
    const cfgManifest = normalizeMoodMediaManifest(avatarCfg, 'agent-a');
    expect(cfgManifest?.neutralAsset.url).toBe('https://cdn.example.com/a/neutral.png');
  });

  it('resolves exact mood video by default, falls back to image on preferStatic or excludeUrls, and skips failed assets', () => {
    const manifest = makeManifest();

    const videoHit = resolveMoodMedia(manifest, { mood: 'skeptical' });
    expect(videoHit.matchReason).toBe('exact_mood');
    expect(videoHit.asset?.kind).toBe('video');
    expect(videoHit.asset?.url).toBe('https://cdn.example.com/sabrina/skeptical.mp4');
    expect(videoHit.fallbackChain.map((a) => a.url)).toContain('https://cdn.example.com/sabrina/skeptical.webp');

    const staticHit = resolveMoodMedia(manifest, { mood: 'skeptical' }, { preferStatic: true });
    expect(staticHit.matchReason).toBe('exact_mood');
    expect(staticHit.asset?.kind).toBe('image');
    expect(staticHit.asset?.url).toBe('https://cdn.example.com/sabrina/skeptical.webp');

    const excludedHit = resolveMoodMedia(
      manifest,
      { mood: 'skeptical' },
      { excludeUrls: new Set(['https://cdn.example.com/sabrina/skeptical.mp4']) },
    );
    expect(excludedHit.asset?.url).toBe('https://cdn.example.com/sabrina/skeptical.webp');

    // Alias 'smug' -> 'amused'
    const aliasHit = resolveMoodMedia(manifest, { mood: 'smug' });
    expect(aliasHit.matchReason).toBe('exact_mood');
    expect(aliasHit.resolvedMood).toBe('amused');

    // Failed 'shocked' asset is never returned
    const shockedHit = resolveMoodMedia(manifest, { mood: 'shocked' }, { padThreshold: 0.2 });
    expect(shockedHit.asset?.url).toBe(manifest.neutralAsset.url);
    expect(shockedHit.matchReason).toBe('neutral_fallback');
    expect(shockedHit.missingRequestedMood).toBe(true);
  });

  it('uses intensity ranking for equal-distance PAD matches and respects neutral fallback eligibility', () => {
    const manifest: MoodMediaManifest = {
      characterId: 'pad-intensity',
      version: 1,
      neutralAsset: {
        id: 'neutral',
        kind: 'image',
        mood: 'neutral',
        url: 'https://cdn.example.com/p/neutral.webp',
      },
      entries: [
        {
          id: 'a-intense',
          kind: 'image',
          mood: 'angry',
          url: 'https://cdn.example.com/p/angry-intense.webp',
          intensityRange: [0.6, 1],
        },
        {
          id: 'z-mild',
          kind: 'image',
          mood: 'angry',
          url: 'https://cdn.example.com/p/angry-mild.webp',
          intensityRange: [0, 0.4],
        },
      ],
    };

    const mild = resolveMoodMedia(manifest, {
      pad: { pleasure: -0.74, arousal: 0.78, dominance: 0.62 },
      intensity: 0.2,
    });
    expect(mild.matchReason).toBe('nearest_pad');
    expect(mild.asset?.id).toBe('z-mild');

    // Excluding neutral URL on an unknown mood never returns the excluded neutral URL
    const excludedNeutral = resolveMoodMedia(
      manifest,
      { mood: 'custom-unmapped' },
      { excludeUrls: new Set(['https://cdn.example.com/p/neutral.webp']) },
    );
    expect(excludedNeutral.asset?.url).not.toBe('https://cdn.example.com/p/neutral.webp');
    expect(excludedNeutral.fallbackChain.map((a) => a.url)).not.toContain(
      'https://cdn.example.com/p/neutral.webp',
    );

    // When every asset is excluded or failed, returns explicit unavailable state
    const unavailable = resolveMoodMedia(
      {
        ...manifest,
        neutralAsset: { ...manifest.neutralAsset, status: 'failed' },
        entries: manifest.entries.map((e) => ({ ...e, status: 'failed' as const })),
      },
      { mood: 'custom-unmapped' },
    );
    expect(unavailable.matchReason).toBe('unavailable');
    expect(unavailable.asset).toBeNull();
    expect(unavailable.fallbackChain).toEqual([]);
  });

  it('resolves nearest PAD neighbor and applies minDwellMs + hysteresisMargin to prevent flicker', () => {
    const manifest = makeManifest();

    // Near amused PAD (0.58, 0.25, 0.32)
    const first = resolveMoodMedia(manifest, {
      pad: { pleasure: 0.52, arousal: 0.2, dominance: 0.28 },
    });
    expect(first.matchReason).toBe('nearest_pad');
    expect(first.resolvedMood).toBe('amused');

    // Inside minDwellMs window: hold previousAsset even if PAD drifted slightly
    const heldByDwell = resolveMoodMedia(
      manifest,
      { pad: { pleasure: -0.2, arousal: 0.2, dominance: 0.35 } },
      { previousAsset: first.asset, elapsedSinceSwitchMs: 400, minDwellMs: 1200 },
    );
    expect(heldByDwell.matchReason).toBe('hysteresis_hold');
    expect(heldByDwell.asset?.url).toBe(first.asset?.url);

    // Past minDwellMs, small PAD nudge near midpoint held by hysteresisMargin
    const heldByMargin = resolveMoodMedia(
      manifest,
      { pad: { pleasure: 0.16, arousal: 0.23, dominance: 0.35 } },
      {
        previousAsset: first.asset,
        elapsedSinceSwitchMs: 3000,
        minDwellMs: 1200,
        hysteresisMargin: 0.25,
      },
    );
    expect(heldByMargin.matchReason).toBe('hysteresis_hold');
    expect(heldByMargin.asset?.url).toBe(first.asset?.url);

    // Strong move past dwell + hysteresis switches cleanly to skeptical
    const switched = resolveMoodMedia(
      manifest,
      { pad: { pleasure: -0.25, arousal: 0.25, dominance: 0.4 } },
      {
        previousAsset: first.asset,
        elapsedSinceSwitchMs: 3000,
        minDwellMs: 1200,
        hysteresisMargin: 0.12,
      },
    );
    expect(switched.matchReason).toBe('nearest_pad');
    expect(switched.resolvedMood).toBe('skeptical');
  });

  it('derives live non-zero stress, anger, intensity, and emotion from PAD coordinates', () => {
    const neutral = padToAvatarMoodMetrics({ pleasure: 0, arousal: 0, dominance: 0 });
    expect(neutral.emotion).toBe('neutral');
    expect(neutral.intensity).toBe(0);
    expect(neutral.stress).toBe(0);
    expect(neutral.anger).toBe(0);

    const angry = padToAvatarMoodMetrics({ pleasure: -0.8, arousal: 0.85, dominance: 0.7 });
    expect(angry.emotion).toBe('angry');
    expect(angry.intensity).toBeGreaterThan(0.7);
    expect(angry.stress).toBeGreaterThan(0.5);
    expect(angry.anger).toBeGreaterThan(0.7);
  });

  it('exports a static, privacy-safe inspection catalog with image/video coverage metrics', () => {
    const manifest = makeManifest();
    const catalog = inspectMoodMediaCatalog(manifest);

    expect(catalog.characterId).toBe('anchor-sabrina');
    expect(catalog.totalCanonicalMoods).toBe(CANONICAL_AVATAR_MOODS.length);
    expect(catalog.failedCount).toBe(1);
    const skepticalSlot = catalog.slots.find((s) => s.mood === 'skeptical');
    expect(skepticalSlot?.hasImage).toBe(true);
    expect(skepticalSlot?.hasVideo).toBe(true);
    expect(skepticalSlot?.videos).toHaveLength(1);
    expect(skepticalSlot?.images).toHaveLength(1);
    expect(catalog.missingMoods).toContain('shocked');
    expect(catalog.missingMoods).not.toContain('neutral');
  });
});
