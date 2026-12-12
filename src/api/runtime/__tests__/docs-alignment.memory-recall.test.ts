import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { assembleMemoryContext } from '../../../cognition/memory/core/prompt/MemoryPromptAssembler';
import type { MemorySourceType, ScoredMemoryTrace } from '../../../cognition/memory/core/types';
import { DEFAULT_RECALL_BUDGET_TOKENS } from '../../../cognition/memory/retrieval/recall/budget';
import { RECALL_CONSTANTS } from '../../../cognition/memory/retrieval/recall/fuse';
import { RERANK_DEFAULTS } from '../../../cognition/memory/retrieval/recall/rerank';
import { DEFAULT_MEMORY_RETRIEVAL_POLICY } from '../../../cognition/rag/unified/policy';

/** A docs page, by its path from the package root. */
function doc(fromPackageRoot: string): string {
  return readFileSync(new URL(`../../../../${fromPackageRoot}`, import.meta.url), 'utf8');
}

/** The one line of `page` that starts with `prefix`. */
function lineOf(page: string, prefix: string): string {
  const lines = doc(page).split('\n').filter((line) => line.startsWith(prefix));
  expect(lines, `${page}: lines starting with ${JSON.stringify(prefix)}`).toHaveLength(1);
  return lines[0];
}

/** The TSDoc comment just above `declaration` in `file`, its lines joined with spaces and the leading `*` dropped. */
function docCommentBefore(file: string, declaration: string): string {
  const text = doc(file);
  const at = text.indexOf(declaration);
  expect(at, `${file}: ${declaration}`).toBeGreaterThan(-1);
  expect(text.indexOf(declaration, at + 1), `${file}: ${declaration} once`).toBe(-1);
  const comment = text.slice(text.lastIndexOf('/**', at), text.lastIndexOf('*/', at));
  return comment
    .split('\n')
    .map((line) => line.replace(/^\s*\/?\*+\s?/, '').trim())
    .filter(Boolean)
    .join(' ');
}

/** A recalled trace filed at `createdAt` with the given source type and tags, as the memory block is handed one. */
function recalled(id: string, type: 'episodic' | 'semantic', content: string, createdAt: number, sourceType: MemorySourceType, tags: string[]): ScoredMemoryTrace {
  return {
    id,
    type,
    scope: 'user',
    scopeId: 'user-42',
    content,
    entities: [],
    tags,
    provenance: { sourceType, sourceTimestamp: createdAt, confidence: 0.8, verificationCount: 0 },
    emotionalContext: { valence: 0, arousal: 0, dominance: 0, intensity: 0, gmiMood: '' },
    encodingStrength: 0.8,
    stability: 3_600_000,
    retrievalCount: 0,
    lastAccessedAt: createdAt,
    accessCount: 0,
    reinforcementInterval: 3_600_000,
    associatedTraceIds: [],
    createdAt,
    updatedAt: createdAt,
    isActive: true,
    retrievalScore: 0.62,
    scoreBreakdown: {
      strengthScore: 0.7, similarityScore: 0.6, recencyScore: 0.5,
      emotionalCongruenceScore: 0, graphActivationScore: 0, importanceScore: 0.9,
    },
  };
}

