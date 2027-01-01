/**
 * @file mission-builder.test.ts
 * @description Unit tests for the mission() API, MissionBuilder, and MissionCompiler.
 *
 * Covers:
 * 1. Builds a mission with goal and returns — compiles without error, exposes toIR and explain.
 * 2. Interpolates goal template — goalTemplate is stored in compiled IR metadata.
 * 3. Supports anchors with phase constraints — anchor nodes appear in compiled IR.
 * 4. Supports policy configuration — guardrailPolicy applied to nodes.
 * 5. Throws when input schema is missing.
 * 6. Throws when goal template is missing.
 * 7. Throws when planner config is missing.
 * 8. explain() returns steps array and IR.
 */

import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { resetLoggerFactory, setLogger } from '../../core/logging/loggerFactory.js';
import { mission } from '../builders/MissionBuilder.js';
import { InMemoryCheckpointStore } from '../checkpoint/InMemoryCheckpointStore.js';
import type { GraphState } from '../ir/types.js';
import { toolNode } from '../builders/nodes.js';

// ---------------------------------------------------------------------------
// Shared schemas and planner config
// ---------------------------------------------------------------------------

const inputSchema = z.object({ topic: z.string() });
const outputSchema = z.object({ summary: z.string() });

const defaultPlanner = {
  strategy: 'linear',
  maxSteps: 6,
  maxIterationsPerNode: 3,
  parallelTools: false,
} as const;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('mission() API', () => {
  it('names the settings a mission does not use once per compile, a cost cap of zero too', () => {
    const warn = vi.fn();
    setLogger({ debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), fatal: vi.fn(), child() { return this; } });
    try {
      const builder = mission('review').input(inputSchema).goal('Review {{topic}}').returns(outputSchema).planner(defaultPlanner);
      builder.compile();
      builder.costCap(0).compile();
      builder.costCap(12).maxAgents(3).compile();
      const line = (...settings: string[]) => [{
        component: 'MissionBuilder', event: 'workflow.settings_not_applied', mission: 'review', settings,
        ...(settings.includes('costCap') ? { hint: 'Use compile({ budget: { maxCostUSD } }) to limit spending.' } : {}),
      }];
      expect(warn.mock.calls).toEqual([line('costCap'), line('costCap', 'maxAgents')]);
    } finally {
      resetLoggerFactory();
    }
  });

  /** A mission that asks two people, one after the other, and then reports the input it was left with. */
  function twoReviews() {
    const store = new InMemoryCheckpointStore();
    const gmiExecutor = vi.fn(async (_config: unknown, state: Partial<GraphState>) => ({
      success: true, output: (state.input as { topic: string }).topic,
    }));
    const compiled = mission('reviews')
      .input(inputSchema)
      .goal('Summarise the reviews of {{topic}}')
      .returns(outputSchema)
      .planner({ plan: { steps: [
        { id: 'legal', action: 'human_input', description: 'May it go out?', phase: 'validate' },
        { id: 'press', action: 'human_input', description: 'Is the tone right?', phase: 'validate' },
        { id: 'summary', action: 'reasoning', description: 'Report the reviews.', phase: 'deliver' },
      ] } })
      .compile({ checkpointStore: store, deps: { gmiExecutor } });
    return { compiled, store, gmiExecutor };
  }

  /** Runs to the first review. The input holds a live value, as a voice step leaves one in the state. */
  async function suspendedRun(compiled: ReturnType<typeof twoReviews>['compiled']): Promise<string> {
    let runId = '';
    for await (const event of compiled.stream({ topic: 'release notes', notify: () => undefined })) {
      if (event.type === 'run_start') runId = event.runId;
    }
    return runId;
  }

  it('gives an answer to the review it was checked against, though the run has gone on meanwhile', async () => {
    const { compiled, store, gmiExecutor } = twoReviews();
    const runId = await suspendedRun(compiled);
    const latest = store.latest.bind(store);
    vi.spyOn(store, 'latest').mockImplementationOnce(async (id) => {
      const checked = await latest(id);
      await compiled.resume(runId);
      return checked;
    });

    await compiled.resume(runId, { artifacts: { legal: { approved: true } } });
    expect((await latest(runId))?.nodeId).toBe('press');
    expect(gmiExecutor).not.toHaveBeenCalled();
  });

  it('keeps each answer as it was given when the caller uses its object again', async () => {
    const { compiled, store } = twoReviews();
    const runId = await suspendedRun(compiled);
    const asked = await store.latest(runId);
    const answer = { approved: false };
    const line = new EventTarget();
    await compiled.resume(runId, { artifacts: { legal: answer }, scratch: { line } });
    // the store holds the object it was given: the patch is no part of the checkpoint that was resumed
    expect(asked?.state.artifacts).toEqual({});
    answer.approved = true;
    await compiled.resume(runId, { artifacts: { press: answer } });
    const last = await store.latest(runId);
    expect(last?.state.artifacts).toMatchObject({ legal: { approved: false }, press: { approved: true } });
    // a live value is handed on as it is
    expect((last?.state.scratch as { line?: unknown }).line).toBe(line);
  });

  it('a step after a suspended review reads the patch passed to resume()', async () => {
    const compiled = mission('review')
      .input(inputSchema)
      .goal('Summarise the review of {{topic}}')
      .returns(outputSchema)
      .planner({ plan: { steps: [
        { id: 'review', action: 'human_input', description: 'What needs changing?', phase: 'validate' },
        { id: 'summary', action: 'reasoning', description: 'Report the review.', phase: 'deliver' },
      ] } })
      .compile({ deps: {
        gmiExecutor: async (_config, state) => ({ success: true, output: (state.input as { topic: string }).topic }),
      } });

    let runId = '';
    for await (const event of compiled.stream({ topic: 'release notes' })) {
      if (event.type === 'run_start') runId = event.runId;
      if (event.type === 'interrupt') break;
    }
    const input = { topic: 'release dates' };
    expect(await compiled.resume(runId, { input })).toEqual({ summary: input.topic });
  });

  // -------------------------------------------------------------------------
  // Test 1: basic compile
  // -------------------------------------------------------------------------
  it('builds a mission with goal and returns — compiles without error', () => {
    const m = mission('research')
      .input(inputSchema)
      .goal('Research {{topic}} and summarise findings')
      .returns(outputSchema)
      .planner(defaultPlanner)
      .compile();

    // toIR() must return a CompiledExecutionGraph with nodes and edges
    const ir = m.toIR();
    expect(ir).toBeDefined();
    expect(typeof ir.id).toBe('string');
    expect(ir.name).toBe('research');
    expect(Array.isArray(ir.nodes)).toBe(true);
    expect(Array.isArray(ir.edges)).toBe(true);
    expect(ir.nodes.length).toBeGreaterThan(0);
    expect(ir.edges.length).toBeGreaterThan(0);
  });

  // -------------------------------------------------------------------------
  // Test 2: goal template stored in IR
  // -------------------------------------------------------------------------
  it('goal template is reflected in gmi node instructions within the IR', () => {
    const goalTemplate = 'Research {{topic}} and produce a bullet-point summary';
    const m = mission('template-test')
      .input(inputSchema)
      .goal(goalTemplate)
      .returns(outputSchema)
      .planner(defaultPlanner)
      .compile();

    const ir = m.toIR();

    // At least one gmi node should have the goal template embedded in its instructions
    const gmiNodes = ir.nodes.filter(n => n.type === 'gmi');
    expect(gmiNodes.length).toBeGreaterThan(0);

    const hasGoalInInstructions = gmiNodes.some(n => {
      const cfg = n.executorConfig;
      return cfg.type === 'gmi' && cfg.instructions.includes('Research {{topic}}');
    });
    expect(hasGoalInInstructions).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Test 3: anchors with phase constraints appear in IR
  // -------------------------------------------------------------------------
  it('anchor nodes appear in the compiled IR at the declared phase', () => {
    const humanCheckpoint = toolNode('audit-logger');
    const m = mission('anchored-mission')
      .input(inputSchema)
      .goal('Audit-logged research on {{topic}}')
      .returns(outputSchema)
      .planner(defaultPlanner)
      .anchor('audit-node', humanCheckpoint, { required: true, phase: 'validate' })
      .compile();

    const ir = m.toIR();
    const anchorInIR = ir.nodes.find(n => n.id === 'audit-node');
    expect(anchorInIR).toBeDefined();
    expect(anchorInIR!.type).toBe('tool');
  });

  // -------------------------------------------------------------------------
  // Test 4: policy configuration — guardrailPolicy applied to nodes
  // -------------------------------------------------------------------------
  it('guardrail policy is applied to all nodes that lack an explicit guardrail', () => {
    const m = mission('guarded-mission')
      .input(inputSchema)
      .goal('Safe research on {{topic}}')
      .returns(outputSchema)
      .planner(defaultPlanner)
      .policy({ guardrails: ['content-safety', 'pii-filter'] })
      .compile();

    const ir = m.toIR();

    // Every node in the compiled graph should carry the mission-level guardrail policy
    for (const node of ir.nodes) {
      expect(node.guardrailPolicy).toBeDefined();
      expect(node.guardrailPolicy!.output).toEqual(['content-safety', 'pii-filter']);
      expect(node.guardrailPolicy!.onViolation).toBe('warn');
    }
  });

  // -------------------------------------------------------------------------
  // Test 5: missing input schema throws
  // -------------------------------------------------------------------------
  it('throws when .input() is not called', () => {
    expect(() =>
      mission('no-input')
        .goal('Do something')
        .returns(outputSchema)
        .planner(defaultPlanner)
        .compile(),
    ).toThrow(/input/i);
  });

  // -------------------------------------------------------------------------
  // Test 6: missing goal throws
  // -------------------------------------------------------------------------
  it('throws when .goal() is not called', () => {
    expect(() =>
      mission('no-goal')
        .input(inputSchema)
        .returns(outputSchema)
        .planner(defaultPlanner)
        .compile(),
    ).toThrow(/goal/i);
  });

  // -------------------------------------------------------------------------
  // Test 7: missing planner config throws
  // -------------------------------------------------------------------------
  it('throws when .planner() is not called', () => {
    expect(() =>
      mission('no-planner')
        .input(inputSchema)
        .goal('Do something useful')
        .returns(outputSchema)
        .compile(),
    ).toThrow(/planner/i);
  });

  // -------------------------------------------------------------------------
  // Test 8: explain() returns steps and IR
  // -------------------------------------------------------------------------
  it('explain() returns a steps array and the compiled IR', async () => {
    const m = mission('explain-test')
      .input(inputSchema)
      .goal('Explain {{topic}} at a beginner level')
      .returns(outputSchema)
      .planner(defaultPlanner)
      .compile();

    const result = await m.explain({ topic: 'recursion' });

    expect(Array.isArray(result.steps)).toBe(true);
    expect(result.steps.length).toBeGreaterThan(0);

    // Each step must have id, type, and config
    for (const step of result.steps) {
      expect(typeof step.id).toBe('string');
      expect(typeof step.type).toBe('string');
      expect(step.config).toBeDefined();
    }

    // IR must be a valid CompiledExecutionGraph
    expect(result.ir).toBeDefined();
    expect(Array.isArray(result.ir.nodes)).toBe(true);
    expect(Array.isArray(result.ir.edges)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Test 9: multiple anchors at different phases maintain phase ordering
  // -------------------------------------------------------------------------
  it('multiple anchors at different phases are ordered correctly (gather before validate)', () => {
    const gatherAnchor = toolNode('gather-tool');
    const validateAnchor = toolNode('validate-tool');

    const m = mission('multi-anchor')
      .input(inputSchema)
      .goal('Multi-phase research on {{topic}}')
      .returns(outputSchema)
      .planner(defaultPlanner)
      .anchor('g-anchor', gatherAnchor, { required: true, phase: 'gather' })
      .anchor('v-anchor', validateAnchor, { required: true, phase: 'validate' })
      .compile();

    const ir = m.toIR();
    const nodeIds = ir.nodes.map(n => n.id);
    const gIdx = nodeIds.indexOf('g-anchor');
    const vIdx = nodeIds.indexOf('v-anchor');

    // Both must be present
    expect(gIdx).toBeGreaterThanOrEqual(0);
    expect(vIdx).toBeGreaterThanOrEqual(0);

    // gather anchor must appear before validate anchor
    expect(gIdx).toBeLessThan(vIdx);
  });

  // -------------------------------------------------------------------------
  // Test 10: toWorkflow() is equivalent to toIR()
  // -------------------------------------------------------------------------
  it('toWorkflow() returns the same structure as toIR()', () => {
    const m = mission('workflow-alias')
      .input(inputSchema)
      .goal('Test {{topic}}')
      .returns(outputSchema)
      .planner(defaultPlanner)
      .compile();

    const ir = m.toIR();
    const wf = m.toWorkflow();

    // Both calls produce fresh compilations — compare structural equality
    expect(wf.name).toBe(ir.name);
    expect(wf.nodes.length).toBe(ir.nodes.length);
    expect(wf.edges.length).toBe(ir.edges.length);
    expect(wf.checkpointPolicy).toBe(ir.checkpointPolicy);
    expect(wf.memoryConsistency).toBe(ir.memoryConsistency);
  });
});
