import { describe, it, expect, vi } from 'vitest';
import { AgentMemory } from '../AgentMemory.js';
import { normalizeAffectState, type AffectState } from '../index.js';

/**
 * Build an initialized AgentMemory around a manager spy so we can assert the
 * exact call shape AgentMemory forwards.
 */
function cognitiveMemoryWithManagerSpy() {
  const manager = {
    observe: vi.fn().mockResolvedValue(null),
    retrieve: vi.fn().mockResolvedValue({ retrieved: [], partiallyRetrieved: [], diagnostics: {} }),
    assembleForPrompt: vi.fn().mockResolvedValue({ contextText: '', retrievedTraces: [] }),
    encode: vi.fn().mockResolvedValue({ id: 'x' }),
  };
  const mem = AgentMemory.wrap(manager as never);
  return { mem, manager };
}

describe('AgentMemory.observe mood args', () => {
  it('omitted args → NEUTRAL mood + no contentSentiment (byte-identical)', async () => {
    const { mem, manager } = cognitiveMemoryWithManagerSpy();
    await mem.observe('user', 'hi');
    expect(manager.observe).toHaveBeenCalledWith('user', 'hi', { valence: 0, arousal: 0, dominance: 0 }, { contentSentiment: undefined });
  });

  it('supplied args pass through verbatim', async () => {
    const { mem, manager } = cognitiveMemoryWithManagerSpy();
    await mem.observe('user', 'hi', { currentMood: { valence: 0.6, arousal: 0.4, dominance: 0.1 }, contentSentiment: 0.7 });
    expect(manager.observe).toHaveBeenCalledWith('user', 'hi', { valence: 0.6, arousal: 0.4, dominance: 0.1 }, { contentSentiment: 0.7 });
  });
});

describe('AgentMemory.recall mood arg', () => {
  it('omitted → NEUTRAL passed to manager.retrieve', async () => {
    const { mem, manager } = cognitiveMemoryWithManagerSpy();
    await mem.recall('q');
    expect(manager.retrieve).toHaveBeenCalledWith('q', { valence: 0, arousal: 0, dominance: 0 }, expect.any(Object));
  });
  it('supplied currentMood passes through', async () => {
    const { mem, manager } = cognitiveMemoryWithManagerSpy();
    await mem.recall('q', { currentMood: { valence: -0.5, arousal: 0.3, dominance: 0 } });
    expect(manager.retrieve).toHaveBeenCalledWith('q', { valence: -0.5, arousal: 0.3, dominance: 0 }, expect.any(Object));
  });
});

describe('AgentMemory.getContext mood arg', () => {
  it('omitted → NEUTRAL passed to assembleForPrompt', async () => {
    const { mem, manager } = cognitiveMemoryWithManagerSpy();
    await mem.getContext('q', { tokenBudget: 1000 });
    expect(manager.assembleForPrompt).toHaveBeenCalledWith('q', 1000, { valence: 0, arousal: 0, dominance: 0 }, { maxTierRank: undefined });
  });
  it('supplied currentMood passes through; default budget 2000 preserved', async () => {
    const { mem, manager } = cognitiveMemoryWithManagerSpy();
    await mem.getContext('q', { currentMood: { valence: 0.4, arousal: 0.2, dominance: 0 } });
    expect(manager.assembleForPrompt).toHaveBeenCalledWith('q', 2000, { valence: 0.4, arousal: 0.2, dominance: 0 }, { maxTierRank: undefined });
  });
});

