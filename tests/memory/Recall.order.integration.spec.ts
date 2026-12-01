/**
 * @fileoverview `memory.recall.order` on a real memory: `'cognitive'` (the default) ranks and cuts the dense leg on
 * the six-signal score, where strength and recency favour what was filed or recalled lately; `'relevance'` ranks and
 * cuts it on similarity alone, with a neutral mood, so an old fact nearest the question is not cut behind newer, less
 * related lines. Under hybrid the setting orders the dense leg's list that fusion reads, and a reranker still has the
 * last word. A call's own `scoringWeights` reach the memory graph's re-score of the dense leg. A real manager under a
 * faked clock, with an embedder that fixes each text's cosine to the question exactly. A listing of one type's memories
 * (`AgentMemory.getTracesByType`) keeps the six-signal order whatever the order.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentCognitiveMemory } from '../../src/api/runtime/agentCognitiveMemory';
import type { PADState } from '../../src/cognition/memory/core/config';
import type { MemoryTrace, ScoredMemoryTrace } from '../../src/cognition/memory/core/types';
import { resetRecallLogOnce } from '../../src/cognition/memory/retrieval/recall/log';
import { FixedVectorEmbedder, QUESTION_VECTOR, U1 } from './helpers/recallFixtures';
import { memoryWith, plant, rerankWith } from './helpers/recallMemory';
import { AgentMemory } from '../../src/cognition/memory/AgentMemory';

const NEUTRAL: PADState = { valence: 0, arousal: 0, dominance: 0 };
/** The faked wall clock at the start of each case: 10 November 2026, noon UTC. */
const WALL = Date.UTC(2026, 10, 10, 12);
const DAY = 86_400_000;

/**
 * A unit vector of 32 values with the given components (axis to value), scaled to length 1. With
 * {@link QUESTION_VECTOR} on axis 0, a vector's cosine to the question is its axis-0 component.
 */
function unit(components: Record<number, number>): number[] {
  const v = new Array<number>(32).fill(0);
  for (const [axis, value] of Object.entries(components)) v[Number(axis)] = value;
  const length = Math.hypot(...v);
  return v.map((x) => x / length);
}

/** A unit vector at `cosine` to the question, the rest of it on `axis` (1 to 31). */
const atCosine = (cosine: number, axis: number): number[] => unit({ 0: cosine, [axis]: Math.sqrt(1 - cosine * cosine) });

/** Files `text` as a memory of user `u1` at the faked clock's time. */
function file(mem: AgentCognitiveMemory, text: string): Promise<MemoryTrace> {
  return mem.manager.encode(text, NEUTRAL, 'neutral', { scope: 'user', scopeId: 'u1' });
}

/** The ids of each list the store's query returned to the dense leg, in its order, as it returned them. */
function storeLists(mem: AgentCognitiveMemory): string[][] {
  const store = mem.manager.getStore();
  const query = store.query.bind(store);
  const lists: string[][] = [];
  vi.spyOn(store, 'query').mockImplementation(async (...args: Parameters<typeof store.query>) => {
    const out = await query(...args);
    lists.push(out.scored.map((trace) => trace.id));
    return out;
  });
  return lists;
}

/** The first line of `block` that holds one of `texts`. */
function firstLineHolding(block: string, texts: readonly string[]): string | undefined {
  return block.split('\n').find((line) => texts.some((text) => line.includes(text)));
}

const opened: AgentCognitiveMemory[] = [];
/** A real memory with `memory.recall` set to `recall`, over `embedder`, with the persona's memory settings when given. */
async function memory(recall: Record<string, unknown> | undefined, embedder: FixedVectorEmbedder, personaMemory?: Record<string, unknown>): Promise<AgentCognitiveMemory> {
  const mem = await memoryWith(recall, embedder, undefined, personaMemory as never);
  opened.push(mem);
  return mem;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(WALL);
  resetRecallLogOnce();
});
afterEach(async () => {
  for (const mem of opened.splice(0)) await mem.close().catch(() => undefined);
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetRecallLogOnce();
});

