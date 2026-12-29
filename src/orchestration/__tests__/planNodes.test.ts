/**
 * @file planNodes.test.ts
 * What a step a model wrote becomes: each kind gets the config its executor reads, built from the fields of the node when
 * the model wrote no config, with a default where it left a field out. The tool rules are covered through the planner in
 * `MissionPlanner.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { buildExecutorConfig, clampComplexity, normalizeEdge, normalizeNode } from '../planning/planNodes.js';
import { END, START } from '../ir/types.js';

describe('buildExecutorConfig()', () => {
  it.each([
    ['gmi', { instructions: 'Write.', maxInternalIterations: 3, parallelTools: true, temperature: 0.2, maxTokens: 50 },
      { type: 'gmi', instructions: 'Write.', maxInternalIterations: 3, parallelTools: true, temperature: 0.2, maxTokens: 50 }],
    ['gmi', { role: 'Writer' }, { type: 'gmi', instructions: 'Writer' }],
    ['gmi', {}, { type: 'gmi', instructions: 'Execute step' }],
    ['extension', { extensionId: 'maps', method: 'route' }, { type: 'extension', extensionId: 'maps', method: 'route' }],
    ['extension', {}, { type: 'extension', extensionId: 'extension', method: 'run' }],
    ['human', { prompt: 'Approve?' }, { type: 'human', prompt: 'Approve?' }],
    ['human', {}, { type: 'human', prompt: 'Review step' }],
    ['guardrail', { guardrailIds: ['pii', 7], onViolation: 'reroute', rerouteTarget: 'fix' }, { type: 'guardrail', guardrailIds: ['pii'], onViolation: 'reroute', rerouteTarget: 'fix' }],
    ['guardrail', { onViolation: 'explode' }, { type: 'guardrail', guardrailIds: [], onViolation: 'block' }],
    ['router', { condition: "'left'" }, { type: 'router', condition: { type: 'expression', expr: "'left'" } }],
    ['router', {}, { type: 'router', condition: { type: 'expression', expr: `'${END}'` } }],
    ['subgraph', { graphId: 'billing', inputMapping: { a: 'b' }, outputMapping: { c: 'd' } }, { type: 'subgraph', graphId: 'billing', inputMapping: { a: 'b' }, outputMapping: { c: 'd' } }],
    ['subgraph', {}, { type: 'subgraph', graphId: 'step' }],
    ['voice', { voiceConfig: { mode: 'listen-only' } }, { type: 'voice', voiceConfig: { mode: 'listen-only' } }],
    ['voice', {}, { type: 'voice', voiceConfig: { mode: 'conversation' } }],
    // A kind the runtime has no executor for is work for a model.
    ['summariser', { instructions: 'Sum up.' }, { type: 'gmi', instructions: 'Sum up.' }],
  ])('builds a %s step from %j', (type, fields, config) => {
    expect(buildExecutorConfig({ type, ...fields }, 'step')).toEqual(config);
  });

  it('takes a config as the model wrote it when it names its kind', () => {
    const executorConfig = { type: 'human', prompt: 'Approve?', extra: true };

    expect(buildExecutorConfig({ type: 'human', prompt: 'Not this one', executorConfig }, 'step')).toEqual(executorConfig);
  });
});

describe('normalizeNode()', () => {
  it('fills what the model left out, and gives a node with no id one of its own', () => {
    const node = normalizeNode({});

    expect(node).toMatchObject({ type: 'gmi', executionMode: 'single_turn', effectClass: 'read', checkpoint: 'after' });
    expect(node.id).toMatch(/^node_\d+_/);
    expect(normalizeNode({ id: 7 }).id).toBe('7');
  });

  it('reads a checkpoint written as a boolean, and keeps the policies that are objects', () => {
    expect(normalizeNode({ id: 'a', checkpoint: false }).checkpoint).toBe('none');
    expect(normalizeNode({ id: 'a', checkpoint: 'before' }).checkpoint).toBe('before');

    const policies = {
      llm: { providerId: 'openai', model: 'm' }, timeout: 5, retryPolicy: { maxAttempts: 2 }, inputSchema: {}, outputSchema: {},
      memoryPolicy: { a: 1 }, discoveryPolicy: { b: 1 }, personaPolicy: { c: 1 }, guardrailPolicy: { d: 1 },
    };
    expect(normalizeNode({ id: 'a', ...policies })).toMatchObject(policies);
    expect(normalizeNode({ id: 'a', memoryPolicy: 'all', timeout: 'soon' })).not.toHaveProperty('memoryPolicy');
  });
});

describe('normalizeEdge()', () => {
  it('runs from the start to the end unless the model says otherwise', () => {
    expect(normalizeEdge({}, 'edge_0')).toEqual({ id: 'edge_0', source: START, target: END, type: 'static' });
  });

  it('keeps what each kind of edge is followed by', () => {
    const edge = {
      id: 'e', source: 'a', target: 'b', type: 'discovery', discoveryQuery: 'maps', discoveryKind: 'tool', discoveryFallback: 'c',
      personalityCondition: { trait: 'openness', threshold: 0.5, above: 'x', below: 'y' }, guardrailPolicy: { output: ['pii'] },
    };

    expect(normalizeEdge(edge, 'unused')).toEqual(edge);
  });
});

describe('clampComplexity()', () => {
  it.each([[0.4, 0.4], [-1, 0], [7, 1], [Number.NaN, undefined], [undefined, undefined]])('reads %s as %s', (given, read) => {
    expect(clampComplexity(given)).toBe(read);
  });
});
