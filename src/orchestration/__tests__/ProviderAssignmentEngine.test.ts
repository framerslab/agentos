import { describe, it, expect } from 'vitest';
import { ProviderAssignmentEngine } from '../planning/ProviderAssignmentEngine.js';
import type { GraphNode } from '../ir/types.js';

function makeGmiNode(id: string, complexity: number): GraphNode & { complexity: number } {
  return {
    id,
    type: 'gmi',
    executorConfig: { type: 'gmi' as const, instructions: `Do ${id}` },
    executionMode: 'single_turn',
    effectClass: 'read',
    checkpoint: 'after',
    complexity,
  };
}

describe('ProviderAssignmentEngine', () => {
  describe('cheapest strategy', () => {
    it('assigns cheapest models to all nodes, rotating across available providers', () => {
      const engine = new ProviderAssignmentEngine(['openai', 'anthropic']);
      const nodes = [makeGmiNode('researcher', 0.8), makeGmiNode('summarizer', 0.2)];
      const assignments = engine.assign(nodes, { strategy: 'cheapest' });

      expect(assignments).toHaveLength(2);
      expect(assignments[0]).toMatchObject({
        provider: 'openai',
        model: 'gpt-6-luna',
      });
      expect(assignments[1]).toMatchObject({
        provider: 'anthropic',
        model: 'claude-haiku-5-5',
      });
    });
  });

  describe('best strategy', () => {
    it('assigns top models to all nodes', () => {
      const engine = new ProviderAssignmentEngine(['openai']);
      const nodes = [makeGmiNode('researcher', 0.8)];
      const assignments = engine.assign(nodes, { strategy: 'best' });

      expect(assignments[0]!.model).toBe('gpt-6.3-astra');
    });

    it('prefers stronger providers when multiple are available', () => {
      const engine = new ProviderAssignmentEngine(['openai', 'anthropic']);
      const nodes = [makeGmiNode('researcher', 0.8)];
      const assignments = engine.assign(nodes, { strategy: 'best' });

      expect(assignments[0]!.provider).toBe('anthropic');
      expect(assignments[0]!.model).toBe('claude-sonnet-5-5');
    });
  });

  describe('balanced strategy', () => {
    it('assigns by complexity — cheap for low, standard for high', () => {
      const engine = new ProviderAssignmentEngine(['openai']);
      const nodes = [makeGmiNode('hard', 0.9), makeGmiNode('easy', 0.1)];
      const assignments = engine.assign(nodes, { strategy: 'balanced' });

      const hard = assignments.find((a) => a.nodeId === 'hard')!;
      const easy = assignments.find((a) => a.nodeId === 'easy')!;
      expect(hard.model).toBe('gpt-6.3-astra');
      expect(easy.model).toBe('gpt-6-luna');
    });

    it('uses 0.3 as the complexity threshold', () => {
      const engine = new ProviderAssignmentEngine(['openai']);
      const borderLow = makeGmiNode('border_low', 0.29);
      const borderHigh = makeGmiNode('border_high', 0.31);
      const assignments = engine.assign([borderLow, borderHigh], { strategy: 'balanced' });

      expect(assignments.find((a) => a.nodeId === 'border_low')!.model).toBe('gpt-6-luna');
      expect(assignments.find((a) => a.nodeId === 'border_high')!.model).toBe('gpt-6.3-astra');
    });
  });

  describe('explicit strategy', () => {
    it('respects per-node assignments', () => {
      const engine = new ProviderAssignmentEngine(['openai', 'anthropic']);
      const nodes = [makeGmiNode('writer', 0.5)];
      const assignments = engine.assign(nodes, {
        strategy: 'explicit',
        assignments: { writer: { provider: 'anthropic', model: 'claude-sonnet-4-20250514' } },
      });

      expect(assignments[0]!.provider).toBe('anthropic');
      expect(assignments[0]!.model).toBe('claude-sonnet-4-20250514');
    });

    it('uses _default for unmatched nodes', () => {
      const engine = new ProviderAssignmentEngine(['openai', 'anthropic']);
      const nodes = [makeGmiNode('random', 0.5)];
      const assignments = engine.assign(nodes, {
        strategy: 'explicit',
        assignments: { _default: { provider: 'anthropic' } },
      });

      expect(assignments[0]!.provider).toBe('anthropic');
    });

    it('falls back to balanced for completely unmatched nodes', () => {
      const engine = new ProviderAssignmentEngine(['openai']);
      const nodes = [makeGmiNode('orphan', 0.5)];
      const assignments = engine.assign(nodes, {
        strategy: 'explicit',
        assignments: { writer: { provider: 'anthropic' } },
      });

      // Should get balanced fallback (openai, standard model)
      expect(assignments[0]!.provider).toBe('openai');
    });
  });

  describe('mixed strategy', () => {
    it('uses explicit for matched nodes, fallback for others', () => {
      const engine = new ProviderAssignmentEngine(['openai', 'anthropic']);
      const nodes = [makeGmiNode('writer', 0.5), makeGmiNode('helper', 0.1)];
      const assignments = engine.assign(nodes, {
        strategy: 'mixed',
        assignments: { writer: { provider: 'anthropic' } },
        fallback: 'cheapest',
      });

      const writer = assignments.find((a) => a.nodeId === 'writer')!;
      const helper = assignments.find((a) => a.nodeId === 'helper')!;
      expect(writer.provider).toBe('anthropic');
      expect(helper.model).toBe('gpt-6-luna'); // cheapest fallback
    });

    it('applies _default before falling back to the named strategy', () => {
      const engine = new ProviderAssignmentEngine(['openai', 'anthropic']);
      const nodes = [makeGmiNode('helper', 0.1)];
      const assignments = engine.assign(nodes, {
        strategy: 'mixed',
        assignments: { _default: { provider: 'anthropic', model: 'claude-haiku-4-5-20251001' } },
        fallback: 'cheapest',
      });

      expect(assignments[0]).toMatchObject({
        provider: 'anthropic',
        model: 'claude-haiku-4-5-20251001',
      });
    });
  });

  describe('MiniMax beside another provider', () => {
    // Each case's two nodes fall in one rotation bucket (balanced splits by complexity), so a provider that is in
    // the bucket's preference list takes one of them.
    const cases: Array<['best' | 'cheapest' | 'balanced', number]> = [
      ['best', 0.5],
      ['cheapest', 0.5],
      ['balanced', 0.1],
      ['balanced', 0.5],
      ['balanced', 0.9],
    ];
    it.each(cases)('puts MiniMax in the %s rotation (complexity %s)', (strategy, complexity) => {
      const engine = new ProviderAssignmentEngine(['minimax', 'openai']);
      const nodes = [makeGmiNode('first', complexity), makeGmiNode('second', complexity)];
      const assignments = engine.assign(nodes, { strategy });

      expect(assignments.map((assignment) => assignment.provider).sort()).toEqual(['minimax', 'openai']);
      expect(assignments.find((assignment) => assignment.provider === 'minimax')?.model).toBe('MiniMax-M3.1-Flash');
    });
  });

  describe('a provider that comes last in the orders', () => {
    it.each([
      ['requesty', 'openai/gpt-6.2-sol', 'openai/gpt-6-luna'],
      ['opper', 'gpt-6.2-sol', 'gpt-6-luna'],
      ['claude-code-cli', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
      ['gemini-cli', 'gemini-3.5-flash', 'gemini-3.5-flash-lite'],
      ['voight', 'z-ai/glm-5.4', 'qwen/qwen4-35b-a3b'],
    ])('%s runs on its own models, alone and beside another provider', (provider, strong, cheap) => {
      const nodes = [makeGmiNode('first', 0.5), makeGmiNode('second', 0.5)];
      for (const [strategy, model] of [['best', strong], ['cheapest', cheap]] as const) {
        expect(new ProviderAssignmentEngine([provider]).assign([nodes[0]!], { strategy })[0]).toMatchObject({ provider, model });

        const beside = new ProviderAssignmentEngine([provider, 'openai']).assign(nodes, { strategy });
        expect(beside.map((assignment) => assignment.provider)).toEqual(['openai', provider]);
        expect(beside[1]!.model).toBe(model);
      }
    });
  });

  describe('the first choice of a step', () => {
    // Each pair: a provider the orders learned later, and one a step ran on before.
    it.each([
      ['requesty', 'minimax'],
      ['opper', 'ollama'],
      ['claude-code-cli', 'ollama'],
      ['gemini-cli', 'minimax'],
      ['voight', 'gemini-cli'],
    ])('is not moved by %s: a step beside %s stays there', (learned, before) => {
      for (const strategy of ['best', 'cheapest', 'balanced'] as const) {
        for (const complexity of [0.1, 0.5, 0.9]) {
          const [assignment] = new ProviderAssignmentEngine([learned, before]).assign([makeGmiNode('only', complexity)], { strategy });
          expect(assignment!.provider, `${strategy} at ${complexity}`).toBe(before);
        }
      }
    });
  });

  describe('availability check', () => {
    it('reports missing providers', () => {
      const engine = new ProviderAssignmentEngine(['openai']);
      const result = engine.checkAvailability([
        { nodeId: 'a', provider: 'openai', model: 'gpt-4o', complexity: 0.5, reason: '' },
        { nodeId: 'b', provider: 'anthropic', model: 'claude', complexity: 0.5, reason: '' },
      ]);

      expect(result.available).toBe(false);
      expect(result.missing).toContain('anthropic');
    });

    it('passes when all providers are available', () => {
      const engine = new ProviderAssignmentEngine(['openai', 'anthropic']);
      const result = engine.checkAvailability([
        { nodeId: 'a', provider: 'openai', model: 'gpt-4o', complexity: 0.5, reason: '' },
        { nodeId: 'b', provider: 'anthropic', model: 'claude', complexity: 0.5, reason: '' },
      ]);

      expect(result.available).toBe(true);
      expect(result.missing).toHaveLength(0);
    });
  });
});