describe('a: an old fact nearest the question among thirty newer lines, at a 1,600-token budget', () => {
  const QUESTION = 'Where is the spare boat key?';
  const FACT = 'Ana keeps the spare boat key in the blue tin.';
  /** Lines a person says in passing; their words draw the attention of encoding as most chat lines do. */
  const LINES = Array.from({ length: 30 }, (_, i) => `Line ${i + 1}: I was happy my friend joined the new pottery class together.`);
  const embedder = () =>
    new FixedVectorEmbedder({
      [QUESTION]: QUESTION_VECTOR,
      [FACT]: atCosine(0.8, 31),
      ...Object.fromEntries(LINES.map((line, i) => [line, atCosine(0.3, i + 1)])),
    });

  /** The fact filed on day 0 and the thirty lines on day 30, then the question asked on day 30. */
  async function fixture(recall: Record<string, unknown> | undefined) {
    const mem = await memory(recall, embedder());
    const fact = await file(mem, FACT);
    vi.setSystemTime(WALL + 30 * DAY);
    for (const line of LINES) await file(mem, line);
    const lists = storeLists(mem);
    const block = await mem.manager.assembleForPrompt(QUESTION, 1600, NEUTRAL, { scopes: U1 });
    expect(lists, 'the store queried once').toHaveLength(1);
    const scored = lists[0];
    const scoredTexts = scored.map((id) => mem.manager.getStore().getTrace(id)?.content);
    return { fact, scored, scoredTexts, block: block.contextText };
  }

  it("under 'cognitive' the twenty scored are the newer lines: the fact is cut before the block is built", async () => {
    const { fact, scored, block } = await fixture({ order: 'cognitive' });
    expect(scored).toHaveLength(20);
    expect(scored).not.toContain(fact.id);
    expect(block).not.toContain(FACT);
  });

  it("with no order the scored list is the one 'cognitive' gives", async () => {
    const cognitive = await fixture({ order: 'cognitive' });
    vi.setSystemTime(WALL);
    const unset = await fixture(undefined);
    expect(unset.scored).toHaveLength(20);
    expect(unset.scored).not.toContain(unset.fact.id);
    expect(unset.scoredTexts).toEqual(cognitive.scoredTexts);
    expect(unset.block).not.toContain(FACT);
  });

  it("under 'relevance' the fact is first among the twenty scored, and its line is the block's first", async () => {
    const { fact, scored, block } = await fixture({ order: 'relevance' });
    expect(scored).toHaveLength(20);
    expect(scored[0]).toBe(fact.id);
    expect(firstLineHolding(block, [FACT, ...LINES])).toContain(FACT);
  });
});

describe('b: a trace recalled five times beside a trace of the same age never recalled', () => {
  const QUESTION = 'Which ferry leaves first?';
  /** Never recalled: cosine 0.80 to the question. */
  const NEAR = 'The green ferry leaves at dawn from pier 3.';
  /** Recalled five times: cosine 0.70 to the question. */
  const RECALLED = 'The red ferry leaves at noon from pier 7.';
  /** The recalls that reinforce RECALLED, whose vector holds RECALLED and the fillers near it and NEAR at a right angle. */
  const REINFORCING = 'What did the harbour notice say?';
  const FILLERS = [
    'The harbour notice was printed on yellow paper.',
    'The harbour notice hangs beside the ticket hut.',
    'The harbour notice lists the winter timetable.',
    'The harbour notice was signed by the harbour master.',
  ];
  const embedder = () =>
    new FixedVectorEmbedder({
      [QUESTION]: QUESTION_VECTOR,
      [NEAR]: unit({ 0: 0.8, 1: 0.6 }),
      [RECALLED]: unit({ 0: 0.7, 2: Math.sqrt(1 - 0.49) }),
      [REINFORCING]: unit({ 2: 1 }),
      ...Object.fromEntries(FILLERS.map((filler, i) => [filler, unit({ 2: 0.6, [3 + i]: 0.8 })])),
    });

  async function fixture(recall: Record<string, unknown>) {
    const mem = await memory(recall, embedder());
    const near = await file(mem, NEAR);
    const recalled = await file(mem, RECALLED);
    const fillers = [];
    for (const filler of FILLERS) fillers.push((await file(mem, filler)).id);
    // Five recalls, each recording an access on its five best: the recalled trace and the four fillers, never NEAR.
    for (let i = 0; i < 5; i++) {
      const reinforcing = await mem.manager.retrieve(REINFORCING, NEUTRAL, { scopes: U1 });
      const best = reinforcing.retrieved.slice(0, 5).map((trace) => trace.id);
      expect(new Set(best), `reinforcing recall ${i + 1}`).toEqual(new Set([recalled.id, ...fillers]));
    }
    expect(mem.manager.getStore().getTrace(recalled.id)?.retrievalCount).toBe(5);
    expect(mem.manager.getStore().getTrace(near.id)?.retrievalCount).toBe(0);
    const asked = await mem.manager.retrieve(QUESTION, NEUTRAL, { scopes: U1 });
    return { near, recalled, order: asked.retrieved.map((trace) => trace.id) };
  }

  it("under 'cognitive' the recalled trace comes first: five accesses outweigh 0.10 of cosine", async () => {
    const { near, recalled, order } = await fixture({ order: 'cognitive' });
    expect(order[0]).toBe(recalled.id);
    expect(order.indexOf(near.id)).toBeGreaterThan(0);
  });

  it("under 'relevance' the nearer trace comes first: the accesses are recorded and no longer order the recall", async () => {
    const { near, recalled, order } = await fixture({ order: 'relevance' });
    expect(order.slice(0, 2)).toEqual([near.id, recalled.id]);
  });
});