describe('AgentMemory.remember mood arg', () => {
  it('omitted → NEUTRAL + gmiMood "neutral" + importance forwarded independently of contentSentiment', async () => {
    const { mem, manager } = cognitiveMemoryWithManagerSpy();
    await mem.remember('content', { importance: 0.5 });
    expect(manager.encode).toHaveBeenCalledWith(
      'content',
      { valence: 0, arousal: 0, dominance: 0 },
      'neutral',
      expect.objectContaining({ importance: 0.5, contentSentiment: undefined }),
    );
  });
  it('supplied currentMood + contentSentiment override', async () => {
    const { mem, manager } = cognitiveMemoryWithManagerSpy();
    await mem.remember('content', { importance: 0.5, currentMood: { valence: 0.3, arousal: 0.1, dominance: 0 }, contentSentiment: -0.2 });
    expect(manager.encode).toHaveBeenCalledWith('content', { valence: 0.3, arousal: 0.1, dominance: 0 }, 'neutral', expect.objectContaining({ importance: 0.5, contentSentiment: -0.2 }));
  });
  it('forceReflection delegates to manager.flushReflection after queuing extracted observer notes', async () => {
    const reflector = { pendingNotes: [] as unknown[] };
    const extractedNote = { id: 'n1', content: 'User prefers Rust', importance: 0.8 };
    const observer = {
      extractNotes: vi.fn().mockResolvedValue([extractedNote]),
      ownerOf: vi.fn().mockReturnValue({ scope: 'user', scopeId: 'u-rust' }),
    };
    const flushReflection = vi.fn().mockResolvedValue({
      encodedTraceIds: ['mt-ref-1'],
      supersededTraceIds: ['mt-old-1'],
      compressionRatio: 0.5,
    });
    const mem = AgentMemory.wrap({
      getObserver: () => observer,
      getReflector: () => reflector,
      flushReflection,
    } as never);
    const outcome = await mem.forceReflection();
    expect(reflector.pendingNotes).toContain(extractedNote);
    expect((extractedNote as { owner?: unknown }).owner).toEqual({
      scope: 'user',
      scopeId: 'u-rust',
    });
    expect(flushReflection).toHaveBeenCalledWith({ valence: 0, arousal: 0, dominance: 0 });
    expect(outcome).toEqual({ traces: 1, superseded: 1 });
  });
});

describe('AffectState & normalizeAffectState', () => {
  it('normalizes canonical AffectState, legacy PADState, pleasure alias, and null/undefined', () => {
    const canonical: AffectState = { valence: 0.4, activation: 0.7, assertiveness: -0.2 };
    expect(normalizeAffectState(canonical)).toEqual({
      valence: 0.4,
      arousal: 0.7,
      dominance: -0.2,
      activation: 0.7,
      assertiveness: -0.2,
    });

    expect(normalizeAffectState({ pleasure: -0.6, arousal: 0.25, dominance: 0.5 })).toEqual({
      valence: -0.6,
      arousal: 0.25,
      dominance: 0.5,
      activation: 0.25,
      assertiveness: 0.5,
    });

    expect(normalizeAffectState(null)).toEqual({
      valence: 0,
      arousal: 0,
      dominance: 0,
      activation: 0,
      assertiveness: 0,
    });
    expect(normalizeAffectState(undefined)).toEqual({
      valence: 0,
      arousal: 0,
      dominance: 0,
      activation: 0,
      assertiveness: 0,
    });
  });

  it('accepts AffectState across observe, recall, getContext, and remember', async () => {
    const { mem, manager } = cognitiveMemoryWithManagerSpy();
    const affect: AffectState = { valence: 0.5, activation: 0.8, assertiveness: 0.3 };

    await mem.observe('user', 'hello', { currentMood: affect });
    expect(manager.observe).toHaveBeenCalledWith(
      'user',
      'hello',
      { valence: 0.5, arousal: 0.8, dominance: 0.3 },
      { contentSentiment: undefined },
    );

    await mem.recall('query', { currentMood: affect });
    expect(manager.retrieve).toHaveBeenCalledWith(
      'query',
      { valence: 0.5, arousal: 0.8, dominance: 0.3 },
      expect.any(Object),
    );

    await mem.getContext('query', { currentMood: affect });
    expect(manager.assembleForPrompt).toHaveBeenCalledWith(
      'query',
      2000,
      { valence: 0.5, arousal: 0.8, dominance: 0.3 },
      { maxTierRank: undefined },
    );

    await mem.remember('fact', { currentMood: affect });
    expect(manager.encode).toHaveBeenCalledWith(
      'fact',
      { valence: 0.5, arousal: 0.8, dominance: 0.3 },
      'neutral',
      expect.any(Object),
    );
  });
});
