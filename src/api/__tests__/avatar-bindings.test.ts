import { describe, it, expect } from 'vitest';
import { agent } from '../agent';

describe('Agent avatar bindings', () => {
  it('getAvatarBindings returns empty object when no avatar configured', () => {
    const a = agent({ instructions: 'test' });
    const bindings = a.getAvatarBindings();
    expect(bindings).toEqual({});
    a.close();
  });

  it('getAvatarBindings returns default bindings when avatar enabled', () => {
    const a = agent({
      instructions: 'test',
      avatar: {
        enabled: true,
        runtimeMode: 'static_portrait',
        anchors: { neutralPortrait: 'https://example.com/face.png' },
      },
    });
    const bindings = a.getAvatarBindings();
    expect(bindings.speaking).toBe(false);
    expect(bindings.emotion).toBe('neutral');
    expect(bindings.intensity).toBe(0);
    expect(bindings.trust).toBe(0);
    a.close();
  });

  it('setAvatarBindingOverrides merges with auto-populated bindings', () => {
    const a = agent({
      instructions: 'test',
      avatar: {
        enabled: true,
        runtimeMode: 'static_portrait',
        anchors: { neutralPortrait: 'https://example.com/face.png' },
      },
    });
    a.setAvatarBindingOverrides({ healthBand: 'high', combatMode: true });
    const bindings = a.getAvatarBindings();
    expect(bindings.speaking).toBe(false);
    expect((bindings as any).healthBand).toBe('high');
    expect((bindings as any).combatMode).toBe(true);
    a.close();
  });

  it('setAvatarBindingOverrides overwrites previous overrides', () => {
    const a = agent({
      instructions: 'test',
      avatar: {
        enabled: true,
        runtimeMode: 'rive_rig',
        anchors: { neutralPortrait: 'https://example.com/face.png' },
      },
    });
    a.setAvatarBindingOverrides({ healthBand: 'high' });
    a.setAvatarBindingOverrides({ healthBand: 'low' });
    expect((a.getAvatarBindings() as any).healthBand).toBe('low');
    a.close();
  });

  it('derives live emotion, intensity, stress, anger, and activeMedia from PAD mood state', () => {
    const a = agent({
      instructions: 'test',
      avatar: {
        enabled: true,
        runtimeMode: 'video_loop',
        anchors: { neutralPortrait: 'https://example.com/neutral.webp' },
        moodMedia: {
          characterId: 'host-1',
          version: 1,
          neutralAsset: {
            id: 'host-1:neutral',
            kind: 'image',
            mood: 'neutral',
            url: 'https://example.com/neutral.webp',
          },
          entries: [
            {
              id: 'host-1:angry:vid',
              kind: 'video',
              mood: 'angry',
              url: 'https://example.com/angry.mp4',
              posterUrl: 'https://example.com/angry.webp',
              loop: true,
            },
          ],
        },
      },
    });

    const initial = a.getAvatarBindings();
    expect(initial.emotion).toBe('neutral');
    expect(initial.activeMedia?.asset?.url).toBe('https://example.com/neutral.webp');

    a.setAvatarBindingOverrides({
      pad: { pleasure: -0.78, arousal: 0.82, dominance: 0.65 },
    });
    const angry = a.getAvatarBindings();
    expect(angry.emotion).toBe('angry');
    expect(angry.intensity).toBeGreaterThan(0.7);
    expect(angry.stress).toBeGreaterThan(0.5);
    expect(angry.anger).toBeGreaterThan(0.7);
    expect(angry.activeMedia?.matchReason).toBe('exact_mood');
    expect(angry.activeMedia?.asset?.url).toBe('https://example.com/angry.mp4');

    a.setAvatarBindingOverrides({
      pad: { valence: -0.78, arousal: 0.82, dominance: 0.65 },
    });
    const angryViaValence = a.getAvatarBindings();
    expect(angryViaValence.emotion).toBe('angry');
    expect(angryViaValence.anger).toBeCloseTo(angry.anger ?? 0, 5);
    expect(angryViaValence.activeMedia?.asset?.url).toBe('https://example.com/angry.mp4');
    a.close();
  });
});