describe("c: under recall.retrieval 'hybrid' with order 'relevance'", () => {
  const QUESTION = 'Which lantern glows amber?';
  /** Five memories by their cosine to the question, nearest first; the nearest filed thirty days before the rest. */
  const OLD = 'Copper hooks hold coiled rope near orchard gates.';
  const FRESH = [
    'Gravel paths circle quiet ponds behind willow hedges.',
    'Painted shutters frame narrow windows above bakeries.',
    'Stone benches line sunny courtyards beside fountains.',
    'Woollen blankets rest folded inside cedar chests.',
  ];
  const COSINES = [0.9, 0.6, 0.5, 0.4, 0.3];
  const BY_COSINE = [OLD, ...FRESH];
  const embedder = () =>
    new FixedVectorEmbedder({
      [QUESTION]: QUESTION_VECTOR,
      ...Object.fromEntries(BY_COSINE.map((text, i) => [text, atCosine(COSINES[i], i + 1)])),
    });

  /** A reranker that scores each memory by its place in the reverse of the cosine order: the farthest first. */
  const reversing = {
    providerId: 'local',
    isAvailable: async () => true,
    initialize: async () => undefined,
    rerank: async (input: { documents: Array<{ id: string; content: string }> }) => ({
      results: input.documents
        .map((d) => ({ id: d.id, content: d.content, relevanceScore: BY_COSINE.indexOf(d.content) / (BY_COSINE.length - 1) }))
        .sort((a, b) => b.relevanceScore - a.relevanceScore),
      diagnostics: { modelId: 'stub', providerId: 'local', latencyMs: 1, documentsProcessed: input.documents.length, providerMetrics: {} },
    }),
  };

  async function fixture(recall: Record<string, unknown>) {
    const mem = await memory(recall, embedder());
    const ids = new Map<string, string>();
    ids.set(OLD, (await file(mem, OLD)).id);
    vi.setSystemTime(WALL + 30 * DAY);
    for (const text of FRESH) ids.set(text, (await file(mem, text)).id);
    const textOf = new Map([...ids].map(([text, id]) => [id, text]));
    return { mem, ids, textOf };
  }

  it("the dense leg's list fed to fusion is in cosine order", async () => {
    const { mem, textOf } = await fixture({ retrieval: 'hybrid', order: 'relevance' });
    const result = await mem.manager.retrieve(QUESTION, NEUTRAL, { scopes: U1 });
    const recall = result.diagnostics.recall as unknown as { retrieval: string; denseRanks: Record<string, number> };
    expect(recall.retrieval).toBe('hybrid');
    const denseOrder = Object.entries(recall.denseRanks)
      .sort((a, b) => a[1] - b[1])
      .map(([id]) => textOf.get(id));
    expect(denseOrder).toEqual(BY_COSINE);
  });

  it("with a reranker the final order is the reranker's", async () => {
    const { mem, textOf } = await fixture({ retrieval: 'hybrid', order: 'relevance' });
    await rerankWith(mem.manager, reversing as never);
    const result = await mem.manager.retrieve(QUESTION, NEUTRAL, { scopes: U1 });
    expect(result.diagnostics.reranker).toMatchObject({ provider: 'local' });
    expect(result.retrieved.map((trace) => textOf.get(trace.id))).toEqual([...BY_COSINE].reverse());
  });
});