describe('memory recall docs', () => {
  it("name `order` wherever the recall settings are listed, and say what a 'relevance' recall's score is", () => {
    // MemoryConfig.recall is what agent() and gmi() users read on hover; recallOptions.ts refuses `order` on the
    // default runtime with the other cognitive-only fields.
    const hover = docCommentBefore('src/api/types.ts', 'recall?: MemoryRecallConfig;');
    expect(hover).toContain("`order` sets the order the dense leg ranks and cuts its candidates in (default `'cognitive'`");
    expect(hover).toContain('`capture`, `retrieval`, `order` or `rerank` are refused at construction');

    // Under 'relevance' denseOptionsFor (pipeline.ts) sets similarity 1 and the other weights 0, so the score a
    // retrieval policy's minScore reads is the cosine alone.
    const minScore = `\`minScore\` (${DEFAULT_MEMORY_RETRIEVAL_POLICY.minScore} by default)`;
    const order = docCommentBefore('src/cognition/memory/core/config.ts', "order?: 'cognitive' | 'relevance';");
    const paragraph = lineOf('docs/memory/COGNITIVE_MEMORY.md', '**Order.**');
    for (const text of [order, paragraph]) {
      expect(text).toContain('carries its similarity to the question as its score');
      expect(text).toContain(minScore);
    }

    // denseOptionsFor sets neutralMood: true under 'relevance' whenever the call sets none, its own weights or not.
    const weights = docCommentBefore('src/cognition/memory/core/types.ts', 'scoringWeights?: Partial<');
    expect(weights).toContain('still sets `neutralMood: true` unless the call sets `neutralMood` itself');

    // AgentMemory.getTracesByType lists a type's memories for an empty question on the six-signal weights.
    expect(paragraph).toContain('`AgentMemory.getTracesByType()` and `getRelationalMemories()`');
  });

  it('show the memory block as the assembler renders it: the rule on answering from memory, the recall headers and the trace lines', () => {
    // docs/memory/COGNITIVE_MEMORY.md quotes the block's words. The block is rendered here from three traces: what a
    // person said and the agent's reply, filed as a GMI's memory bridge files them (the role is the first tag), and a
    // fact a host filed itself.
    const DAY_MS = 86_400_000;
    const now = Date.UTC(2026, 10, 8, 12, 0, 0);
    const traces = [
      recalled('fact', 'semantic', 'The team meets on Thursdays.', now - 3 * DAY_MS, 'user_statement', ['team']),
      recalled('said', 'episodic', 'The locker is number 14 and its code is 5832.', now - 26 * DAY_MS, 'user_statement', ['user', 'tutor', 'user-42']),
      recalled('reply', 'semantic', 'Green tea, from what you told me.', now - DAY_MS, 'agent_inference', ['assistant', 'tutor', 'user-42']),
    ];
    const dense = assembleMemoryContext({ totalTokenBudget: 1600, traits: {}, retrievedTraces: traces, now }).contextText.split('\n');
    const hybrid = assembleMemoryContext({ totalTokenBudget: 1600, traits: {}, recallTraces: traces, now }).contextText.split('\n');
    const page = doc('docs/memory/COGNITIVE_MEMORY.md');
    const pageLines = new Set(page.split('\n'));

    // The preamble's rule: one line of the block, quoted whole on the page.
    const rule = dense.filter((line) => line.includes('answer from these memories'));
    expect(rule, 'the preamble line that says when to answer from memory').toHaveLength(1);
    expect(page, rule[0]).toContain(rule[0]);

    // Every heading of the dense block and of the hybrid block is a line of the page, words in parentheses included.
    const headers = [...new Set([...dense, ...hybrid].filter((line) => line.startsWith('## ')))];
    expect(headers.map((header) => header.replace(/ \(.*$/, ''))).toEqual(['## How To Use Your Memories', '## Relevant Memories', '## Recent Experiences', '## Relevant Memories']);
    for (const header of headers) expect(pageLines.has(header), header).toBe(true);

    // The page's example lines are the lines the block renders for these traces.
    const lines = dense.filter((line) => line.startsWith('- ('));
    expect(lines).toEqual([
      '- (3d ago, 2026-11-05) The team meets on Thursdays.',
      '- (26 days ago, 2026-10-13) They said: The locker is number 14 and its code is 5832.',
      '- (1d ago, 2026-11-07) You said: Green tea, from what you told me.',
    ]);
    for (const line of lines) expect(pageLines.has(line), line).toBe(true);
    // The hybrid block shows the same three lines, in one section.
    expect(hybrid.filter((line) => line.startsWith('- (')).sort()).toEqual([...lines].sort());
  });

  it('describes on-demand memory startup and explicit reranker warm-up on a GMI agent', () => {
    // The first session turn or a host recall update opens the shared manager. Turns can record loading while
    // the model starts, and the host update waits for the load to settle.
    const loadingRow = lineOf('docs/text/RERANKING.md', '| `loading` |');
    expect(loadingRow).toContain('`recallReady()`');
    expect(loadingRow).toContain('the first session turn opens the manager on demand');
    expect(loadingRow).toContain('An earlier `agent.applyRecallConfig()` call can open it and wait for the load to settle');
    expect(loadingRow).toContain('Matching Node rerankers share a worker process');

    const rerankRow = lineOf('docs/getting-started/HIGH_LEVEL_API.md', '| `rerank` |');
    expect(rerankRow).toContain("the agent starts the local model's load during its first session turn");
    expect(rerankRow).toContain('Matching Node rerankers share a worker process');
    expect(rerankRow).toContain("`reranker: { provider: 'none', reason: 'loading' }`");
  });

  it('describes per-turn recall and when it incurs a rerank pass', () => {
    const turn = 'each user-initiated turn with text when the memory policy allows recall';
    const inference = 'a configured, available reranker scores eligible candidates';
    for (const paragraph of [
      lineOf('docs/text/RERANKING.md', '**What a turn does.**'),
      lineOf('docs/memory/COGNITIVE_MEMORY.md', '**Rerank.**'),
      lineOf('docs/getting-started/HIGH_LEVEL_API.md', '| `rerank` |'),
    ]) {
      expect(paragraph).toContain(turn);
      expect(paragraph).toContain(inference);
    }
  });

  it("names the hybrid exception where docs/GMI.md gives the rerank blend: under 'hybrid' a rerank changes the order and no score", () => {
    // Under retrieval: 'hybrid' the blend orders the reranked cut and each candidate keeps its fused score, so a
    // host that reads retrievalScore after a rerank finds it unchanged.
    const step = lineOf('docs/GMI.md', '4. **Reranking (optional).**');
    expect(step).toContain("Under `retrieval: 'dense'`");
    expect(step).toContain("Under `'hybrid'` the blend sets the order alone");
    expect(step).toContain('keeps its fused score');
    expect(step).not.toContain('their final score blends 0.7 cognitive and 0.3 reranker');
  });

  it('say the in-process exact-words index serves a store with no Brain and holds the traces this process filed or loaded', () => {
    // pipeline.ts uses the in-process index whenever MemoryStore.getBrain() returns null, a store over a vector index
    // that outlives the process included, and lexical.ts fills it from this process's writes and loads alone: a
    // trace another process filed into that index is not in it.
    const memory = 'docs/memory/COGNITIVE_MEMORY.md';
    const lines = [
      lineOf('docs/architecture/hybrid-retriever.md', '`HybridRetriever` and [`SessionRetriever`]'),
      lineOf('docs/text/LEXICAL_AND_HYBRID_SEARCH.md', "- Cognitive memory's `recall.retrieval: 'hybrid'`"),
      lineOf(memory, '| `exact_words` | '),
    ];
    for (const line of lines) {
      expect(line).toContain('a store with no Brain');
      expect(line).toContain('the traces this process filed or loaded');
      expect(line).not.toContain('a memory with no store');
    }
    expect(lineOf(memory, '| `lexicalBackend` | ')).toContain('`in_process` (a store with no Brain)');
  });

  it("say hybrid's exact-words and recency legs carry a turn alone whenever the dense leg returns nothing, a dense search with a vector included", () => {
    // pipeline.ts runs the three legs side by side: the dense leg also returns nothing with a usable query vector when
    // the turn's scopes hold no vector match or a scope's vector query throws (read as a scope with no memories), and
    // the other two legs then carry the turn alone.
    const line = lineOf('docs/memory/COGNITIVE_MEMORY.md', '**A host with no embedding model.**');
    expect(line).not.toContain('only when');
    expect(line).toContain('whenever the dense leg returns nothing');
    expect(line).toContain('the vector search finds no memory in the turn\'s scopes');
  });

  it('state the numbers the source holds: the default budget, the hybrid recall constants and the rerank bounds', () => {
    // A constant a measured run moves (RECALL_CONSTANTS, RERANK_DEFAULTS) must move in these tables with it.
    const cell = (row: string, n: number) => row.split('|')[n].trim();
    const thousands = (n: number) => n.toLocaleString('en-US');

    const memory = 'docs/memory/COGNITIVE_MEMORY.md';
    expect(cell(lineOf(memory, '| `budget.totalTokens` | '), 3)).toBe(thousands(DEFAULT_RECALL_BUDGET_TOKENS));
    expect(cell(lineOf('docs/getting-started/HIGH_LEVEL_API.md', '| `budget.totalTokens` | '), 2)).toBe(String(DEFAULT_RECALL_BUDGET_TOKENS));
    for (const [name, value] of Object.entries(RECALL_CONSTANTS)) {
      // The near-duplicate index is written to two places, as the dedupe rule states it.
      expect(cell(lineOf(memory, `| \`${name}\` | `), 2), name).toBe(name === 'nearDuplicate' ? value.toFixed(2) : String(value));
    }
    const legSize = `\`topK × overFetch\` (${RECALL_CONSTANTS.topK * RECALL_CONSTANTS.overFetch})`;
    expect(cell(lineOf(memory, '| `dense` | The vector index'), 3)).toBe(legSize);
    expect(cell(lineOf(memory, '| `exact_words` | '), 3)).toBe(legSize);
    expect(cell(lineOf(memory, '| `recency` | The newest traces'), 3)).toBe(`\`recentTopK\` (${RECALL_CONSTANTS.recentTopK})`);

    const reranking = 'docs/text/RERANKING.md';
    const timeouts = lineOf(reranking, '| `timeoutMs` (one rerank) | ');
    expect([cell(timeouts, 3), cell(timeouts, 4)]).toEqual([thousands(RERANK_DEFAULTS.localTimeoutMs), thousands(RERANK_DEFAULTS.llmTimeoutMs)]);
    const candidates = lineOf(reranking, "| `maxCandidates` (the recall's best) | ");
    expect([cell(candidates, 3), cell(candidates, 4)]).toEqual([String(RERANK_DEFAULTS.maxCandidates), String(RERANK_DEFAULTS.maxCandidates)]);
    const seqLen = lineOf(reranking, '| `maxSequenceLength` | ');
    expect(cell(seqLen, 2)).toBe(String(RERANK_DEFAULTS.localMaxSequenceLength));
    expect(lineOf(reranking, '**What a turn does.**')).toContain(
      `\`${RERANK_DEFAULTS.blendScore} × the score each holds + ${RERANK_DEFAULTS.blendRerank} × its rerank score\``,
    );
    expect(RERANK_DEFAULTS.failuresToBackOff).toBe(3);
    expect(lineOf(reranking, '| `backoff` | ')).toContain(`Three failures or timeouts in a row: the provider is not called for ${RERANK_DEFAULTS.backoffMs / 1000} seconds`);
  });
});

describe("the docs on the memory message of a turn's later model calls", () => {
  it('say every model call of a turn carries its memory message, sized per call, and what that costs', () => {
    const memory = doc('docs/memory/COGNITIVE_MEMORY.md');
    expect(memory).toContain("every model call of that turn carries the memory message right before the turn's own user message");
    expect(memory).toContain('so it spends more input tokens than a turn with one call');
    expect(memory).toContain('No later call retrieves or embeds again');
    expect(memory).not.toContain('A tool continuation carries no cognitive memory message');
    expect(memory).not.toContain("rides the turn's first request and its fallback hops");
    const gmi = doc('docs/GMI.md');
    expect(gmi).toContain('on every model call of the turn');
    expect(gmi).toContain('so it spends more input tokens');
    expect(gmi).not.toContain("before the person's message on the first request and its fallback hops");
    const lifecycle = doc('docs/TURN_LIFECYCLE.md');
    expect(lifecycle).toContain('## Memory on each model call of a turn');
    expect(lifecycle).toContain('spends its input tokens on each of them');
  });

  it('name the setting a later call reads what the model-call hook adds from, as the source declares it', () => {
    expect(doc('docs/memory/COGNITIVE_MEMORY.md')).toContain('`GMIBaseConfig.modelCallAdditions`');
    expect(doc('src/cognition/substrate/IGMI.ts')).toContain('modelCallAdditions?:');
  });
});
