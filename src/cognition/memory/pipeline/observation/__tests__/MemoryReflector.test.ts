import { describe, it, expect, vi } from 'vitest';
import { MemoryReflector } from '../MemoryReflector.js';
import type { ObservationNote } from '../MemoryObserver.js';

describe('MemoryReflector', () => {
  const defaultTraits = {
    honesty: 0.5,
    emotionality: 0.8,
    extraversion: 0.5,
    agreeableness: 0.5,
    conscientiousness: 0.5,
    openness: 0.5,
  };

  function makeNote(overrides: Partial<ObservationNote> = {}): ObservationNote {
    return {
      id: `obs_${Date.now()}_${Math.random()}`,
      type: 'emotional',
      content: 'User shared they are feeling vulnerable about their job situation',
      importance: 0.8,
      entities: ['user'],
      timestamp: Date.now(),
      ...overrides,
    };
  }

  it('produces relational traces from emotional/trust signals', async () => {
    const llmResponse = JSON.stringify({
      reasoning: 'User shared vulnerability about job — relational trust signal',
      type: 'relational',
      scope: 'user',
      scopeId: '',
      content: 'User shared vulnerability about job insecurity — trust-building moment',
      entities: ['user'],
      tags: ['trust', 'vulnerability'],
      confidence: 0.85,
      sourceType: 'reflection',
      supersedes: [],
      consumedNotes: ['note-1'],
    });

    const llmInvoker = vi.fn().mockResolvedValue(llmResponse);
    const reflector = new MemoryReflector(defaultTraits, {
      activationThresholdTokens: 1,
      llmInvoker,
    });

    const notes = [makeNote({ id: 'note-1' })];
    const result = await reflector.addNotes(notes);

    expect(result).not.toBeNull();
    expect(result!.traces.length).toBeGreaterThanOrEqual(1);
    expect(result!.traces[0].type).toBe('relational');
  });

  it('includes chain-of-thought reasoning in the prompt', async () => {
    const llmInvoker = vi.fn().mockResolvedValue('');
    const reflector = new MemoryReflector(defaultTraits, {
      activationThresholdTokens: 1,
      llmInvoker,
    });

    await reflector.addNotes([makeNote()]);

    const systemPrompt = llmInvoker.mock.calls[0][0] as string;
    expect(systemPrompt).toContain('<thinking>');
    expect(systemPrompt).toContain('RELATIONSHIP SIGNALS');
    expect(systemPrompt).toContain('relational');
  });

  it('includes personality-biased relational sensitivity for high emotionality', async () => {
    const llmInvoker = vi.fn().mockResolvedValue('');
    const highEmotionality = { ...defaultTraits, emotionality: 0.9 };
    const reflector = new MemoryReflector(highEmotionality, {
      activationThresholdTokens: 1,
      llmInvoker,
    });

    await reflector.addNotes([makeNote()]);

    const systemPrompt = llmInvoker.mock.calls[0][0] as string;
    expect(systemPrompt).toContain('emotional subtleties');
  });

  it('includes personality-biased social dynamics for high extraversion', async () => {
    const llmInvoker = vi.fn().mockResolvedValue('');
    const highExtraversion = { ...defaultTraits, extraversion: 0.9 };
    const reflector = new MemoryReflector(highExtraversion, {
      activationThresholdTokens: 1,
      llmInvoker,
    });

    await reflector.addNotes([makeNote()]);

    const systemPrompt = llmInvoker.mock.calls[0][0] as string;
    expect(systemPrompt).toContain('social dynamics');
  });

  it('strips <thinking> blocks from LLM response when parsing traces', async () => {
    const llmResponse = [
      '<thinking>User revealed a fact about being an engineer.</thinking>',
      '{"type":"semantic","scope":"user","scopeId":"","content":"User is an engineer","entities":[],"tags":[],"confidence":0.9,"sourceType":"reflection","supersedes":[],"consumedNotes":["n1"]}',
    ].join('\n');

    const llmInvoker = vi.fn().mockResolvedValue(llmResponse);
    const reflector = new MemoryReflector(defaultTraits, {
      activationThresholdTokens: 1,
      llmInvoker,
    });

    const result = await reflector.addNotes([makeNote({ id: 'n1' })]);
    expect(result!.traces.length).toBe(1);
    expect(result!.traces[0].content).toBe('User is an engineer');
    // Thinking block should not appear as a trace
    expect(result!.traces.every(t => !t.content.includes('<thinking>'))).toBe(true);
  });

  it('preserves reasoning field on trace output for devtools', async () => {
    const llmResponse = '{"reasoning":"test reason","type":"semantic","scope":"user","scopeId":"","content":"A fact","entities":[],"tags":[],"confidence":0.9,"sourceType":"reflection","supersedes":[],"consumedNotes":["n1"]}';

    const llmInvoker = vi.fn().mockResolvedValue(llmResponse);
    const reflector = new MemoryReflector(defaultTraits, {
      activationThresholdTokens: 1,
      llmInvoker,
    });

    const result = await reflector.addNotes([makeNote({ id: 'n1' })]);
    expect((result!.traces[0] as any).reasoning).toBe('test reason');
  });

  it('partitions pending notes by verified owner so interleaved scopes never leak into each other', async () => {
    const llmInvoker = vi.fn().mockImplementation(async (_sys: string, userPrompt: string) => {
      if (userPrompt.includes('Alice lives in Kyoto')) {
        return JSON.stringify({
          type: 'semantic',
          scope: 'user',
          scopeId: 'hallucinated-id',
          content: 'Alice lives in Kyoto',
          entities: ['Kyoto'],
          tags: [],
          confidence: 0.9,
          sourceType: 'reflection',
          supersedes: [],
          consumedNotes: ['alice-1'],
        });
      }
      return JSON.stringify({
        type: 'semantic',
        scope: 'user',
        scopeId: 'hallucinated-id',
        content: 'Bob works in Zurich',
        entities: ['Zurich'],
        tags: [],
        confidence: 0.9,
        sourceType: 'reflection',
        supersedes: [],
        consumedNotes: ['bob-1', 'bob-2'],
      });
    });

    const reflector = new MemoryReflector(defaultTraits, {
      activationThresholdNotes: 2,
      activationThresholdTokens: 100_000,
      llmInvoker,
    });

    // Alice adds 1 note (below threshold 2) -> stays pending
    const aliceFirst = await reflector.addNotes(
      [makeNote({ id: 'alice-1', content: 'Alice lives in Kyoto' })],
      { scope: 'user', scopeId: 'user-alice' },
    );
    expect(aliceFirst).toBeNull();
    expect(reflector.getPendingNoteCount()).toBe(1);

    // Bob adds 2 notes (reaches threshold 2 for Bob ONLY) -> reflects ONLY Bob's partition under user-bob
    const bobResult = await reflector.addNotes(
      [
        makeNote({ id: 'bob-1', content: 'Bob works in Zurich' }),
        makeNote({ id: 'bob-2', content: 'Bob prefers Rust' }),
      ],
      { scope: 'user', scopeId: 'user-bob' },
    );
    expect(bobResult).not.toBeNull();
    expect(bobResult!.traces).toHaveLength(1);
    expect(bobResult!.traces[0].content).toBe('Bob works in Zurich');
    expect(bobResult!.traces[0].scope).toBe('user');
    expect(bobResult!.traces[0].scopeId).toBe('user-bob');
    // Alice's pending note is untouched!
    expect(reflector.getPendingNoteCount()).toBe(1);

    // Forced reflect() now reflects Alice's remaining partition under user-alice
    const flushed = await reflector.reflect();
    expect(flushed.traces).toHaveLength(1);
    expect(flushed.traces[0].content).toBe('Alice lives in Kyoto');
    expect(flushed.traces[0].scope).toBe('user');
    expect(flushed.traces[0].scopeId).toBe('user-alice');
    expect(reflector.getPendingNoteCount()).toBe(0);

    // If the LLM explicitly claims only foreign note IDs outside the bucket, unmentioned bucket notes stay pending
    const foreignClaimInvoker = vi.fn().mockResolvedValue(
      JSON.stringify({
        type: 'semantic',
        scope: 'user',
        scopeId: 'user-bob',
        content: 'Partial summary',
        entities: [],
        tags: [],
        confidence: 0.8,
        sourceType: 'reflection',
        supersedes: [],
        consumedNotes: ['alice-foreign'],
      }),
    );
    const foreignReflector = new MemoryReflector(defaultTraits, {
      activationThresholdNotes: 2,
      activationThresholdTokens: 100_000,
      llmInvoker: foreignClaimInvoker,
    });
    await foreignReflector.addNotes(
      [makeNote({ id: 'b-keep-1' }), makeNote({ id: 'b-keep-2' })],
      { scope: 'user', scopeId: 'user-bob' },
    );
    expect(foreignReflector.getPendingNoteCount()).toBe(2);
  });
});