describe("d: the memory graph's re-score of the dense leg reads the call's weights", () => {
  const QUESTION = 'Where did the choir rehearse?';
  /** Five memories nearest the question, which seed the graph's spreading activation, then two farther ones. */
  const SEEDS = [
    'The choir rehearsed in the chapel on Tuesday.',
    'The choir rehearsed in the old school hall.',
    'The choir sang in the market square at noon.',
    'The choir met at the library steps.',
    'The choir warmed up beside the river.',
  ];
  const SEED_COSINES = [0.95, 0.9, 0.8, 0.7, 0.6];
  /** Linked to the first seed in the graph; nearer the question than UNLINKED, farther than every seed. */
  const LINKED = 'The organist keeps the sheet music in a wooden box.';
  const UNLINKED = 'The bus to the coast leaves every hour.';
  const embedder = () =>
    new FixedVectorEmbedder({
      [QUESTION]: QUESTION_VECTOR,
      ...Object.fromEntries(SEEDS.map((text, i) => [text, atCosine(SEED_COSINES[i], i + 1)])),
      [LINKED]: atCosine(0.5, 10),
      [UNLINKED]: atCosine(0.2, 11),
    });
  /**
   * The graph's spreading-activation settings, named: the dense leg hands the graph the manager's own graph settings,
   * and spreading activation takes no hop when they leave `maxDepth` unset.
   */
  const GRAPH = { graph: { maxDepth: 3, decayPerHop: 0.5, activationThreshold: 0.1 } };
  /** A call's own weights: similarity and the graph's activation, half each. */
  const WEIGHTS = { similarity: 0.5, graphActivation: 0.5, strength: 0, recency: 0, emotionalCongruence: 0, importance: 0 };

  async function fixture(recall: Record<string, unknown> | undefined) {
    const mem = await memory(recall, embedder(), GRAPH);
    const seeds: string[] = [];
    for (const text of SEEDS) seeds.push((await file(mem, text)).id);
    const linked = (await file(mem, LINKED)).id;
    const unlinked = (await file(mem, UNLINKED)).id;
    const graph = mem.manager.getGraph();
    expect(graph, 'the memory graph').not.toBeNull();
    await graph!.addEdge({ sourceId: seeds[0], targetId: linked, type: 'CO_ACTIVATED', weight: 1, createdAt: Date.now() });
    return { mem, seeds, linked, unlinked };
  }

  const byId = (traces: ScoredMemoryTrace[], id: string) => traces.find((trace) => trace.id === id)!;

  it("a call's own scoringWeights: the activated memory is scored on them, and placed by that score", async () => {
    const { mem, seeds, linked, unlinked } = await fixture(undefined);
    const result = await mem.manager.retrieve(QUESTION, NEUTRAL, { scopes: U1, scoringWeights: WEIGHTS });
    const activated = byId(result.retrieved, linked);
    // From the first seed over an edge of weight 1, one hop at a decay of 0.5.
    expect(activated.scoreBreakdown.graphActivationScore).toBeCloseTo(0.5, 10);
    expect(activated.retrievalScore).toBeCloseTo(0.5 * activated.scoreBreakdown.similarityScore + 0.5 * activated.scoreBreakdown.graphActivationScore, 10);
    // 0.5 × 0.5 + 0.5 × 0.5 = 0.50 leads the first seed's 0.5 × 0.95 = 0.475.
    expect(result.retrieved.map((trace) => trace.id)).toEqual([linked, ...seeds, unlinked]);
    for (const trace of result.retrieved) {
      expect(trace.retrievalScore, trace.content).toBeCloseTo(0.5 * trace.scoreBreakdown.similarityScore + 0.5 * trace.scoreBreakdown.graphActivationScore, 10);
    }
  });

  it("under 'relevance' the activated memory keeps its place by similarity", async () => {
    const { mem, seeds, linked, unlinked } = await fixture({ order: 'relevance' });
    const result = await mem.manager.retrieve(QUESTION, NEUTRAL, { scopes: U1 });
    expect(byId(result.retrieved, linked).scoreBreakdown.graphActivationScore).toBeCloseTo(0.5, 10);
    expect(result.retrieved.map((trace) => trace.id)).toEqual([...seeds, linked, unlinked]);
    for (const trace of result.retrieved) expect(trace.retrievalScore, trace.content).toBeCloseTo(trace.scoreBreakdown.similarityScore, 10);
  });
});

describe("e: a listing of one type's memories, AgentMemory.getTracesByType, keeps the six-signal order", () => {
  /** Filed thirty days before NEWER and nearer the empty question the listing asks. */
  const OLDER = 'Mara trusts the night ferry crew.';
  const NEWER = 'Mara asked to be told before plans change.';
  // The listing asks an empty question: it gets the question's vector, so each memory's cosine to it is fixed.
  const embedder = () => new FixedVectorEmbedder({ '': QUESTION_VECTOR, [OLDER]: atCosine(0.3, 1), [NEWER]: atCosine(0.1, 2) });
  const filedAt = (at: number) => ({ type: 'relational' as const, createdAt: at, updatedAt: at, lastAccessedAt: at });

  /** The ids and scores `getTracesByType('relational')` lists, in its order, with the older memory filed on day 0. */
  async function listing(recall: Record<string, unknown> | undefined) {
    const mem = await memory(recall, embedder());
    await plant(mem, 'older', OLDER, filedAt(WALL));
    vi.setSystemTime(WALL + 30 * DAY);
    await plant(mem, 'newer', NEWER, filedAt(WALL + 30 * DAY));
    const listed = await AgentMemory.wrap(mem.manager as never).getTracesByType('relational');
    return listed.map((trace) => [trace.id, trace.retrievalScore] as const);
  }

  it("under 'cognitive' the memory filed today leads the older one nearer the empty question", async () => {
    const listed = await listing(undefined);
    expect(listed.map(([id]) => id)).toEqual(['newer', 'older']);
  });

  it("under 'relevance' the listing is the one 'cognitive' gives, score for score", async () => {
    const cognitive = await listing(undefined);
    vi.setSystemTime(WALL);
    const relevance = await listing({ order: 'relevance' });
    expect(relevance).toEqual(cognitive);
  });
});
