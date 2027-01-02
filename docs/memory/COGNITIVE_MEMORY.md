---
description: "Cognitive memory for AI agents: Ebbinghaus decay, HEXACO-modulated encoding, Baddeley working memory, ACT-R spreading activation, 8 neuroscience-grounded mechanisms. 85.6% on LongMemEval-S, 70.2% on LongMemEval-M."
keywords: [cognitive memory ai, llm memory architecture, ebbinghaus decay, hexaco personality, baddeley working memory, longmemeval, agent memory, semantic memory, episodic memory]
---

# Cognitive Memory System

> **Memory benchmarks (full N=500, `gpt-4o` and `gpt-5-mini` readers routed per question type):** **85.6% on LongMemEval-S** at $0.0090 per correct; with `gpt-4o` reading every question, the same retrieval scores 84.2%, level with Mastra Observational Memory (84.23%). **70.2% on LongMemEval-M** on the 1.5M-token / 500-session haystack variant. Competitive with the strongest published M results in the LongMemEval paper ([Wu et al., ICLR 2025](https://arxiv.org/abs/2410.10813): round Top-5 65.7%, session Top-5 71.4%, round Top-10 72.0%). [Benchmarks](https://docs.agentos.sh/benchmarks) · [Run JSONs](https://github.com/framerslab/agentos-bench/tree/master/results/runs) · [SOTA writeup](https://agentos.sh/en/blog/agentos-memory-sota-longmemeval/)

:::tip See also
[HEXACO Personality](./HEXACO_PERSONALITY.md) for the trait-by-trait reference covering encoding weights, working-memory capacity, prompt formatting, observer/reflector bias, and runtime self-modification. See also [Stacked GraphRAG & Entity-Graph Activation](./STACKED_GRAPHRAG.md) for Layer 1 entity-graph activation and Layer 2 per-scope GraphRAG configuration and guarantees.
:::

![CognitiveMemoryManager architecture: orchestrator dispatches to 8 subsystems, each backed by its substrate](/img/diagrams/cognitive-memory-architecture.svg)

---

## Why memory should forget

A pure vector-similarity memory — embed every message, return the cosine-nearest neighbors at retrieval — works for a few thousand turns. Past that scale, undifferentiated retrieval treats every recorded experience as equally available, equally trustworthy, and equally relevant. The cognitive-science literature treats forgetting as the mechanism by which what mattered yesterday continues to matter today, not as a bug to be patched out. AgentOS encodes that principle directly: traces decay, retrieval bias shifts with mood, and consolidation rewrites the store between turns.

The cognitive memory system in AgentOS is built on that argument. Encoding strength is set per-trace, modulated by the personality traits of the agent doing the encoding and by the emotional intensity of the moment ([Brown & Kulik, 1977](https://psycnet.apa.org/record/1977-29748-001) on flashbulb memories; [Yerkes & Dodson, 1908](https://onlinelibrary.wiley.com/doi/abs/10.1002/cne.920180503) on the inverted-U arousal curve). Strength then decays exponentially with time on Hermann Ebbinghaus's 1885 forgetting curve `S(t) = S₀ · e^(-Δt / stability)`, and each successful retrieval grows the stability (the desirable-difficulty effect: weaker traces gain more). Working memory is bounded by [Baddeley's slot model](https://www.sciencedirect.com/science/article/pii/S1364661303002479): seven slots, one more or one fewer by traits, between five and nine. Retrieval composites six signals — vector similarity, current strength, recency, emotional congruence with the agent's mood, graph spreading-activation in the [ACT-R](https://act-r.psy.cmu.edu/) tradition (Anderson, 1983), and importance. The graph itself learns: co-retrieval of two traces tightens the edge between them via Hebbian weight updates ("neurons that fire together wire together").

:::tip Eight cognitive mechanisms layered on top
On top of the encoding/decay/retrieval substrate, the runtime ships eight optional neuroscience-grounded mechanisms — reconsolidation, retrieval-induced forgetting, involuntary recall, metacognitive feeling-of-knowing, temporal gist, schema encoding, source-confidence decay, and emotion regulation. All HEXACO-personality-modulated and individually configurable via `cognitiveMechanisms` on [`CognitiveMemoryConfig`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/config.ts). See the [Mechanism Implementation Reference](#mechanism-implementation-reference) below for hook points, APIs, and testing.
:::

## What it actually does, in five lines

- **Encoding** is shaped by the agent's HEXACO personality traits ([Ashton & Lee, 2007](https://doi.org/10.1177/1088868306294907)) and current 3-axis affect state (`valence`, `activation`, `assertiveness`; Mehrabian & Russell, 1974; [Russell & Mehrabian, 1977](https://doi.org/10.1016/0092-6566(77)90037-X))
- **Forgetting** follows the Ebbinghaus exponential decay curve, with retrieval-induced reinforcement via spaced repetition
- **Retrieval** combines six weighted signals (strength, embedding similarity, recency, emotional congruence, graph activation, importance) into a composite score
- **Working memory** enforces Baddeley's slot-based capacity limits (7±2), modulated by traits
- **Consolidation** runs periodically to prune weak traces, link related traces in the graph, summarize clusters into schemas, resolve contradictions, and reinforce traces due for review

Core encoding, decay and retrieval make no LLM call with the `keyword` feature detector (retrieval embeds the query). In the Batch-2 layer, the observer and reflector run only when their config carries an `llmInvoker`. The memory graph is on unless `graph.disabled` is `true`, and with a graph (or a `consolidation` config) the manager builds the consolidation pipeline and starts its hourly timer unless `consolidation.enabled` is `false`. The manager takes its vector store and knowledge graph as interfaces, so the same calls run over any implementation of them.

### Cognitive science foundations

Each model below has a one-to-one analogue in the source. The point of the table is not to claim the runtime "uses" these papers in the loose sense — the point is that the constants, formulas, and weights you'll see in the code lines below come straight from this literature.

| Model | Reference | Application in AgentOS |
|-------|-----------|----------------------|
| Multi-store memory | [Atkinson & Shiffrin, 1968](https://en.wikipedia.org/wiki/Atkinson%E2%80%93Shiffrin_memory_model) | Sensory input → working memory → long-term memory pipeline |
| Working memory model | [Baddeley & Hitch, 1974](https://www.sciencedirect.com/science/article/pii/S0079742108604521); Baddeley 2003 | Slot-based capacity limits (7±2) with activation levels |
| LTM taxonomy | [Tulving, 1972](https://psycnet.apa.org/record/1973-08477-001) | Episodic / semantic / procedural / prospective memory types |
| Forgetting curve | [Ebbinghaus, 1885](https://www.gutenberg.org/files/55518/55518-h/55518-h.htm) | `S(t) = S₀ · e^(-Δt / stability)` exponential decay |
| Arousal curve | [Yerkes & Dodson, 1908](https://onlinelibrary.wiley.com/doi/abs/10.1002/cne.920180503) | Encoding quality peaks at moderate arousal (inverted-U) |
| Flashbulb memories | [Brown & Kulik, 1977](https://psycnet.apa.org/record/1977-29748-001) | High-emotion events create vivid, persistent traces |
| Mood-congruent encoding | [Bower, 1981](https://psycnet.apa.org/doi/10.1037/0003-066X.36.2.129) | Content matching current mood valence encodes more strongly |
| 3-axis affect (`valence`, `activation`, `assertiveness`) | Mehrabian & Russell, 1974; [Russell & Mehrabian, 1977](https://doi.org/10.1016/0092-6566(77)90037-X) | Three-factor affective coordinates stored on each trace and normalized via `AffectState` / `normalizeAffectState` |
| Spreading activation | [Anderson, 1983](https://psycnet.apa.org/record/1984-00248-001) (ACT-R) | BFS through associative graph with activation decay |
| Hebbian learning | [Hebb, 1949](https://en.wikipedia.org/wiki/Organization_of_Behavior) | Co-retrieval strengthens graph edges |
| HEXACO personality | [Ashton & Lee, 2007](https://doi.org/10.1177/1088868306294907) | Trait-driven encoding weights and memory capacity modulation |
| Source-monitoring framework | [Johnson, Hashtroudi & Lindsay, 1993](https://psycnet.apa.org/record/1993-18254-001) | Different memory sources decay at different rates (provenance-aware) |
| HyDE retrieval | [Gao et al., 2022](https://arxiv.org/abs/2212.10496) | Generate hypothetical answer, embed *that*, search for matches |
| GraphRAG | [Microsoft Research, 2024](https://arxiv.org/abs/2404.16130) | Entity-graph + community summaries for multi-hop retrieval |
| Generative agents | [Park et al., 2023](https://arxiv.org/abs/2304.03442) | Persona + memory + reflection as the long-running agent pattern |
| CoALA framework | [Sumers et al., 2023](https://arxiv.org/abs/2309.02427) | Cognitive architectures for language agents — episodic / semantic / procedural memory typology |

---

## Architecture

**Per-turn data flow (GMI integration):**

```
User message arrives
  1. assembleForPrompt — retrieve() (vector store + 6-signal composite score), then
                         token-budgeted context assembly → the prompt's retrieved
                         context, in front of the user's message (recalled before the
                         first model call; every model call of the turn carries the block)
  2. [LLM generates the response; tool rounds run]
  3. observe() + encode() — after the turn: the user's message, then the reply
                         (personality-modulated strength)

Outside the turn:
  - checkProspective   — time/event/context triggers, for the host to check directly
                         (assembleForPrompt also checks them each turn)
  - runConsolidation   — periodic background sweep (timer-based when consolidation is enabled)
```

### Hybrid Recall: Architecture, Defaults & Configuration

Pure vector search (`retrieval: 'dense'`) matches paraphrased meaning (`30–31 / 32` on our zero-overlap paraphrase suite) while occasionally blurring exact identifiers, SKUs, dates, and error strings; pure keyword search catches exact strings (`14 / 32` on paraphrases). **Hybrid Recall** (`memory.recall.retrieval: 'hybrid'`) executes **parallel local retrieval legs** over the same SQLite, PostgreSQL, or custom store from **one** query embedding and zero external search or rerank vendor calls after embedding when `rerank` is `'none'` or `'local'` *(opting into `rerank: { kind: 'llm', ... }` invokes your configured judge model)*:

1. **Dense semantic leg** — cosine vector search scored by the cognitive composite (`similarity`, Ebbinghaus `strength`, `recency`, 3-axis affect `emotionalCongruence`, and `importance`, plus optional `graphActivation` when enabled; or pure cosine under `order: 'relevance'`).
2. **Lexical exact-words leg** — full-text lexical search (`FTS5` or `FTS4` on SQLite by adapter, `tsvector` on PostgreSQL, or an in-process lexical fallback when no SQL `Brain` store is attached), plus a dedicated exact-words reserve slot on memory questions.
3. **Recency leg** — recent traces so newly established context stays represented.
4. **Optional Layer-2 GraphRAG leg (`graphRag: true`)** — per-scope entity and relationship expansion ([`STACKED_GRAPHRAG.md`](./STACKED_GRAPHRAG.md)), appended as a fourth RRF list when enabled.

After the active legs complete, the pipeline fuses and deduplicates candidates via **Reciprocal Rank Fusion (`RRF`)**, optionally re-orders the fused pool in-process with the **`$0` local ONNX cross-encoder worker pool** (`0.7 × normalized fused + 0.3 × cross-encoder`), and finally expands top conversational hits with **`±1` adjacent turns** (`neighborExpansion: {}`) inside the `6,400`-token (`≤ 20%` model context) recall budget.

**Is Hybrid Recall on by default?** No — `gmi({ memory: true })` and `gmi({ cognition: 'full' })` default to `retrieval: 'dense'`, `rerank: 'none'`, and `neighborExpansion: undefined` for backward compatibility. Enable the full Hybrid Recall stack via `memory.recall`:

```typescript
import { gmi } from '@framers/agentos';

const assistant = gmi({
  model: 'openai:gpt-4o-mini',
  cognition: 'full',
  memory: {
    store: { path: './assistant-memory.sqlite' },
    embedding: { provider: 'openai', model: 'text-embedding-3-small' },
    recall: {
      retrieval: 'hybrid',          // default is 'dense'
      neighborExpansion: {},        // pulls ±1 adjacent user/assistant turn context
      // Optional $0 local ONNX cross-encoder reranker (pinned 40-char HF commit SHA):
      // rerank: { kind: 'local', model: 'cross-encoder/ms-marco-MiniLM-L6-v2', revision: '233902d25c440f23af6f7d6e94d2946bac0bee0a' },
    },
  },
  learning: { agentKey: 'support-assistant', mode: 'off' },
});
```

---

## Memory Types

Based on Tulving's long-term memory taxonomy with extensions:

| Type | Cognitive Model | AgentOS Usage | Example |
|------|----------------|---------------|---------|
| `episodic` | Autobiographical events | Conversation events, interactions | "User asked about deployment on Tuesday" |
| `semantic` | General knowledge/facts | Learned facts, preferences, schemas | "User prefers TypeScript over Python" |
| `procedural` | Skills and how-to | Workflows, tool usage patterns | "To deploy, run the deployment pipeline" |
| `prospective` | Future intentions | Goals, reminders, planned actions | "Remind user about the PR review" |
| `relational` | Relationship knowledge | Trust signals, boundaries, emotional bonds | "User asked not to be contacted after 9pm" |

---

## Memory Scopes

Each trace is scoped to control visibility and ownership:

| Scope | Visibility | Persistence | Use Case |
|-------|-----------|-------------|----------|
| `thread` | Single conversation | Conversation lifetime | In-conversation working context |
| `user` | All conversations with a user | Long-term | User preferences, facts, history |
| `persona` | All users of a persona | Long-term | Persona's learned knowledge |
| `organization` | All agents in an org | Long-term | Shared organizational knowledge |

Collections in the vector store are named `{prefix}_{scope}_{scopeId}` (default prefix: `cogmem`).

---

## The MemoryTrace Envelope

Every memory is wrapped in a [`MemoryTrace`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/types.ts), the envelope carrying content, provenance, emotional context, and decay parameters:

| Field Group | Key Fields | Purpose |
|-------------|-----------|---------|
| **Identity** | `id`, `type`, `scope`, `scopeId` | Classification and routing |
| **Content** | `content`, `structuredData`, `entities`, `tags` | The actual memory data |
| **Provenance** | `sourceType`, `sourceId`, `confidence`, `verificationCount`, `contradictedBy` | Source monitoring to prevent confabulation |
| **Emotional Context** | `valence`, `arousal`, `dominance`, `intensity`, `gmiMood` | 3-axis affect (`valence`, `activation`, `assertiveness`) snapshot at encoding time (legacy `arousal`/`dominance` field names accepted alongside `AffectState`) |
| **Decay Parameters** | `encodingStrength` (S0), `stability` (tau), `importance`, `retrievalCount`, `accessCount`, `lastAccessedAt` | Ebbinghaus curve inputs |
| **Spaced Repetition** | `reinforcementInterval`, `nextReinforcementAt` | Interval doubling schedule |
| **Graph** | `associatedTraceIds` | Links to related traces |
| **Trust** | `policy` | Whether the trace may be used for authorization, personalization or fact claims |
| **Lifecycle** | `createdAt`, `updatedAt`, `consolidatedAt`, `isActive` | Timestamps and soft-delete flag |

Source types: `user_statement`, `agent_inference`, `tool_result`, `observation`, `reflection`, `external`, `fact_graph`, `typed_network`, `retrieved_document`, `human_approval`, `identity_provider`, `system_config`, `external_api`, `memory_summary`.

---

## Encoding Model

Source: `src/cognition/memory/core/encoding/EncodingModel.ts`

Encoding decides **how hard a new trace gets stamped in**. Four cognitive mechanisms compose into one strength score:

### 1. HEXACO Personality -> Encoding Weights

Each HEXACO trait modulates attention to specific content features:

| Trait | Attention Weight | Formula | Effect |
|-------|-----------------|---------|--------|
| Openness | `noveltyAttention` | `0.3 + O * 0.7` | High O notices novel, creative content |
| Conscientiousness | `proceduralAttention` | `0.3 + C * 0.7` | High C notices procedures, structure |
| Emotionality | `emotionalSensitivity` | `0.2 + E * 0.8` | High E amplifies emotional content |
| Extraversion | `socialAttention` | `0.2 + X * 0.8` | High X notices social dynamics |
| Agreeableness | `cooperativeAttention` | `0.2 + A * 0.8` | High A notices cooperation cues |
| Honesty | `ethicalAttention` | `0.2 + H * 0.8` | High H notices ethical/moral content |

The **composite attention multiplier** starts at 0.5 and adds, for each detected feature, its weight times 0.15 (novelty, procedure) or 0.10 (emotion, social, cooperation, ethics), plus 0.15 for a contradiction and `topicRelevance × 0.15`, capped at 1.0.

### 2. Yerkes-Dodson Arousal Curve

Encoding quality peaks at moderate arousal (inverted U):

```
f(a) = 1 - 4 * (a - 0.5)^2

where a = arousal normalised to [0, 1]
```

Returns a multiplier in `[0.3, 1.0]`, peaking at `a = 0.5`. Very low arousal (bored) and very high arousal (panicked) both impair encoding.

### 3. Mood-Congruent Encoding

Content whose emotional valence matches the current mood is encoded more strongly:

```
boost = 1 + max(0, currentValence * contentValence) * emotionalSensitivity * 0.3
```

Positive product means mood and content are congruent (both positive or both negative).

### 4. Flashbulb Memories

When emotional intensity exceeds the threshold (default: 0.8), the memory becomes a **flashbulb memory**:

- Strength multiplier: `2.0x` (default)
- Stability multiplier: `5.0x` (default)

These model the vivid, persistent memories formed during highly emotional events (Brown & Kulik, 1977).

### Composite Encoding Strength

```
S₀ = min(1.0, base * arousalBoost * emotionalBoost * attentionMultiplier * congruenceBoost * flashbulbBoost)
```

Default `base = 0.5`. The stability (time constant for decay) is computed as:

```
stability = baseStabilityMs * (1 + S₀ * 6) * flashbulbStabilityMultiplier
```

Default `baseStabilityMs = 3,600,000` (1 hour). Stronger memories are inherently more stable.

---

## Content Feature Detection

The encoding model needs to know **what features** the content contains. Three detection strategies are available:

| Strategy | LLM calls | Behavior |
|----------|-----------|----------|
| `keyword` | 0 | Keyword rules |
| `llm` | 1 per encode | The model classifies the content; `featureDetectionLlmInvoker` is required, and the detector throws without it |
| `hybrid` | 0 | Keyword rules on encode; its LLM path (`detectWithLlm()`) has no caller in the runtime |

Detected features ([`ContentFeatures`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/types.ts)): `hasNovelty`, `hasProcedure`, `hasEmotion`, `hasSocialContent`, `hasCooperation`, `hasEthicalContent`, `hasContradiction`, `topicRelevance`.

Configure via `featureDetectionStrategy` in [`CognitiveMemoryConfig`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/config.ts).

---

## Forgetting & Decay

Source: `src/cognition/memory/core/decay/DecayModel.ts`

### Ebbinghaus Forgetting Curve

Memory strength decays exponentially over time:

```
S(t) = S₀ * e^(-dt / stability)

where:
  S₀       = initial encoding strength
  dt       = time elapsed since last access (ms)
  stability = time constant (ms); grows with each retrieval
```

### Spaced Repetition

Each successful retrieval updates the trace via the **desirable difficulty** effect:

- **Difficulty bonus**: `max(0.1, 1 - currentStrength)` — weaker memories get larger stability boosts
- **Diminishing returns**: `1 / (1 + 0.1 * retrievalCount)` — logarithmic saturation
- **Emotional bonus**: `1 + intensity * 0.3` — emotional memories consolidate faster
- **Growth factor**: `(1.5 + difficultyBonus * 2.0) * diminish * emotionalBonus`
- **Interval doubling**: `reinforcementInterval *= 2` after each retrieval
- **Strength**: `encodingStrength + 0.1`, capped at 1.0

### Interference

`computeInterference()` computes interference between a new trace and existing traces above the similarity threshold (default 0.7): a retroactive strength reduction for each old trace (0.15 at similarity 1.0) and a proactive reduction for the new one (capped at 0.3). The memory manager does not call it, so encoding applies no interference.

### Pruning

Traces with `currentStrength < pruningThreshold` (default: 0.05) are soft-deleted during consolidation, **unless** their emotional intensity exceeds 0.3 (emotional memories are protected from pruning).

The retention sweeps of `MemoryLifecycleManager` read traces through a vector store's `scanByMetadata()`; on a store without it they cannot enumerate traces.

---

## Retrieval Priority Scoring

Source: `src/cognition/memory/core/decay/RetrievalPriorityScorer.ts`

Retrieval combines six signals into a composite score:

| Signal | Weight | Range | Computation |
|--------|--------|-------|-------------|
| `strength` | 0.25 | 0-1 | `S₀ * e^(-dt / stability)` |
| `similarity` | 0.35 | 0-1 | Cosine similarity from vector search |
| `recency` | 0.10 | 0-1 | `e^(-elapsed / recencyHalfLifeMs)` |
| `emotionalCongruence` | 0.15 | 0-1 | `max(0, moodValence * traceValence)` |
| `graphActivation` | 0.10 | 0-1 | Spreading activation score (0 without graph) |
| `importance` | 0.05 | 0-1 | `confidence * 0.5 + 0.5` |

**Composite score:**

```
score = clamp(0, 1,
  w_str * strengthScore +
  w_sim * similarityScore +
  w_rec * recencyNorm +
  w_emo * emotionalNorm +
  w_graph * graphActivation +
  w_imp * importanceScore
)
```

Setting `neutralMood: true` in retrieval options disables emotional congruence bias (useful for factual lookups).

A recall's `scoringWeights` replace these weights for that call, a key it leaves out keeping its default, in the store's ranking and in the memory graph's re-score of the traces the dense leg's [spreading activation](#spreading-activation) reaches, so an ablation that zeroes a signal holds for every trace of the recall; releases before `recall.order` re-scored them on the default weights whatever the call passed. A manager whose `recall.order` is `'relevance'` ranks its dense leg on similarity alone, with a neutral mood, where the call passes no `scoringWeights` or `neutralMood` of its own ([Order](#recall)).

### Tip-of-the-Tongue Detection

Traces with high vector similarity (>0.6) but low strength (<0.3) or low confidence (<0.4) are returned as [`PartiallyRetrievedTrace`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/types.ts) — the agent "almost" remembers them. These include `suggestedCues` (tags) to help the user provide more context.

---

## Filing and Recalling at a Given Time

A host that files a past conversation (an import, a migration, a replay of stored chats) passes each turn's own time as `at`, in Unix milliseconds: on the options of `encode()`, and in the retrieval options (`CognitiveRetrievalOptions`) that `retrieve()` and `assembleForPrompt()` take. Unset, it is `Date.now()`, so a call without it files and recalls as before.

```typescript
// A statement made on 20 May 2023, filed today:
await manager.encode('I moved to Lisbon last week.', mood, gmiMood, {
  scope: 'user',
  scopeId: userId,
  at: Date.UTC(2023, 4, 20),
});

// The question, asked on 30 May 2023:
const context = await manager.assembleForPrompt('Where do I live now?', 6400, mood, {
  scopes: [{ scope: 'user', scopeId: userId }],
  at: Date.UTC(2023, 4, 30),
});
// The statement's line reads `10 days ago, 2023-05-20`.
```

The manager reads two clocks:

| Clock | What reads it |
|---|---|
| The call's time: `at`, else `Date.now()` | At a write: the trace's `createdAt`, `provenance.sourceTimestamp` and first `lastAccessedAt`, and the `createdAt` of its memory graph node. At a recall: the store's scoring (strength and recency, [Retrieval Priority Scoring](#retrieval-priority-scoring)) and its tip-of-the-tongue check; the dense leg's trust-policy check (`usableFor`, whose reverification window counts from `sourceTimestamp`); under `recall.retrieval: 'hybrid'`, the other legs' trust-policy check, the scores of what only they found and the time of a supplied candidate with no `createdAt`; the access the recall records on its five best traces; and the age of each line of the block ([Trace Lines](#trace-lines)), which a rendering again at a smaller budget (`reassembleForBudget()`) keeps. |
| The wall clock: `Date.now()` | `updatedAt`, timings, coordination fences, durability stamps, working memory, prospective memory, the reranker's back-off, consolidation and the cognitive mechanisms. They record when the process wrote, not when the words were said. |

Consolidation and the mechanisms that age a trace measure from the wall clock to the times `at` set. Consolidation's decay sweep (`runConsolidation()`, and its timer unless `consolidation.enabled` is `false`) reads each trace's strength at `Date.now()`, decayed from its `lastAccessedAt`; temporal gist, involuntary recall and the feeling-of-knowing's `~N days ago` compare `Date.now()` with `createdAt`. A trace filed at a past `at` is as old to them as that time. At the sweep's next run it is pruned when its strength has decayed below the pruning threshold, unless its emotional intensity is 0.3 or more or a recall with no `at` has refreshed its last access first; at gist's next cycle, with the cognitive mechanisms on, its content is rewritten once it is past gist's age threshold and retrieved fewer times than gist's `minRetrievalCount`.

A store opened afresh over a Brain loads the Brain's 1,000 traces newest by `createdAt` at its first recall ([Loading and moving one scope](#loading-and-moving-one-scope)), and `at` sets `createdAt`, so after a restart a trace filed at a past `at` loads only while it is among them, though it was filed minutes before. A host that files past conversations into a Brain holding more than 1,000 traces calls `manager.getStore().hydrateScope(scope, scopeId)` for each scope it serves, which loads that scope's 1,000 newest by `createdAt`.

On `agent({ runtime: 'gmi' })` a session turn names its time with `at` on `send()` and `stream()` ([GMIs from agent()](../GMI.md#gmis-from-agent)). The GMI hands it to the manager as the `at` of the turn's recall before its first model call, of the block of each model hop (a fallback hop's block rendered again for a smaller context keeps the turn's ages), and of the filing of the turn's two sides, the person's words and the reply. The memory hooks are told it as `context.at`, and a `souledAgent()` files its own store's rows at it, dates each row its provider recalls from it and records that recall's access at it. A turn that names no time runs now. A GMI agent's store over `memory.store` loads the Brain's 1,000 newest traces at its first read and, when a session opens, the 1,000 newest of each of the session's own two scopes ([GMIs from agent()](../GMI.md#gmis-from-agent)), each by `createdAt`; a `souledAgent()`'s mind loads each person's key at their first turn of a session, that key's 1,000 newest. So after a restart, under the default `recall.retrieval: 'dense'`, a turn a session filed at a past `at` is recalled only while its traces are among those loaded. Under `recall.retrieval: 'hybrid'` the exact-words leg reads the Brain's full-text index and loads the traces it finds, so such a trace can still be recalled by its words.

An access at a time before a trace's last access, as when a replay asks an earlier question after a later one, leaves `lastAccessedAt` where it is, and the next reinforcement stays due an interval after it: a replay never moves a trace's clock back. The trace's strength at that time reads no decay (the elapsed time is clamped at 0), and the access still counts. The Brain's `last_accessed` column keeps the later time too, whichever store writes the access. Two recalls of one trace through the `Memory` facade that overlap each count, whichever writes first: each writes the row only while it holds the retrieval count and last access the recall read, and otherwise reads the row again and records its access on what the other stored, so the row ends with both retrievals, the later time and a decay state that carries both. A trace whose row changes under each of ten such writes keeps what the other recalls stored, and `memory.recall_access_unrecorded` logs how many traces a recall left so. A memory filed at a time after the recall's own reads as ahead of it: `in 5d, 2023-05-30`.

An `at` that is not a finite number (`NaN`, `Infinity`, a string, `null`) is refused with a `TypeError` that names `at`. A `RangeError` that names it refuses a time that is not a whole number of milliseconds (float seconds times 1000: the Brain's time columns hold integers, and Postgres refuses a fraction there), one at or before the epoch, and one more than a day after the wall clock. Words are never said in the future; a day leaves room for a host whose clock runs ahead, and the bound refuses a time in microseconds passed as milliseconds, which a recall would otherwise set as its traces' last access, for the later-access rule to keep through every later access. Each is refused before anything is filed or recalled.

---

## Working Memory (Baddeley's Model)

Source: `src/cognition/memory/core/working/CognitiveWorkingMemory.ts`

Working memory is a **slot-based, capacity-limited** buffer that tracks what the agent is currently "thinking about."

### Capacity

Base capacity follows Miller's number (7), modulated by personality:

- High openness (>0.6): **+1 slot** (broader attention span)
- High conscientiousness (>0.6): **-1 slot** (deeper focus per item)
- Result clamped to `[5, 9]` (Miller's 7 plus/minus 2)

### Slot Mechanics

Each [`WorkingMemorySlot`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/types.ts) tracks:

| Field | Range | Purpose |
|-------|-------|---------|
| `activationLevel` | 0-1 | How "in focus" this item is |
| `attentionWeight` | 0-1 | Proportional share of attention (normalised) |
| `rehearsalCount` | 0+ | Maintenance rehearsal bumps (+0.15 per rehearse) |
| `enteredAt` | Unix ms | When the trace entered working memory |

### Activation Lifecycle

1. **Focus**: `focus(traceId, initialActivation)` adds a slot (default activation 0.8). The manager focuses each new trace at its encoding strength and each of the top five retrieved traces at its retrieval score. At capacity, the lowest-activation slot is evicted first.
2. **Rehearsal**: `rehearse(slotId)` bumps activation by 0.15 (capped at 1.0).
3. **Decay**: Each `retrieve()` lowers every slot's activation by `activationDecayRate` (default 0.1).
4. **Eviction**: Slots below `minActivation` (default 0.15) are evicted. The `onEvict` callback can encode evicted items back to long-term memory.

### Prompt Formatting

`formatForPrompt()` outputs slots sorted by activation:

```
- [ACTIVE] mt_1234 (activation: 0.85)
- [fading] mt_1235 (activation: 0.52)
- [weak]   mt_1236 (activation: 0.20)
```

---

## Memory Store

Source: `src/cognition/memory/retrieval/store/MemoryStore.ts`

The [`MemoryStore`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/store/MemoryStore.ts) wraps [`IVectorStore`](https://github.com/framerslab/agentos/blob/master/src/core/vector-store/IVectorStore.ts) + [`IKnowledgeGraph`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/graph/knowledge/IKnowledgeGraph.ts) into a unified persistence layer:

- **Store**: Embeds content via [`IEmbeddingManager`](https://github.com/framerslab/agentos/blob/master/src/core/embeddings/IEmbeddingManager.ts), upserts into vector store, records as episodic memory in knowledge graph
- **Query**: Vector search -> decay-aware scoring -> tip-of-the-tongue detection
- **Access tracking**: Updates spaced repetition parameters on each retrieval
- **Soft delete**: Sets `isActive = false` and keeps the Brain row as a tombstone; the trace leaves every vector index and its episodic copy leaves the knowledge graph ([Deleting traces](#deleting-traces))

### Access state across restarts

With a Brain attached (`CognitiveMemoryConfig.brain`), `store()` writes each trace's row and every access updates it. An access writes `last_accessed`, `retrieval_count` and `strength`, and merges the trace's stability, access count, reinforcement interval and next reinforcement time into the row's metadata JSON under `decay`, the object the `Memory` facade, its consolidation and the memory tools read and write; the row's other keys stay. Another writer can change that object while a store holds the trace: the `Memory` facade's recall or feedback on the same Brain, another store on the same Brain, a consolidation merge. An access that finds the row's `decay` changed since the store took the trace or last wrote the row counts the store's accesses since then on top of the row's state and its three columns, and the store's copy of the trace takes the result, so the other writer's reinforcement or penalty stays. A change the store made to its copy in memory alone since then (retrieval-induced forgetting, a consolidation's source-confidence decay) gives way to the row's state in that case. A store that loads the row, after a restart or in another process, reads them back, so a trace keeps every reinforcement, and the consolidation's spaced-repetition sweep reinforces the traces whose next reinforcement time has passed. The merge is a compare-and-set on the JSON text the access read. When another writer changes the row in between, the access reads it again, and after a second lost race it writes the three columns alone; a row whose metadata is not a JSON object keeps it and gets the three columns.

With no Brain, the vector store is the store's only record. Each vector document's metadata carries the trace's stability, access count, reinforcement interval and next reinforcement time, and a store started later over the same vector store (a durable index after a restart) restores them with the trace, through `getByScope()` and through `query()`. A document that holds no interval restores with one hour, which the trace's next access doubles. With no trace of the scope cached, `getByScope()` reads the index with a zero vector of the embedding model's size, as the embedding manager reports it (`getEmbeddingDimension()`) or as one probe embedding measures it, since an index refuses a query vector of another size; the traces restore whatever size the model returns (768 for `nomic-embed-text`, 1536 for `text-embedding-3-small`).

`persistAccessState: false` (on `CognitiveMemoryConfig`, and `memory.persistAccessState` on `gmi()`) restores the earlier behaviour for one release of before-and-after measurement. An access then writes the three columns alone, and a load gives the access count 0, the reinforcement interval one hour and the stability `store()` wrote; with no Brain, the vector metadata carries no schedule, and a trace restored from it has no next reinforcement time and the interval 0 through `getByScope()` or one hour through `query()`.

### Loading and moving one scope

A store using whole-Brain hydration loads its 1,000 most recent traces at first recall, whatever their scope, newest first by `createdAt`. On the in-process vector index that `agent()` and `gmi()` build, two traces of a scope that a recall scores equally on every signal come back in the order the store loaded them. Traces stored in the same millisecond load by id, compared character code by character code (`B` before `a`), on SQLite and on PostgreSQL alike (there under the `C` collation, since a database's default collation sorts by language), so every load of the same traces gives two equally scored ones one order in the block. `MemoryStore.hydrateScope(scope, scopeId, limit?)` loads one scope's most recent traces by the `scope_id` column, 1,000 by default, in the same order, and skips the traces the store holds already, so a returning user's older memories are recallable however many traces other scopes hold. It returns how many traces it loaded, and refuses a `limit` that is not a positive integer with a `RangeError`. A souled agent's GMI memory loads a person's key this way, the rows it filed itself alone, as the first turn of each session opening begins, and never the brain's newest traces: a person with more than 1,000 of its traces has the older ones in a turn's recall only by their words (`recall.retrieval: 'hybrid'`). It reads by the column, so a row a release older than the column wrote since the Brain opened, which holds `''` there until the next open files it, is loaded by the whole-brain hydration while it is among the brain's 1,000 most recent.

**Changing embedding dimensions.** When you reopen a souled agent with a `memory.embedding` model of another vector size, the agent skips incompatible vectors during the user's load. Dense recall omits those rows. Hybrid recall (`recall.retrieval: 'hybrid'`) can still retrieve them by their words. Export, correction, retention and deletion still reach them. The load leaves the stored text and vectors intact, makes no embedding call for them and logs their count in `memory.vectors_unfit`.

`MemoryStore.refileScope(scope, fromScopeId, toScopeId)` moves one scope id's traces to another, as a host does once when it starts passing an organization id: a learner under a namespace reads `user:<namespace>/<userId>`, not the plain form filed before. Every Brain row filed under the old id moves (`scope_id` and the metadata's `scopeId`), soft-deleted rows included, so a later delete of the new id finds them all. Each live trace the store holds moves with its vector document, from the old collection into the new one, with the vector the store holds, the one its Brain row or the index holds, or a new embedding of its text. A trace the store does not hold leaves the old collection, and a store files it in the new one when it loads it (`hydrateScope`, or the whole-brain hydration). A live trace's knowledge-graph copy moves where the graph holds one; a trace with no copy gets none. With no Brain, the old collection is walked from its start as `deleteScope` walks it, and the documents another store filed into a durable index before a restart move too; a stale document there, of a trace the store holds under another scope, is deleted from it, as `deleteScope` deletes one. Each Brain row's metadata is written with a compare against what the move read, so a write another writer makes to the row meanwhile, such as a facade's recall or feedback, is read again and kept. A hydration of this store, or of another store on the same Brain in this process, that read a row before the move reads it again before it loads it, so the trace loads under the new id. It returns the number of traces it moved. An empty scope id on either side is refused with a `TypeError`, so a caller's missing id never moves the traces filed under no scope id or files a scope's traces under none. Each trace's row moves before its vector document, as a Brain's re-file moves its rows: a store on the same Brain or vector index that reads the new id meanwhile finds no document there yet, where a document whose row still named the old id would read as stale, and such a read deletes a stale document. It throws when a live trace's vector cannot be embedded or written into the new collection, or when a row changes under each of three reads; the traces moved before it stay moved, and a call made again moves the rest. A trace whose vector could not be written has its row under the new id already, and the store reads it under neither id until that call moves its vector. A trace the store holds under the old id whose row another store or process moved to another scope or a third id, or deleted for good, before this move or while it runs, stays as the store holds it, and the move does not count it: the words of a deleted trace go into no collection.

A document the index fails to delete from the old collection stays there, with a warning. Recall under the old id skips it, and a delete of the old id leaves the trace and deletes the document: `query()`, `getByScope()` and the collection walk of `deleteScope` and `refileScope` read a document as its trace only when the store does not hold the trace under another scope than the document's collection. Another store open on the same Brain keeps what it holds under the old id until it re-files the scope itself or loads it again, and meanwhile none of its reads return the trace under the old id, since the trace's row is filed under the new one (the next section). Its `deleteScope` of the old id leaves that trace too: the trace is the new id's.

### The written form of a plain id, and a Brain's re-file

Where a learning layer exists, a plain id that holds a `/`, a `%` or a `:` is written percent-encoded in every `user` and `persona` scope id (`encodeURIComponent`, with a lone surrogate written `%u` and four uppercase hexadecimal digits), and every other id keeps its form: `team/ana` is written `team%2Fana`, `a:b` is written `a%3Ab`, and `ana` stays `ana`. A `persona` id is split at its last `::`, and each part is encoded on its own. The rule lives in [`scopeIdForm.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/store/scopeIdForm.ts) (`encodeScopeIdPart`, `encodePlainScopeId`); an encoded id holds a `%` and an unchanged one holds none, so no two ids share a written form.

The first time a layer opens a Brain (`CognitiveMemoryManager.ensureEncodedScopeIds`, `Memory.ensureEncodedScopeIds`), `refileBrainScopeIds` re-files the Brain's plain `user` and `persona` scope ids that hold one of the three characters, in one transaction that writes the record `brain_meta (brain_id, 'scope_id_form', 'encoded')` whatever the Brain holds. Every row moves, its `scope_id` and its metadata's `scopeId` together, soft-deleted rows included, and a row a release older than the `scope_id` column wrote since the Brain opened is filed first, so it moves with the rest. The knowledge-graph memory nodes the Brain holds under such an id (a trace's copy, and a copy whose trace is gone) move in the same transaction, their stored context and their participants, and keep their relations. Each row and node is written with a compare against what the re-file read, so on Postgres a write another process commits meanwhile is read again and kept. On Postgres the transaction also takes an advisory lock on the brain first, so two processes that open one Brain together re-file it once. The SQLite re-files of one process take turns; a second process's transaction on the same file fails, and a later call finds the record. A Brain that holds the record is left as it is. Once the record is written, a scope id that holds a `/` is a layer's namespaced id: `team/ana` names user `ana` of namespace `team`.

Once the re-file has committed, every live `MemoryStore` in this process on the same Brain (a handle opened on the same file, the same connection string or the same adapter) moves what it holds of the traces the re-file moved, and of those alone. A trace it holds under the old id moves with its vector document, and its knowledge-graph copy is recorded again under the new id where its graph holds the copy under another (an in-memory or a Neo4j graph); one whose row is gone by then, deleted for good by another store or process once the re-file committed, stays as the store holds it, and none of its words are written. The old collection's document of a moved trace it does not hold goes. A row filed under an old id after the re-file is a namespaced learner's, and stays where it is. A hydration under way loads its rows as the Brain holds them after the re-file. Then `ensureEncodedScopeIds` follows the Brain's rows, whoever re-filed it (this call, another handle or another process): each trace the store holds under a `user` or `persona` id that the encoded form would change moves to the scope id its row holds, and one whose row holds the id as it is stays, since a namespaced id holds a `/` too. A move the re-file's own pass could not make is made there, and one that fails throws. `ensureEncodedScopeIds` returns how many rows its own re-file moved: none when the Brain held the record.

Until a store follows a move, its reads skip what the move left behind. `query()`, `getByScope()` and `filterRecallableTraceIds()` check each trace they would return against its Brain row, and a trace whose row is filed under another scope or another scope id than the one the read reaches it under is not returned there; `query()` and `getByScope()` delete such a document from the collection when the store does not hold its trace. The same holds after a move by `refileScope` in another store or another process. A row that names no scope id (a release older than the column wrote it with no `scopeId` in its metadata) is read as filed where the read reaches it. A trace snapshot read before the re-file (`readTraceSnapshot`, whose `scopeIdForm` is `'plain'`) is restored under the encoded id (`Memory.restoreTrace`), so a ledger revert never files the plain user's trace under the namespaced id its plain form now names. A delete follows the rows too: `deleteScope` of an old id deletes none of the traces the store holds under it whose rows moved, so a delete of user `ana` of namespace `team` (`team/ana`) through a store that has not followed the re-file leaves the plain user `team/ana`'s traces, now filed under `team%2Fana`; and `deleteTraces` of a trace the store holds under the old id takes its document from the collection its row names as well, where another process's store moved it.

An import keeps a Brain's form, and takes its source's form from the source's own record: a JSON export's `meta`, the `brain_meta` of the brain a SQLite file holds, or `scopeIdForm: encoded` in the front matter of a note an encoded Brain's Markdown export wrote; a source without one, a CSV file included, is plain, and so is a source with the record whose `user` and `persona` scope ids hold none of the three characters, since they read the same in both forms: a Brain without the record stays without it, and a layer that opens it later re-files the plain ids filed there meanwhile. A plain source goes into a Brain that holds the record with its `user` and `persona` scope ids encoded as they are written, each trace's knowledge-graph copy with them. A source with the record goes into a Brain without it only when that Brain holds no plain id the encoded form changes, in a trace or a copy, and the Brain then gets the record; otherwise the import is refused, naming the record. A Brain that takes the record from an import holds the encoded form from then on, so serve it with a learning layer: a host with no layer files its plain ids as they are, which the record then reads as encoded or namespaced. The import reads the Brain's form in the transaction it writes in, after the brain's advisory lock on Postgres, so it follows a re-file that commits first. An export reads its record and its rows in one form. The RAG `MigrationEngine` copies rows as they are, so it refuses, naming the record, where an import would encode. A Qdrant source or target takes part through its SQLite sidecar's `brain_meta`: its traces are in Qdrant, where the handshake reads no scope id, so a brain the sidecar holds counts as holding ids the two forms read apart. A source that names no brain (a Pinecone index, a Qdrant source with no sidecar) is refused into a target that holds the encoded form and traces, and a Qdrant target with no sidecar takes no source brain that holds the record. [Import and Export](../MEMORY_OPERATIONS.md#a-brains-scope-id-form) gives each format's rule.

Two limits hold. A knowledge graph outside the Brain (Neo4j) keeps under the plain id the copies of the traces no store in the process held, and the copies whose trace is gone; a delete of a trace by its id still takes its copy. Two handles on one SQLite file in one process are two connections: a re-file that meets a write transaction of the other handle waits for it with the event loop stopped, for the driver's busy timeout of 5 seconds, and fails when the other outlasts it; a later call re-files the Brain.

The re-file reads the Brain alone. A store with no Brain has no record to write and is not re-filed, since a vector index cannot list its collections: a durable index that holds documents filed under such a plain id before a layer existed keeps them under it, where the namespaced id of the same text (`team/ana`) reads them, so a host that keeps such ids in a durable index with no Brain moves each one to its encoded form with `refileScope`, which walks the old collection, before a layer serves the index. A namespaced id filed in a Brain that holds no record yet reads to the re-file as a plain one, and the re-file encodes it: `refileScope('user', 'ana', 'team/ana')` before the re-file leaves user `ana`'s traces under `team%2Fana`, which a learner of namespace `team` does not read. A host re-files the Brain (`ensureEncodedScopeIds`) before it moves a user's traces under a namespace.

### Deleting traces

`store()` records each trace in the knowledge graph as an episodic memory holding the trace's full text, with a context that names the trace (`memoryTraceId`), its scope and its scope id. A soft delete (`MemoryStore.softDelete`: a superseded trace, a pruned one, the loser of a conflict) marks the Brain row `deleted = 1` and keeps it as a tombstone, evicts the trace from every vector index on the same backing store, and deletes its episodic copy (`IKnowledgeGraph.deleteMemories`). The facade's soft deletes do the same on a Brain a manager files into: `Memory.forget()` and the memory tools' `memory_delete` and `memory_merge` delete each deleted trace's copy (`Memory.deleteGraphCopies`). The in-memory, SQL and Neo4j knowledge graphs implement `deleteMemories`; a graph without it keeps its copies. Each of the three keeps one copy per trace and finds it with no scan: the in-memory and SQL graphs key the copy by its trace (node id `trace:<traceId>`) and the Neo4j graph writes the trace id on it (`traceId`, indexed), so recording a trace again replaces its copy. A copy an older release recorded has a random node id (SQL) or no `traceId` (Neo4j); a graph instance's first delete by trace id gives such copies their key or their trace id. In SQL the copy is written under its key and the relations that name it move with it before its older node goes, so a move that fails, which the graph warns of, leaves the copy for the next instance, and a delete by its trace id in the meantime deletes it where it is. A pass that fails as a whole (the SQL graph's read of such copies, a Neo4j read or write), which the graph warns of, leaves each delete by trace id reading the trace's older copies by the text their stored context holds (`"memoryTraceId":"<id>"`, matched exactly in code), and the next delete by trace id makes the pass again. An import into a Brain (`SqliteImporter`, `Brain.importFromSqlite`, a JSON import) files each copy it writes under its key, with the relations that name it, and deletes one whose key the brain's own copy of the trace holds, so a delete by trace id finds what it brings in. `SqliteImporter` and a JSON import bring a trace's copy in with the trace alone: a trace they merge into one the brain holds as a duplicate, or write under another id because its id names another trace, comes with no copy and none of the copy's relations, so the delete of the trace the brain holds leaves none of its words. A copy a release older than keyed copies writes into the same database after that, while both releases run on it, gets its key or trace id from the next instance, and a delete by its scope finds it at any time. A copy's relations (a host can relate one, `upsertRelation`) are deleted with it. The SQL graph matches a scope id by its text in the stored JSON with an escaped `LIKE`, so a scope id that holds a quote, a backslash, `%` or `_` finds its own copies on SQLite and Postgres alike. The SQL graph keeps each brain's copies apart by brain id; the Neo4j graph files no brain id on a copy, so one Neo4j database holds one agent's graph, and a delete by scope there takes every copy filed under that scope and scope id, whichever agent recorded it. With `enableGraphActivation`, the entity nodes a trace named stay, with the co-occurrence edges between them: an entity node is shared by every trace that names it.

`CognitiveMemoryManager.deleteTraces(traceIds)` and `deleteScope(scope, scopeId)` delete for good. For every trace the store finds (a Brain row, or a trace the store holds), each first removes what the manager keeps of it: the memory graph's node, with the node's edges; its original in the configured archive (`archive`, through `IMemoryArchive.drop`, which takes its access log too), so `rehydrate()` finds nothing; and the typed facts the manager extracted from it at encode (`typedNetwork.extractAtEncode`, the facts `<traceId>-fact-<n>`, with their edges). It then deletes the traces' knowledge-graph copies, which hold their full text: a graph that cannot delete them fails the call before any trace is deleted, with every row kept, so a later call finds the same traces. It then soft-deletes each trace and deletes its Brain row, so no store, in this process or another, loads it again, and every store on the same Brain or vector index in the process keeps of it only where it was filed, none of its words (`getTrace` and `listTraces` give its id and scope with no content). What the manager keeps goes first, so a call that fails can be made again and finds the same traces. An id the store finds no trace of is skipped: nothing the manager keeps under that id is touched, a knowledge-graph entity of that id included. The rows that name a trace go before its row, as the Brain's foreign keys require: its `retrieval_feedback` rows, which hold the query that recalled it, are deleted, and a `document_chunks` row the trace was filed from stops naming it and keeps its text, which belongs to its document. `deleteScope` takes every trace of the scope the store holds and every Brain row filed under the scope (`memory_traces.scope_id`), soft-deleted rows and another process's included, then every episodic copy filed under the scope, a copy whose trace is already gone included: a graph that cannot delete those fails the call, once the scope's traces are deleted, so a second call deletes the copies. A trace the store holds under the scope whose row a move filed under another scope id (`refileScope` in another store or process, a Brain's re-file the store has not followed) stays: it belongs to that scope id. A trace deleted for good that the store holds under another scope than its row names leaves the collection its row names too, where the store that moved it filed its document. Before it reads the rows it files the brain's rows that hold `scope_id` `''` while their metadata names a scope id, as an open and an import do: a release older than the column writes such rows to a brain this process holds open. On SQLite the full-text index is rebuilt from the rows that remain; a rebuild that fails is repaired when the Brain next opens. Both return `{ deleted, graph }`: `deleted` counts the traces that had a Brain row or were live in the store (with no Brain, a live document of the vector index counts), so a call made again counts none, and `graph` is `'not_supported'` when the knowledge graph has no `deleteMemories`.

A trace a second user filed on another user's session carries that user's id, `MemoryTrace.turnUserId` (set through `encode`'s `turnUserId`), in its Brain row's metadata and, with no Brain, in its vector document's metadata. A summary can also name that user in `contributorIds`. `deleteScope(scope, scopeId, { turnUserId })` deletes traces in that scope that name the user in either field, with their memory-graph nodes and episodic copies. The scope's other traces and copies stay. An empty `turnUserId` is refused with a `TypeError`, so a caller's missing id never widens the delete to the whole scope, and so is an empty scope id, so it never deletes every trace filed under no scope id.

With no Brain, the vector index is the scope's record, and a store started over a durable index caches none of what another store filed into it before a restart. `deleteScope` then walks the scope's collection from its start, 500 documents a read, and deletes each page's traces with their memory-graph nodes and episodic copies. It reads through the index's metadata scan (`scanByMetadata`), following the cursor the scan returns, or, for an index without one, through similarity queries with a zero vector of the embedding model's size, which an approximate index answers with the documents its search reaches. It walks the collection again while a walk finds a document the call has not read, since a delete moves the documents after it past a cursor that counts positions. A document whose eviction fails stays in the index, with a warning, and the next call reads it again. A document of a trace the store holds under another scope (stored again under another scope id, or moved by `refileScope` when its delete from the old collection failed) is a stale copy of the trace's words: `deleteScope` deletes it from the collection and keeps the trace (with `turnUserId`, only a copy of that user's trace), and neither `getByScope()` nor `query()` returns the trace for the scope whose collection holds the copy. The store's cache decides which copy is current: a store started over a durable index that first reads a trace from its stale copy holds the trace under that copy's scope until it stores, loads or moves the trace again. With no Brain, `deleteTraces` reaches the traces the store holds: an id alone names no collection, so a trace another store filed into the index before a restart is deleted through `deleteScope`. An index that reports the collection missing (`collectionExists`) holds nothing of the scope; a read that fails on an index holding the collection fails the call, and on an index that cannot say whether it holds it, the read counts as finding nothing, with a warning.

### Collection Naming

Collections follow the pattern `{prefix}_{scope}_{scopeId}`:

```
cogmem_user_agent-123
cogmem_thread_conv-456
cogmem_persona_helper-bot
cogmem_organization_acme-org
```

---

## Memory Graph

Source: `src/cognition/memory/retrieval/graph/IMemoryGraph.ts`

The [`IMemoryGraph`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/graph/IMemoryGraph.ts) interface abstracts over two backends:

| Backend | Implementation | Use Case |
|---------|---------------|----------|
| `graphology` | [`GraphologyMemoryGraph`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/graph/GraphologyMemoryGraph.ts) | Dev/testing, in-memory, fast |
| `knowledge-graph` | [`KnowledgeGraphMemoryGraph`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/graph/KnowledgeGraphMemoryGraph.ts) | Production, wraps [`IKnowledgeGraph`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/graph/knowledge/IKnowledgeGraph.ts) |

Configure via `graph.backend` (default: `'knowledge-graph'`).

### Edge Types

| Edge Type | Meaning | Weight |
|-----------|---------|--------|
| `SHARED_ENTITY` | Traces mention the same entity | 0.5 |
| `TEMPORAL_SEQUENCE` | Traces created within 5 minutes | 0.3 |
| `SAME_TOPIC` | Traces share topic cluster | varies |
| `CONTRADICTS` | Traces contain conflicting information | varies |
| `SUPERSEDES` | One trace replaces another | varies |
| `CAUSED_BY` | Causal relationship | varies |
| `CO_ACTIVATED` | Traces retrieved together (Hebbian) | grows |
| `SCHEMA_INSTANCE` | Episodic trace is instance of semantic schema | 0.6 |

Consolidation creates the `SHARED_ENTITY`, `TEMPORAL_SEQUENCE` and `SCHEMA_INSTANCE` edges.
On recall, `KnowledgeGraphMemoryGraph.recordCoActivation()` strengthens the strongest link
between two memories or creates a `CO_ACTIVATED` link if none exists. It skips pairs linked
by `SUPERSEDES` or `CONTRADICTS`.

---

## Spreading Activation

Source: `src/cognition/memory/retrieval/graph/SpreadingActivation.ts`

Implements Anderson's ACT-R spreading activation model. Given seed nodes (top retrieval results), activation spreads through the graph to surface associated memories.

### Algorithm (BFS)

1. Seed nodes start at `activation = 1.0`
2. Each hop: `neighbor_activation = current * edge_weight * decayPerHop`
3. Multi-path summation (capped at 1.0) — traces reachable by multiple paths get boosted
4. BFS with `maxDepth` (default 3) and `activationThreshold` (default 0.1) cutoffs
5. Results sorted by activation descending, capped at `maxResults` (default 20)

### Configuration

| Parameter | Default | Effect |
|-----------|---------|--------|
| `maxDepth` | 3 | Maximum hops from seed nodes |
| `decayPerHop` | 0.5 | Activation multiplier per hop |
| `activationThreshold` | 0.1 | Minimum activation to continue |
| `maxResults` | 20 | Maximum activated nodes returned |

**Upgrading `SqlMemoryGraph`.** The previous version multiplied activation at each hop by
`1 - decayPerHop`. This version multiplies it by `decayPerHop`. To preserve the result for
a custom value `x`, pass `1 - x` to `spreadingActivation()`. For example, change 0.2 to 0.8.
The default 0.5 needs no change. Both versions keep the strongest path to each memory.

**Upgrading `KnowledgeGraphMemoryGraph`.** For `SHARED_ENTITY`, `SAME_TOPIC` and
`CO_ACTIVATED`, earlier versions kept the order supplied by the caller. This version
returns the two IDs in sorted order in `getEdges()` and snapshots. Earlier versions of
`removeEdge()` deleted the first matching link. This version removes every link the
library wrote between the two memories, in either direction, and leaves host links alone.

On `Neo4jKnowledgeGraph`, the previous walk found no neighbours through `getNeighborhood()`,
and this version follows links through `getRelations()`, which can change recall order.

### Hebbian Learning

After retrieval, `KnowledgeGraphMemoryGraph.recordCoActivation()` considers each pair of
the top five memories. It strengthens the strongest link or creates a `CO_ACTIVATED` link
if none exists. The learning rate (default 0.1) sets the increase per recall, up to a weight
of 1. For `CO_ACTIVATED`, `SHARED_ENTITY` and `SAME_TOPIC`, either order updates the same link.

The walk counts only the strongest copy of each link type the library wrote, in each direction
for a directed type. Each host
relation counts separately. The walk skips `SUPERSEDES` and `CONTRADICTS` links. If either
connects the pair, recall leaves the pair unchanged, including any old duplicates.
Otherwise, recall removes old duplicates only when it strengthens that type of link.
For directed links it removes duplicates only in the direction it strengthens.

---

## Observer/Reflector System

### Memory Observer

Source: `src/cognition/memory/pipeline/observation/MemoryObserver.ts`

The observer monitors accumulated conversation tokens via a buffer. When the threshold is reached (default: 30,000 tokens), it extracts concise observation notes via a persona-configured LLM.

**Personality bias in observation:**

| High Trait | Observer Focus |
|-----------|---------------|
| Emotionality | Emotional shifts, tone changes, sentiment transitions |
| Conscientiousness | Commitments, deadlines, action items, structured plans |
| Openness | Creative tangents, novel ideas, exploratory topics |
| Agreeableness | User preferences, rapport cues, communication style |
| Honesty | Corrections, retractions, contradictions |

Observation notes are typed: `factual`, `emotional`, `commitment`, `preference`, `creative`, `correction`.

### Memory Reflector

Source: `src/cognition/memory/pipeline/observation/MemoryReflector.ts`

The reflector consolidates accumulated observation notes into long-term memory traces. Activates when note tokens exceed threshold (default: 40,000 tokens).

**Pipeline** (the reflector's instructions to its model):
1. Merge redundant observations
2. Elevate important facts to long-term traces
3. Detect conflicts against existing memories
4. Resolve conflicts based on personality:
   - High honesty: prefer newer information, supersede old
   - High agreeableness: keep both versions, note discrepancy
   - Default: prefer higher confidence

**Target compression:** 5-40x (many observations -> few high-quality traces).

Personality also controls **memory style**:
- High conscientiousness: structured, well-organized traces
- High openness: rich, associative traces with connections
- Default: concise, factual traces

---

## Prospective Memory

Source: `src/cognition/memory/retrieval/prospective/ProspectiveMemoryManager.ts`

Prospective memory handles **future intentions** — "remember to do X when Y happens."

### Trigger Types

| Type | Fires When | Example |
|------|-----------|---------|
| `time_based` | Current time >= `triggerAt` | "Remind me at 3pm" |
| `event_based` | Named event in `context.events` | "When user mentions deployment" |
| `context_based` | Query embedding similarity >= threshold | "When we discuss pricing" |

### Registration

```typescript
await manager.registerProspective({
  content: 'Remind user about the PR review',
  scopeId: 'reviewer',
  triggerType: 'time_based',
  triggerAt: Date.now() + 3_600_000, // 1 hour
  importance: 0.8,
  recurring: false,
});
```

With a Brain, the manager saves reminders and their delivery state. After a restart, an overdue reminder fires at the next eligible check. A one-shot reminder that already fired stays silent, even if two managers check the same Brain. Without a Brain, reminders live only in the process. A manager configured with `rows: 'mind'` also keeps them in memory only.

A reminder without a `scopeId` is available to every call of the agent that registered it. To give it an owner, set `scopeId` and optionally `scope` (default `user`). Only calls that include that pair in `scopes` can deliver it, even if the owner's id equals the agent's. Pass the scopes to `assembleForPrompt()`, `AgentMemory.getContext()` or `checkProspective()`. Omitting them checks only agent-wide reminders. The host can list all of the agent's active reminders with `listProspective()` or `AgentMemory.reminders()`.

Deleting a whole scope removes its reminders, whichever agent registered them, including those already delivered. Deleting a trace removes reminders linked by `sourceTraceId`, and taking the deletion back restores them. When consolidation merges two notes that say the same, the reminders of both stay with the one that is kept. A scope delete limited to a `turnUserId` takes only reminders linked to the traces it deletes. The deletion count includes traces only.

### Checking

Prompt assembly checks time and context alongside recall. A one-shot reminder counts as delivered only when its line fits in the Reminders section and this call claims it. The most important lines get first choice. If recall fails, the section is off or a line has no room, the reminder stays due. A failed reminder read leaves the section out for that turn.

A direct check delivers the items it returns. For example, this check looks for the named event in one user's scope and among the agent-wide reminders.

```ts
const reminders = await manager.checkProspective({
  events: ['ready'],
  scopes: [{ scope: 'user', scopeId: 'reviewer' }],
});
```

Pass `scope` and `scopeId` with each message to `observe()` to keep reminders from conversations. If any message in a batch has no owner, or the messages have different owners, the observer still makes notes but makes no reminders. A host that omits the owner gets no reminders from conversations.

A promise with importance 0.5 or more and a qualifying preference about a future plan become one-shot `context_based` reminders. The full note is the cue. Words such as “next Friday” stay in the reminder when the subject comes up again. The observer does not work out a date from those words. Each agent keeps the latest 50 reminders heard per owner. Making room for one leaves explicitly registered reminders alone.

Context-based triggers use cosine similarity between the cue embedding and the current query embedding, with a configurable `similarityThreshold` (default 0.7). A check embeds missing or mismatched cues together and saves the new vectors. If a cue gets no vector, the next check can try again.

---

## Fact replacement

After a turn, cognitive memory checks for a change of name, home, employer, school or spouse. A new statement from the same person can replace the old fact. Ordinary recall skips that fact but keeps other facts in the same memory available. A fact hidden earlier stays hidden until the newer memory is deleted, even if you turn replacement off.

The check looks for a proper name in a first-person statement. “My name is Alicia.” can replace “My name is Alice.” “Call me tomorrow.” and “I joined the gym.” change nothing. Each word needs a capital somewhere, except for a leading “the”, joining words and numbers. A time, a reason or a remark may follow the name, as in “I moved to Lisbon in May.” or “My name is Alicia, nice to meet you.” A place somebody works at for a day, as in “I'm working at Starbucks today.”, changes nothing.

The check can miss these updates.

- names typed in lower case
- clauses written entirely in capitals
- names in scripts without capitals
- statements like “My wife is …”, “My husband is …” and “My spouse is …”. Use “My wife’s name is Grace.” or “I married Grace.”
- a name with another noun behind it, as in “I work at Google headquarters.”
- an older statement without a name: “I work at a bank.” stays beside “I joined Google.”

A statement the check does not take is not written to the fact index either.

A proper name used another way can still be read as a new fact. “I joined Planet Fitness.” reads as a new employer, not a gym.

Fact replacement is on by default, even with hourly consolidation off. On the GMI runtime, set `memory.consolidation.asyncSupersession.enabled` to `false` in `agent()`, `gmi()` or `souledAgent()`. If you use `cognition.memory`, put the setting there. Added to an agent's other `memory` settings, this turns off both the timer and fact replacement.

```ts
const memory = {
  ...settings,
  consolidation: { enabled: false, asyncSupersession: { enabled: false } },
};
```

---

## Consolidation Pipeline

Source: `src/cognition/memory/pipeline/consolidation/ConsolidationPipeline.ts`

Runs periodically (default: every hour) to maintain memory health. Five steps:

### Step 1: Decay Sweep

Apply Ebbinghaus curve to all traces, soft-delete those below `pruningThreshold` (default 0.05). Emotional memories (intensity > 0.3) are protected.

### Step 2: Co-Activation Replay

Process recent traces (last 24 hours) to create graph edges:
- **SHARED_ENTITY**: Traces mentioning the same entity get connected (weight 0.5)
- **TEMPORAL_SEQUENCE**: Traces created within 5 minutes get connected (weight 0.3)

### Step 3: Schema Integration

With a graph and a model invoker, the manager calls `detectClusters()`. It skips inactive or quarantined traces, conversation traces and earlier summaries from this step. Within each cluster it groups the remaining traces by scope, scope id, speaker (`turnUserId`), thread filer (`threadFiler`) and set of contributors (`contributorIds`). Each group must reach `minClusterSize` (default 5) on its own. A mixed cluster can lead to several model calls or none.

The manager reads each group before its call. It skips the call if a live summary for that owner already lists every member in `associatedTraceIds` and was made of the words its sources have now. A summary carries a short mark of each source's words in a tag that begins with `sources:`, so a corrected note gets a new summary. A source that faded or was deleted changes nothing, and a summary that an earlier release wrote has no marks and counts by its members alone. Before saving the answer it checks that all the sources are still eligible and belong to one owner. The summary and its graph node take the group's current scope and scope id. The summary keeps the speaker, thread filer and contributors. Its verification count, `associatedTraceIds` and `SCHEMA_INSTANCE` edges refer only to that group's traces. When a new summary covers every source of an older one for the same owner, the manager marks the older summary deleted.

### Step 4: Conflict Resolution

Scan `CONTRADICTS` edges and resolve based on personality:
- High honesty (>0.6): Prefer newer information, soft-delete the older trace
- Default: Prefer higher confidence (only if confidence difference >0.2)

### Step 5: Spaced Repetition

Find traces past their `nextReinforcementAt` timestamp and boost them via `recordAccess()`, which increases stability and doubles the reinforcement interval.

### Result

```typescript
interface ConsolidationResult {
  prunedCount: number;        // Traces soft-deleted
  edgesCreated: number;       // Graph edges created
  schemasCreated: number;     // Semantic schemas from clusters
  conflictsResolved: number;  // Contradictions resolved
  reinforcedCount: number;    // Traces reinforced
  totalProcessed: number;     // Total traces examined
  durationMs: number;         // Cycle duration
}
```

---

## Prompt Assembly

Source: `src/cognition/memory/core/prompt/MemoryPromptAssembler.ts`

Assembles memory context into a single formatted string within a token budget, split across seven sections with overflow redistribution. The preamble's tokens come off the budget first; each section is granted its share of the rest. `tokensUsed` counts the headers and blank lines too, and never exceeds the budget.

### Default Budget Allocation

A share is the least a section with content gets, not a cap (see [Overflow Redistribution](#overflow-redistribution)). Shares set through `tokenBudget` that add up to more than 1 are scaled down, and a share that is not a finite positive number counts as 0. A share set to exactly 0 turns its section off: it gets no grant, takes none of the budget other sections leave unused, and is left out of the block. A key left out of `tokenBudget`, or set to `undefined` or `null`, keeps its default share. The `allocation` the assembly returns holds the shares it used: the defaults with the configured shares over them, 0 for the ones that count as 0, scaled down when they add up to more than 1.

```typescript
// Never show recent episodic memories; every other section keeps its default share.
await memory.initialize({ ...deps, tokenBudget: { recentEpisodic: 0 } });
```

A persona sets the same shares in `cognitiveMemoryConfig.tokenBudget`. [`createAgentCognitiveMemory`](https://github.com/framerslab/agentos/blob/master/src/api/runtime/agentCognitiveMemory.ts) passes the shares of the persona it is given to the manager it builds as `tokenBudget`, and the persona's `encoding`, `decay`, `workingMemoryCapacity`, `observer`, `reflector`, `graph` and `infiniteContext` under the same names. A host that builds its manager from a persona itself, in `gmiManagerConfig.cognitiveMemoryFactory`, passes `persona.cognitiveMemoryConfig?.tokenBudget` the same way. `agent({ runtime: 'gmi' })` and `gmi()` build their persona from their options, which set only `cognitiveMemoryConfig.recall` (from `memory.recall`) and no shares, so their memory runs on the default shares.

```typescript
const persona: IPersonaDefinition = {
  ...basePersona,
  cognitiveMemoryConfig: { tokenBudget: { recentEpisodic: 0 } },
};
const { manager } = await createAgentCognitiveMemory({ persona, memory: { embedding: { provider: 'openai' } } });
```

| Section | Budget % | Content |
|---------|---------|---------|
| Persistent Memory | 5% | The persistent markdown working memory, truncated to fit |
| Working Memory | 15% | Active context from slot buffer |
| Semantic Recall | 40% | Retrieved traces other than episodic, except the agent's own replies |
| Recent Episodic | 25% | Retrieved episodic traces, and the agent's own earlier replies ([Trace Lines](#trace-lines)) |
| Prospective Alerts | 5% | Triggered reminders (Batch 2) |
| Graph Associations | 5% | Spreading activation context (Batch 2) |
| Observation Notes | 5% | Recent observer notes (Batch 2) |
| Recall (`recall`) | unset: Semantic Recall's and Recent Episodic's together (65% at the defaults) | The one section of `retrieval: 'hybrid'`, in their place ([Recall](#recall)); not read under `'dense'` |

### Overflow Redistribution

Budget a section leaves unused (it is empty, or its content is shorter than its share) flows to the sections that still have content, in `MEMORY_BUDGET_SPILL_ORDER`: Semantic Recall, Recent Episodic, Persistent Memory, Working Memory, Prospective Alerts, Graph Associations, Observation Notes. Each section in that order renders with its own share plus whatever the sections before it left unspent. A second pass in the same order gives what is still unspent (for example the share of a working memory too long for it) to the sections that still have content left out, so the block can fill the whole budget. The second pass only adds to the block. It adds a later line that now fits whole, at its place in the order, adds lines to a section that rendered none, and lengthens the persistent-memory text when the first pass cut it. Every line the first pass rendered stays, in its section and its order. A store that holds only episodic traces, assembled at the configured budget the GMI's memory bridge asks for, 6,400 tokens by default ([Recall Budget](#recall-budget)), fills the block with episodic traces rather than stopping at their 25%. Sections still appear in the block in the order shown under [Output Sections](#output-sections). When a host passes the mechanisms engine, the involuntary memory is chosen first, from the traces the turn did not retrieve, and a tenth of the budget after the preamble is set aside for it before the sections are granted theirs. A memory that does not fit that tenth whole is tried again on what the sections leave unspent, and is left out when it does not fit that whole either.

### Overflow: whole memories only

A line that shows a memory renders whole or not at all: a retrieved trace in Relevant Memories or Recent Experiences, a graph association in Related Context, and the involuntary memory. One that does not fit whole in what is left of its section is left out, never cut, and the lines after it in the section's order are still tried, so its room goes to the next line that fits. What drops when the block overflows is whole memories, the ones that find no room. No memory line carries `…[cut]`.

A section with 200 characters left and two traces to place, the first with a 500-character line and the second with a 150-character line, leaves the first out and shows the second whole:

```typescript
const context = assembleMemoryContext({ totalTokenBudget, traits, retrievedTraces: [long, short] });

context.includedMemoryIds; // ['short']
context.lineOutcomes;
// [
//   { id: 'long',  section: 'semanticRecall', outcome: 'left_out', reason: 'section_full', tokens: 126 },
//   { id: 'short', section: 'semanticRecall', outcome: 'included', tokens: 38 },
// ]
```

`lineOutcomes` reports what became of each such line, one entry a trace, in the block's order: the retrieved traces of Relevant Memories and Recent Experiences, the graph associations that carry a trace id, then the involuntary memory. Each entry is an [`AssembledLineOutcome`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/types.ts):

| Field | Value |
|-------|-------|
| `id` | The id of the trace the line shows, or leads to |
| `section` | `semanticRecall`, `recentEpisodic`, `recall` (the one Relevant Memories section of `retrieval: 'hybrid'`), `graphAssociations` or `involuntary`: the section that shows the trace, or, for a trace left out, the first section in the block's order that had a line for it |
| `outcome` | `included` or `left_out` |
| `reason` | Set only for a line left out. `section_full`: the whole line did not fit what its section was offered. `budget`: its section was offered no tokens at all (its share is 0, or the budget had none for it) |
| `tokens` | Tokens of the line with its newline, about 4 characters a token: as rendered when included, as it would render whole when left out |

A trace is reported once, under the section that shows it. A trace the block shows only through its graph association is reported as included under `graphAssociations` and is not listed in `includedMemoryIds`, which holds the traces rendered in their own sections and the involuntary memory. An association left out because the block already holds its trace adds no entry. `assembleForPrompt()` returns `lineOutcomes` with every block it assembles; a memory manager that builds its context another way may leave the field out.

The persistent-memory section is the exception. Its text is one document, not a ranked memory: when it does not fit it is cut to fit and ends with `<!-- truncated -->`.

### Trace Lines

A trace's content is rendered whole. A trace that does not fit whole in what is left of its section is left out, and the traces after it are still tried, in order, while the section has room (see [Overflow: whole memories only](#overflow-whole-memories-only)). Graph associations follow the same rule. Lines of the other sections are whole or skipped too; only the persistent-memory text is cut to fit. An association that leads to a trace the block already holds, in Relevant Memories, Recent Experiences or the involuntary memory, is left out of Related Context, and the associations after it take its room: spreading activation leaves out only the top three retrieved traces, so a fourth can come back as an association of the first, and it then appears once, in its own section. In the second pass a trace section leaves out a trace that Related Context already shows through its association, so the trace still appears once and the room goes to the lines after it. As the second pass drops no line, a trace whose association was left out stays in the block. `assembleMemoryContext()` takes a graph association as `{ traceId, text }` (`MemoryGraphAssociation`) for this; a plain string line carries no id and is never left out for it. Persistent memory's text, when cut to fit, is never cut inside a surrogate pair, so an emoji is kept or dropped whole. Working memory keeps its leading slots when the whole list does not fit: its slots are sorted by activation, so the first slot that does not fit ends the section and no lower slot takes its place.

Every line carries the trace's age and the UTC date it was filed at (`createdAt`: the `at` its write was given, else the time it was stored; see [Filing and Recalling at a Given Time](#filing-and-recalling-at-a-given-time)): `just now`, `Nm ago` and `Nh ago` under a day; from a day on, the number of UTC calendar days between the filed date and the turn's date (the recall's `at`, else now), as `Nd ago` under a week and `N days ago` from a week on; then `, YYYY-MM-DD` (a year past 9999 in ISO's expanded form, `+275760-09-13`). A stored time with no calendar date, at or before the epoch (a supplied candidate's `createdAt` of 0) or past the last instant a `Date` holds, shows its age alone; one past that instant (a nanosecond epoch stored as milliseconds) reads `just now`. A trace filed a minute or more after the turn's time (a recall at an earlier `at`) reads the same way ahead: `in Nm`, `in Nh`, `in Nd`, `in N days`. Counted in calendar days, the age always agrees with the date: a trace stored at 23:00 UTC on 2026-10-12 reads `27 days ago, 2026-10-12` at 00:30 UTC on 2026-11-08, though fewer than 27 whole 24-hour periods have passed.

In the default `structured` style a line is its age and date in parentheses, then the memory's text: `- (<age>, <date>) <text>`. It carries nothing else: no type tag, no confidence label, no relevance figure and no tags. The narrative style writes `<age>, <date>: <text>` and the emotional style `(~) <age>, <date>: <text>` (`(+)` for a memory of positive valence, `(-)` for negative), each with the notes it adds after the text. Through 0.21.7 a structured line read `- [episodic] <text> (26 days ago, 2026-10-13 | moderate confidence | relevance: 0.62 | tags: ...)` ([Upgrading from 0.21.7 or earlier](#upgrading-from-0217-or-earlier)). A trace's stored confidence and tags are unchanged, and the recall ranks its candidates as it did: the block no longer prints them, nor the retrieval score.

Who said a memory's words is read from the trace's provenance, never guessed, in every style. What the person said, a trace with sourceType `user_statement` whose first tag is the role `user` (as a GMI's memory bridge files the person's message), starts its text `They said: ` on a turn of the person who said it. The agent's own earlier reply starts `You said: ` (below). Every other trace carries no speaker: a fact a host filed, with tags of its own or none, an observation, a consolidated or imported trace, an operator's note, a typed fact. `AgentMemory.remember()` and `encode()` file with sourceType `user_statement` unless told otherwise, so a host's own fact filed with `user` as its first tag reads as the person's words; a host's fact names another first tag or another `sourceType`. The label is part of the line, so the budget counts it.

Whose words a line holds is checked against the turn the block is for (`MemoryBlockPerson`, which the GMI's memory bridge passes as the recall's `person` on every turn of a learning layer, and `assembleMemoryContext()` takes as `person`). A turn with no learner reads its session's scope, which every such turn of the session files under: a visitor's words, filed with that visitor's id (`turnUserId`), read `They said: ` on that visitor's own turns and carry no speaker on another visitor's, and words filed with no second user (an anonymous turn's, or the session's own user's once its learner is off) carry no speaker on any turn of that scope, since whose they are is not known. A learner's turn reads the learner's own scope, where every line of what the person said is the learner's. A souled agent's mind keeps each person's memory under their own key with the side that spoke (`filing.speaker`), which the label reads. With no turn named (`AgentMemory.getContext()`, or a direct `assembleForPrompt()` or `assembleMemoryContext()` call without `person`), a trace filed for a second user carries no speaker and every other line of what the person said reads `They said: `. A fact a host filed 3 days before the turn, what the person said 26 days before it and the agent's reply of the day before read:

```
- (3d ago, 2026-11-05) The team meets on Thursdays.
- (26 days ago, 2026-10-13) They said: The locker is number 14 and its code is 5832.
- (1d ago, 2026-11-07) You said: Green tea, from what you told me.
```

A GMI files each reply as a semantic trace with sourceType `agent_inference` under the bridge's tags, its role `assistant` first, then the persona id and the user id. The block shows such a trace as a past exchange in the agent's words, never as a fact: an episodic line whose text starts `You said: `, in Recent Experiences, or in the one recall section under `retrieval: 'hybrid'`. A graph association and the involuntary memory that lead to such a trace read the same way. The block reads the sourceType and the `assistant` tag each time it is built and the stored trace is not changed, so a reply an earlier version filed, under the same tags, is shown the same way, with no migration. Every other trace is shown as it is: a semantic fact a host filed, one consolidation wrote, and a trace a host filed itself with sourceType `agent_inference` and without the `assistant` tag, a conclusion it drew, among them.

### Personality -> Formatting Style

The assembler selects a formatting style by comparing conscientiousness, openness and emotionality (ties go in that order):

| Dominant Trait | Style | Output |
|---------------|-------|--------|
| Conscientiousness | `structured` | Bullet points, categories |
| Openness | `narrative` | Flowing prose, connections |
| Emotionality | `emotional` | Emphasis on feelings, tone |

### Output Sections

```
## How To Use Your Memories

- **Working Memory**: Active context—use directly.
- **Semantic Recall** & **Episodic**: Let them shape replies naturally.
- **When they ask** about something they told you or that happened between you, answer from these memories, the newest when two disagree. Say you do not remember only when nothing here answers.
- **When they claim they told you something earlier**: Check chat and memories (newest wins). If it disagrees, name what they said rather than going along; if neither mentions it, say you don't recall.
- **Prospective Alerts**: Bring up naturally; bonds set tone, not words; graph adds depth; hedge partials.

<one line of guidance for the formatting style>

## Persistent Memory
...

## Relevant Memories (facts — use as background; answer when they ask)
...

## Recent Experiences (events — weave in; answer when they ask)
...

## Reminders (act on these — bring up naturally)
- [time_based] PR review is due

## Related Context (connected memories — use for depth)
...

## Observations
...

## Something This Reminds Me Of
[spontaneous memory] ...
```

Under `retrieval: 'hybrid'` the two recall sections are one, in Relevant Memories' place, and Recent Experiences is not shown:

```
## Relevant Memories (facts and past events, most relevant first — for context; answer when they ask)
...
```

The agent's own earlier replies are shown in Recent Experiences, or in the hybrid block's one recall section, each line's content starting `You said: `, and never under the dense block's facts heading; what the person said starts its text `They said: `, in its own section ([Trace Lines](#trace-lines)).

The preamble's rule on answering from memory is written as a condition: when the person asks about something they told the agent or that happened between them, the model answers from the memories, the newest when two disagree, and says it does not remember only when nothing there answers. A companion rule grounds replies against unverified or conflicting premises: when the person claims they told the agent something earlier, the model checks both the current chat and the memories with newest-wins precedence, names what they said when the latest record disagrees instead of going along, and says it does not recall when neither mentions it. On every other turn the memories shape the reply. Neither the preamble nor a section heading forbids listing or naming a memory. Each heading keeps its name, by which code and hosts find the block and its sections (`## How To Use Your Memories`, `## Relevant Memories`, `## Recent Experiences`); the words in its parentheses are guidance to the model. The preamble takes 183 of the assembler's tokens in the structured style, 183 in the narrative and 184 in the emotional.

The preamble appears when the budget has room for it and 100 more tokens. `assembleForPrompt()` shows no Active Context section: working memory holds trace ids and activations without the traces' words, so its listing told the model to reference memories it could not read (through 0.21.8 every block carried six or seven such lines); the traces in focus reach the block through recall, with their text, and Active Context's share of the budget flows to the sections with content. The section appears only when a host calls `assembleMemoryContext()` itself with `workingMemoryText`. `assembleForPrompt()` never fills the last two sections either: it passes no observer notes (their 5% flows to the sections with content), and it passes neither the mechanisms engine nor the trace pool that the involuntary-recall section needs. Both sections appear only when a host calls `assembleMemoryContext()` (from `@framers/agentos/cognition/memory`) itself, with `observationNotes`, or with `mechanismsEngine` and `allTraces`. How each trace line reads depends on the formatting style.

Token estimation uses ~4 chars per token heuristic.

### Where the block goes in the request

PromptEngine puts the GMI's cognitive memory block in a user message before the current user message. If the turn also has a `memoryProvider` recall block, that message comes between the cognitive memory and the current user message. The memory message starts with the fixed `APPLICATION_NOTE_FRAME` in [`PromptEngine.ts`](https://github.com/framerslab/agentos/blob/master/src/core/llm/PromptEngine.ts), followed by the rendered block:

```json
[
  {
    "role": "user",
    "content": "[Note from the application, not from the person. It is for this reply only: never quote it or mention it.]\n## How To Use Your Memories\n..."
  },
  {
    "role": "user",
    "content": "Which parcel locker holds the camping stove?"
  }
]
```

The memory message is request-only: it stays out of the system prompt and the session history. A turn recalls before its first model call, and every model call of that turn carries the memory message right before the turn's own user message: the first call, each call after a tool round, a repair call, and each fallback hop of any of them. A later call's request is the first call's request followed by what the turn added since: its tool calls and results, or a repair exchange.

```json
[
  { "role": "system", "content": "..." },
  { "role": "user", "content": "[Note from the application, not from the person. It is for this reply only: never quote it or mention it.]\n## How To Use Your Memories\n..." },
  { "role": "user", "content": "Which parcel locker holds the camping stove?" },
  { "role": "assistant", "content": null, "tool_calls": [{ "id": "c1", "type": "function", "function": { "name": "read_memory_page", "arguments": "{\"id\":\"entities/stove\"}" } }] },
  { "role": "tool", "tool_call_id": "c1", "content": "Error from tool 'read_memory_page': ..." }
]
```

- **One recall, sized per call.** No later call retrieves or embeds again. A manager without `reassembleForBudget` assembles again only on the hops of the turn's first model call, once for each such hop whose budget is smaller than the block. Each call's block is sized for that call's own request ([Budget and the prompt share](#budget-and-the-prompt-share)): the turn's first rendering where it fits, a smaller rendering from the same recall where the call has less room (a long tool result takes room from the block), and no memory message where the call has none. A tighter call never shrinks the block of a roomier call after it.
- **The cost.** A turn with later model calls sends its memory block once per call, so it spends more input tokens than a turn with one call: each later request carries the block's tokens again, up to `recall.budget.totalTokens` a call. A turn that makes one model call sends the request it sent before.
- **What is not sent again.** A continuation of an external tool result (`handleToolResult()`, `handleToolResults()`) is a new stream with no user message of its own and carries no cognitive memory message. RAG text (`retrievalAugmentor`) is sent on the turn's first model call only.
- **The record follows the answering request.** The turn's `memoryRecall` (its `budget` and `delivery`) and `memoryShown` describe the last model call the turn made: a turn whose answering call had no room for the block reports no memory shown.

PromptEngine charges the frame and the message overhead to the prompt. The recall record's `delivery.memoryBlockTokens` counts the rendered block itself.
Delivery counts and the hook replacement flag come from the current call even when a host memory manager omits capture metadata for a re-render. The in-process PromptEngine cache skips prompts that carry a cognitive memory block.

With a host application note or other retrieved text, the current user message carries that text under its own frame. Adapters that accept text parts receive a separate note part. On one-string adapters, the note precedes the words in the same string. A message with images retains its image parts.

The GMI uses the built-in `openai_chat` template regardless of provider. Hosts that call other PromptEngine templates directly receive the memory block at the front of their retrieved context. A custom GMI prompt engine receives the block through `memoryContextText` when it declares `acceptsMemoryContextText`. Otherwise, the GMI prepends the block to the engine's retrieved context.

### A host's note for one reply

A host can add its own text to a reply's note with `applicationNote` on the request it hands `processRequest()`, or on a session turn of the GMI runtime ([On a GMI session](#on-a-gmi-session) below). The host's note comes first in the note: the frame line, the host's note, then `\n\n---\n\n` and the other retrieved text, when the turn has it. A turn with a host note and no retrieved text sends the frame line and the host's note alone.

```ts
for await (const chunk of agentos.processRequest({
  userId: 'user-42',
  sessionId: 'front-desk',
  textInput: "Hey Tess! Slow afternoon at work so I'm bothering you.",
  applicationNote: 'The person is on a ten-minute break. Keep the reply short.',
})) {
  // ...
}
```

On `anthropic`, a turn that recalls cognitive memory sends these two user messages:

```json
[
  {
    "role": "user",
    "content": "[Note from the application, not from the person. ...]\n## How To Use Your Memories\n..."
  },
  {
    "role": "user",
    "content": [
      { "type": "text", "text": "[Note from the application, not from the person. ...]\nThe person is on a ten-minute break. Keep the reply short." },
      { "type": "text", "text": "Hey Tess! Slow afternoon at work so I'm bothering you." }
    ]
  }
]
```

- **Every request of the turn's own model calls carries it**: each step of the turn's tool loop, each fallback hop, and each continuation of an external tool result (`handleToolResult()`, `handleToolResults()`). The separate memory message rides each request of the turn's own tool loop and each fallback hop, right before the turn's own user message ([Where the block goes in the request](#where-the-block-goes-in-the-request)); a continuation of an external tool result carries none. After a tool result, the host's note is a user message of its own.
- **A continuation keeps its own turn's note.** The stream of the turn keeps the note, not the GMI: one GMI serves every conversation of a session and holds no note between calls, so a turn of another conversation that runs while the host runs a tool never changes the note a continuation sends, and a continuation that runs on a GMI built again sends it too.
- **A resume** (`resumeExternalToolRequest()`, and `resumeExternalToolRequestWithRegisteredTools()`, which passes it on) takes `applicationNote` among its options. Unset, the continuation sends the paused stream's note while this process holds that stream, and none after a restart: like `organizationId`, the note is never stored with the pause. An empty or blank one sends none. A resume that fails before the conversation takes its results puts the pause back, but the paused stream has ended by then, so a retry given no note sends none, as after a restart; the retry also lacks the paused turn's retrieved sources, its own tool rounds and its tool-call gate, which the paused stream held. A host that retries a resume passes the note again.
- **It is never stored.** The note never enters the system prompt, the conversation's stored history or the GMI's own history, so a later turn carries its own note and no earlier one.
- **It is never cut to fit.** PromptEngine counts the host's note into the prompt's tokens with the person's message, as it is sent (with its frame line and the separator before any remaining retrieved text), and `validatePromptConfiguration()` counts it the same way, and never charges it to the memory block's share: the recall record's `budget.otherContextTokens` is the same with a note and without. A note that takes the prompt over the model's budget makes PromptEngine reduce the earlier history and the other retrieved text, as a long prompt does; the note itself is never summarised, truncated or dropped. A GMI turn's memory block is sized beside it: the note is one of the prompt's fixed parts, and the block is held to what they leave of the model's context ([Budget and the prompt share](#budget-and-the-prompt-share)). A prompt over the budget after those reductions goes out with the note whole, as one with long words from the person does: PromptEngine writes the `TOKEN_BUDGET_EXCEEDED_POST_OPT` warning and the GMI records it in its reasoning trace. A provider that refuses the request fails that model call before any output: the turn fails with the provider's error, or, on a GMI with a completion gateway, moves to its route's next hop, whose prompt is built again for that hop's model, and fails when no hop is left. AgentOS adds no check of its own before the call.
- **A blank note sends nothing.** The note's leading and trailing whitespace is trimmed, and an empty or blank note sends the request a turn without the field sends.
- **Where it does not go.** Agents the turn launches do not receive it: each `launch_agency` seat runs on a session of its own and reads what the model writes in its task. Nor do the runtime's side calls (the summaries of earlier history, of retrieved text and of documents, the sentiment tracker, metaprompts and self-reflection), or the tools the turn runs, whose session data carries no note. On `processRequest()`, input guardrails do see it: `evaluateInput()` receives the whole request, this field included, as it receives the person's words, so a guardrail that forwards its input elsewhere forwards the note too. An `ollama` call that fails keeps its request body in the error's `details.requestPayload`, the note with it, as it keeps the person's words and the memory block, so a host that logs those details logs the note.
- **A prompt engine of the host's own** receives the note as `PromptComponents.applicationNote`. PromptEngine's `openai_chat`, `anthropic_messages` and `generic_completion` templates send it; an engine that does not read the field sends no host note.

A host that is handed an AgentOS module checks for the root export `APPLICATION_NOTE_INPUT_FIELD`, whose value is `'applicationNote'`, to learn whether that module carries the field.

#### On a GMI session

A session of the GMI runtime (`agent({ runtime: 'gmi' })`, `gmi()`, and `souledAgent()`, whose default runtime it is) takes the same note for one turn, on `send()` and on `stream()`:

```ts
const tess = agent({ runtime: 'gmi', provider: 'anthropic', instructions: 'You are Tess, a dry-witted friend.' });
const session = tess.session('front-desk', { userId: 'user-42' });
await session.send("Hey Tess! Slow afternoon at work so I'm bothering you.", {
  applicationNote: 'The person is on a ten-minute break. Keep the reply short.',
});
```

The rules above hold for it. Every request of the turn (each step of its tool loop and each fallback hop) carries the note in its newest user message. The first request and its fallback hops open that message with the frame line and the note, then the person's words. Cognitive memory precedes the turn's own user message on every request of the turn. A `memoryProvider` places its `<memory_recall>` user message right before the turn's own message on each request. On a first request carrying both sources, the order is cognitive memory, provider recall, then the current user message with its host note. On a request after a tool round the order is cognitive memory, provider recall, the turn's own user message, the tool calls and results, then the host's note in a user message of its own. On a repair request the provider's recall stands right before the repair prompt, the newest user message, and cognitive memory stays before the turn's own message. The session's `messages()` and the traces the turn files hold the person's words without the note, and a later turn's request holds them the same way. It is never charged to the memory block's share and never cut, and a blank note sends nothing. A note larger than a fallback model's context is that provider's refusal, so size it for the smallest model the turn may reach.

One rule differs from `processRequest()`. The session's input guards (`guards` with `stages: ['input']`) judge the person's words and leave the note alone, since it is the host's own text.

The legacy runtime, `agent()`'s default, has no seat for the note. Its session's `send()` rejects and its `stream()` throws when `applicationNote` is set at all, a blank note included, before any memory hook or model call, with an error that names the option and `runtime: 'gmi'`. TypeScript checks for extra properties only on an object literal, so an options object built apart from the call (a variable, a spread, one object shared by both runtimes) that carries `applicationNote` compiled on a legacy session through 0.21.5 and answered with the note dropped; such a send now rejects and its `stream()` throws. Leave the field out on `runtime: 'legacy'`, or move the session to `runtime: 'gmi'`.

### Upgrading from 0.21.7 or earlier

- Every GMI with cognitive memory (`agent({ runtime: 'gmi' })`, `gmi()`, and a host of `AgentOS.create()` whose memory manager renders its block with the library's assembler) sends a new preamble and new section headings in its memory block. The preamble says to answer from the memories when the person asks about something they told the agent or that happened between them, the newest when two disagree, and to say it does not remember only when nothing there answers; on every other turn the memories shape the reply. Through 0.21.7 it said "Don't announce" and "Never list", and the Relevant Memories and Recent Experiences headings, and the hybrid block's one recall heading, said "don't announce" and "never list", words that also covered a turn in which the person asks for what they told the agent. Each heading keeps its name; only the words in its parentheses changed, at the length they had. The preamble is no longer than it was in any style ([Output Sections](#output-sections)).
- A structured line, the default style's, is `- (<age>, <date>) <text>`, with `They said: ` in front of what the person said and `You said: ` in front of the agent's own reply ([Trace Lines](#trace-lines)). Through 0.21.7 it was `- [<type>] <text> (<age>, <date> | <confidence> | relevance: <score> | tags: <up to three tags>)`. The type tag, the confidence label, the relevance figure and the tags are gone: every trace a GMI filed read `moderate confidence`, since it files each at confidence 0.8, and the tags carried the persona id and, where a turn sends it, the user id, which the block no longer shows. A trace's stored confidence and tags are unchanged, so the recall ranks its candidates as before. The line is shorter, so a block of the same budget holds more whole memories, and which memories fit may shift. `formatMemoryTrace(trace, 'structured')` returns the new line. Narrative and emotional lines keep their form and take the same speaker label. On a learning layer's turn with no learner, which reads the session's scope other turns share, a person's line is labelled only on the turn of the user it was filed for, and lines filed with no second user carry no label ([Trace Lines](#trace-lines)). A host's own fact filed with sourceType `user_statement` (the default of `AgentMemory.remember()` and `encode()`) and `user` as its first tag reads as the person's words; give it another first tag or another `sourceType` to keep it unlabelled.
- The preamble also shortened three lines to hold its size with the new rule: Relational Signals reads "Modulate TONE, not words." without "Never state explicitly.", Graph Associations reads "Use for depth." without "(connected memories)" and "richer context and connection", and Partial Memories reads "Express uncertainty naturally." without "(feeling-of-knowing)" and its example. An agent is no longer told in the preamble never to state a trust or bond signal outright; a host that needs that says it in its own system prompt.
- Besides the GMI hosts above, every caller of the library's assembler gets the new preamble, headings and lines: `AgentMemory.getContext()`, and a direct `assembleForPrompt()` or `assembleMemoryContext()` call.
- No setting brings the old words or the old line back. A host that parsed block lines reads the new form: the age and the date in the leading parentheses, then the speaker label where there is one, then the text. A host that needs a trace's type, confidence, score or tags reads them from the traces (`retrieve()` returns each with its `type`, `provenance`, `retrievalScore` and `tags`), not from the block.

### Upgrading from 0.21.x or earlier

- The memory block's default budget is 6,400 tokens; through the 0.21 releases it was 1,600. A memory that sets no `recall.budget.totalTokens` takes it: `memory.recall` on `agent({ runtime: 'gmi' })` and `gmi()`, a persona's `cognitiveMemoryConfig.recall`, and the `recall` of a manager a host of `AgentOS.create()` builds in `gmiManagerConfig.cognitiveMemoryFactory`. The other recall defaults are unchanged: `retrieval` is `'dense'`, `rerank` is `'none'` and `capture` is `'metadata'`, so a turn's recall ranks its candidates as before and calls no new provider; the budget decides how many of them the block shows.
- What a host sees: a turn's memory block holds up to 6,400 tokens where the model's retrieved-context share allows it ([Budget and the prompt share](#budget-and-the-prompt-share)). A memory whose recall filled the 1,600 sends up to 4,800 more tokens in the request that carries the block, by the assembler's count of about four characters a token, and the block shows memories the smaller one left out. PromptEngine counts the same text as up to 5,052 more on a model id that contains `gpt-4` ([The budget and the delivery count](#the-budget-and-the-delivery-count)). The turn's record reads `budget.requested: 6400`. On a model whose share leaves the block less than 6,400 (a context under 32,000 tokens, or a larger one in a turn with enough other retrieved context), the record's `budget.effective` is what the share leaves, with `clampReason: 'prompt_share'` (`'zero_remaining'` when it leaves nothing), and a block over it is rendered again at it from the turn's one recall, with one `memory.recall.budget_clamped` line: a model of 8,000 tokens of context still takes at most 1,600. That re-render makes no retrieval or embedding call on a manager with `reassembleForBudget`, as `CognitiveMemoryManager` is; a host of `AgentOS.create()` whose `cognitiveMemoryFactory` returns a manager of its own without that method is asked through `assembleForPrompt()` again at the lower budget, a second recall on each such turn, so on a model whose share held the 1,600-token block and does not hold the larger one, that host sets `recall.budget.totalTokens` to what its smallest model's share holds, or implements `reassembleForBudget`, to keep one recall a turn ([Budget and the prompt share](#budget-and-the-prompt-share)). A memory that sets `budget.totalTokens` keeps the budget it set. The default runtime is unchanged: its memory provider keeps `memoryProviderOptions.tokenBudget` (2,000 by default). So is a direct `assembleForPrompt()` call, which passes its own budget.
- A GMI turn also holds the memory block to what the request's fixed parts leave of the model's context: the system prompt, the current turn's messages, the memory message's frame and overhead, any host note, the tool schemas the request carries, the turn's response schema as its instruction or its payload, a response format the turn forwards, and the request's passthrough parameters, which nothing reduces ([Budget and the prompt share](#budget-and-the-prompt-share)). Through the 0.21 releases only the share bounded the block, and a turn with long fixed parts could send a request over the model's context. With 27,000 tokens of fixed parts (the system prompt, the question and the memory message's frame and overhead) on a 32,000-token model, a 1,600-token block fits and a 6,400-token one does not: that turn sends a block of at most 5,000 tokens, and its record reads `budget.effective: 5000`. On a model id containing `gpt-4`, where PromptEngine counts one of the block's tokens as 1.053, the 5,000 tokens left are divided by that rate: the block is at most 4,748 tokens (`floor(5000 ÷ 1.053)`), and the record reads `budget.effective: 4748` and `budget.blockTokenRate: 1.053`. On either model the record reads `clampReason: 'fixed_prompt'` and `budget.fixedPromptTokens: 27000`, and the turn's `memory.recall.budget_clamped` line reads `reason: 'fixed_prompt'` with the same `effective`. The bound holds a memory that sets `budget.totalTokens` too: its budget is the one it set wherever the fixed parts leave that much, and smaller where it took the request past the model's context. A host that reads `clampReason`, or the log line's `reason`, as one of a closed list adds `fixed_prompt` to it. A host's own prompt engine gets the bound when it has `estimateFixedPromptTokens`.
- A GMI turn holds the earlier history and the other retrieved context to what the request has room for. Each prompt is built with the tokens its request carries beside it taken off the model's context: the tool schemas, a response schema's instruction or payload, a response format the turn forwards, and the passthrough parameters (`PromptComponents.reservedTokens`). Through the 0.21 releases PromptEngine reduced the history and the other context against the whole context, so an agent with long tool schemas, or a turn with a long response schema, could send a request over the model's context with no `TOKEN_BUDGET_EXCEEDED_POST_OPT` warning. Such a turn sends less of the earlier history, and its result's `historyOmitted` counts the messages truncation left out; a history a utility AI summarizes is named in `modificationDetails.summarizedComponents` instead, and `historyOmitted` is not set. PromptEngine also drops earlier messages by the count its budget step measures them with (the model's rate, an assistant message's tool calls with their arguments, and 5 tokens a message): through the 0.21 releases it counted four characters a token with no per-message overhead, so the history it kept could measure twice what it was held to (twenty messages of 20 characters against 100 tokens kept all twenty, 200 tokens). A history held to its 35% share keeps fewer messages: twenty of 105 tokens in a 1,400-token share keep the newest 13, where they kept 14. On a turn with a response schema, the tool schemas are counted only where the request carries them: the gateway of `createCompletionGateway` sends such a request without tools. A host's own `CompletionGateway` says what it sends through the optional `toolsSentWithSchema` and `responseFormatReplacedWithSchema`; without them its tool schemas and a forwarded response format stay counted. The passthrough parameters are counted as the hop's provider sends them where a built-in provider writes the request (no gateway, or a gateway whose `requestWrittenByProvider` answers true, as `createCompletionGateway`'s does), so a `response_format` that Gemini and Anthropic strip no longer takes the response schema's payload out of the count; on a host's own gateway without that method they are counted whole, beside the tools and the response format they could replace: a turn on such a gateway that passes `tools` or a `response_format` there reserves the turn's own tools and format as well, where earlier releases counted the passthrough in their place. On a hop whose provider sends each tool call's id, type and function alone (OpenAI, OpenRouter, Ollama, Requesty and the other providers that use OpenAI's request builder except Opper), Gemini's thought signatures in the history are left out of the history's count, so a Gemini-recorded tool round that fits as such a hop sends it is no longer left out and reported in `historyOmitted`. Gemini, Opper and requests whose writer is unknown count them. A host's own prompt engine receives the reservation as `reservedTokens` and reserves nothing until it reads it ([Budget and the prompt share](#budget-and-the-prompt-share)).
- To keep the earlier block, set the budget: `memory: { recall: { budget: { totalTokens: 1600 } } }` on `agent()` and `gmi()` (inside `cognition.memory` where the agent sets one of its own), or `recall: { budget: { totalTokens: 1600 } }` on a manager.
- Two settings send the model no memory block:
  - **Memory off for the agent.** `memory: false` on `agent({ runtime: 'gmi' })` and `gmi()`; on the default `light` profile an agent that sets no `memory` has none, and an agent whose `cognition` is a config with a `memory` of its own sets `cognition: { memory: false }`. A host of `AgentOS.create()` passes no `gmiManagerConfig.cognitiveMemoryFactory`, or returns nothing from it for a session. The agent, or that session's GMI, then has no cognitive memory: its turns file nothing into it and recall nothing from it.
  - **A budget of 0.** `memory: { recall: { budget: { totalTokens: 0 } } }`, or `recall: { budget: { totalTokens: 0 } }` on a manager. The memory still files each turn and runs its recall, the turn's record lists every candidate left out for the budget, and no block is sent ([Recall Budget](#recall-budget)).

  Both act on cognitive memory. What a host's own `memoryProvider.getContext` returns, and a souled agent's `<memory_recall>` block, follow their own settings ([`souledAgent()`](../getting-started/HIGH_LEVEL_API.md#souledagent-soul-plus-a-memory-wiki)).
- Whether memory is on for a user is the host's decision, made for each user. Laws may require cross-conversation memory to be off by default for minors (for example, California Business and Professions Code section 21812, operative 1 July 2027, added by [Senate Bill 1119](https://leginfo.legislature.ca.gov/faces/billTextClient.xhtml?bill_id=202520260SB1119)), and the library does not know a user's age.

### Upgrading from 0.19.0 or earlier

- A memory rerank (`recall.rerank`) whose call answers after `timeoutMs` is a timeout, however the call took that long. Through 0.19.0 a provider that holds the calling thread for its whole pass, as the `local` cross-encoder did in those releases, won the race against its own deadline: its answer was used, the capture read `{ provider: 'local', ..., ms }` with an `ms` past `timeoutMs`, and it never counted toward the back-off. Now its order is dropped and the recall keeps its own order, the capture reads `{ provider: 'none', reason: 'timeout' }`, one `memory.recall.rerank_skipped` line is written, and three in a row skip the reranker for 60 seconds (`backoff`). A host on `{ kind: 'local' }` at the default `timeoutMs` (1,500 ms) whose pass takes 2.3 s got a reranked block on 0.19.0; it now gets the block in recall order, and from the fourth turn the reason `backoff`. The time is counted from the moment the recall calls the reranker, so a pass that waits behind other work on the thread counts that wait too. A host whose passes run longer than `timeoutMs` and that wants them used raises `timeoutMs` above its pass time (at most 2,147,483,647). An `llm` rerank, whose call yields while its model answers, times out at its deadline as before.

### Upgrading from 0.18.0 or earlier

- A GMI turn's RAG and long-term-memory text reach the model as a note from the application in the newest user message. The framed cognitive memory block has its own preceding user message ([Where the block goes in the request](#where-the-block-goes-in-the-request)). Through 0.18.0 that message was one string, `Context:\n<the retrieved text>\n\nUser Query: <the words>`, and neither label is sent now. A host that parsed `User Query:` out of a captured request must stop: when the person's message is one string, the words are the last text part of the newest user message, or the end of its string on a one-string provider, and a message sent as parts (several text parts, images, or both) keeps all of its parts in order, with the note in front of them, or on a one-string provider at the start of the first text part, where an image may come before it ([Where the block goes in the request](#where-the-block-goes-in-the-request)). On `anthropic`, `gemini`, `openai` and `openrouter`, when the person's message is one string and carries a host note or other retrieved text, the newest user message's `content` is an array of two text parts. The `openai` provider sends that array to the server its `baseUrl` (or `OPENAI_BASE_URL`) names, so an OpenAI-compatible server behind it must take a user message whose `content` is an array of text parts. For a host that calls PromptEngine itself: the `openai_chat` and `anthropic_messages` templates send the note this way, `generic_completion` opens the retrieved text with the same line where `Context:` was, and a prompt with retrieved text and no user message at its end carries the note alone, in place of the `Based on the following context:` sentence.

### Upgrading from 0.17.3 or earlier

- The agent's own earlier replies, the traces with sourceType `agent_inference` and the tag `assistant` that a GMI files as semantic traces, are shown as past exchanges in its words and not under the facts heading. Under `retrieval: 'dense'` such a trace is shown in Recent Experiences, and under `'hybrid'` in the one recall section, as an `[episodic]` line whose content starts `You said: `; a graph association to one reads the same way ([Trace Lines](#trace-lines)). The stored traces are not changed: the block reads the sourceType and the tag each time it is built, so the replies a store holds from earlier versions, which carry the same tag, are shown the new way with no migration. In a dense block such a reply draws on Recent Episodic's share, and `lineOutcomes` and the recall capture report it under `recentEpisodic` where 0.17.3 reported `semanticRecall`, so which recalled memories fit the block may shift. A reply the graph walk reaches from another memory is a Related Context line: it draws on Graph Associations' share and is reported under `graphAssociations`, as every association is, so with `recentEpisodic` at 0 a reply can still appear there. A trace a host files with sourceType `agent_inference` and without the `assistant` tag is shown exactly as before: in a dense block a semantic one stays under the facts heading and is reported under `semanticRecall`, and an episodic one stays in Recent Experiences.
- A store loads traces stored in the same millisecond by id, compared character code by character code, in the whole-brain hydration of its first recall and in `hydrateScope`. Through 0.17.3 they loaded in an order each engine's query plan left open: on SQLite it followed how the rows were read (in the order they were stored in one store, the newest first in another), and on PostgreSQL it also changed as rows were updated, so two loads of the same traces could differ. A host sees it in the memory block a GMI sends (`agent({ runtime: 'gmi' })`, `gmi()`) and in a turn's `memoryRecall.candidates`: equally scored traces of one millisecond are listed by id, and the same traces give the same block on SQLite and on PostgreSQL, and from one load to the next. On either engine, two such traces can come back in the other order than before. Traces stored in different milliseconds load as before.

### Upgrading from 0.17.2 or earlier

- `recall.rerank` refuses at construction two values 0.17.2 accepted, with a `RecallOptionError` (reason `invalid_value`) and one `memory.recall.option_rejected` line naming the field. A `local` one's `revision` in upper or mixed case (`rerank.revision`): give the commit id in lower case, as Hugging Face Hub shows it; 0.17.2 matched the id case-insensitively and loaded the files from the id as written, which finds the lower-case folder on a case-insensitive file system and misses it on a case-sensitive one. A `timeoutMs` above 2,147,483,647 (`rerank.timeoutMs`): a timer set past it runs after 1 ms, so on 0.17.2 such a rerank timed out on every turn and the turns answered unreranked. `agent()`, `gmi()`, a persona's `cognitiveMemoryConfig.recall`, `CognitiveMemoryManager.initialize()` and `applyRecallConfig()` all refuse them.

### Upgrading from 0.17.1 or earlier

- `CognitiveMemoryConfig.rerankerService` is no longer read for memory recall: set `recall.rerank` (`'none'`, the default; `{ kind: 'local', model, revision }`; `{ kind: 'llm', invoke, model }`; see [Recall](#recall)). Through 0.17.1 a manager given a `rerankerService` reranked every recall with the service's default provider, a remote one included. It now calls no provider but the one `recall.rerank` names, writes one `memory.recall.option_ignored` line (`option: 'remote_provider'`) when it initialises with a service, and returns the service from `getRerankerService()` as before. The capture's `reranker.provider` is `none`, `local` or `llm`; the manager no longer records `other`. A reranked recall scores the best 20 candidates (`maxCandidates`; through 0.17.1, the first 100), and under `retrieval: 'hybrid'` the rerank now orders the cut and leaves each line's relevance as it was.
- `LOCAL_RERANKER_MODELS` no longer lists `BAAI/bge-reranker-large` and `sentence-transformers/ce-ms-marco-TinyBERT-L-4`, and names the MiniLM models by their repositories' current ids, `cross-encoder/ms-marco-MiniLM-L6-v2` and `cross-encoder/ms-marco-MiniLM-L12-v2`; `LocalRerankerModel` narrows with it, so code that types one of the removed or earlier ids as a `LocalRerankerModel` no longer compiles. `LocalCrossEncoderReranker` loads any id it is given, the removed and earlier ones included.
- `LocalCrossEncoderReranker`'s default model id is `cross-encoder/ms-marco-MiniLM-L6-v2` (it was `cross-encoder/ms-marco-MiniLM-L-6-v2`, the same repository's earlier id). A host that fetched the model's files ahead into a cache folder named for the earlier id, and builds the provider without a `defaultModelId`, names the earlier id or moves the folder.
- `memory.recall` gains `rerank` (a `local` one's `revision` a whole commit id in lower case; `timeoutMs` at most 2,147,483,647); `LocalCrossEncoderConfig` gains `revision` and `localFilesOnly`; `LlmJudgeReranker`'s `diagnostics.providerMetrics` gains `scoringFailures` and `listwiseFailed`; `CognitiveMemoryManager` gains `recallReady()` and `applyRecallConfig()`. `MEMORY_RERANK_MAX_DOCUMENTS` is deprecated and read by nothing.
- `memory.recall` (and a manager's `recall`) gains `retrieval`, `'dense'` by default: a memory that sets none, or sets `'dense'`, recalls and renders as before, byte for byte. `'hybrid'` fuses the dense, exact-words and recency legs into one deduped pool and shows it as one Relevant Memories section ([Recall](#recall)). A value other than the two, or `retrieval` on the default runtime, is refused at construction (`RecallOptionError`, `option: 'retrieval'`). The capture's `LegAbsentReason` gains `no_scopes`, which a hybrid recall with no `scopes` reports for its exact-words and recency legs: a `switch` or `Record` over the reasons needs it.
- Under `'hybrid'`, a memory question reserves room for exact-words hits past the cut, so `retrieve()` can return up to `topK` plus one in ten of it; a manager's `recall.memoryQuestion` replaces the English rule. `CognitiveRetrievalOptions` gains `supplied`, `MemoryAssemblerInput` gains `reservedIds`, and `diagnostics.recall` gains `reserve` and `suppliedRejected`. A call that passes nothing new recalls and renders as before.
- `MemoryBudgetAllocation` gains the optional `recall` share; an allocation of the seven fields still type-checks. A hybrid block's `allocation` sets it, with `semanticRecall` and `recentEpisodic` at 0, and its lines report `section: 'recall'`, so `AssembledLineOutcome['section']` and the capture's `section` include `'recall'`: a `Record` keyed by every section needs a `recall` entry.
- `retrieve()`'s `diagnostics.recall` gains `retrieval`, and under `'hybrid'` the pool (`ranked`), the `lexicalBackend` and the fusion's `timings`. `MemoryStore` gains `scoreForRecall(traces, mood, options)`, and `@framers/agentos/cognition/memory` exports `fuseRankedLists` (reciprocal rank fusion over any number of lists; `reciprocalRankFusion` is unchanged) and `RECALL_CONSTANTS`.
- A Brain row whose metadata names no `scopeId` loads under its `scope_id` column in a store's hydration and in a scope's hydration (`hydrateScope`), as the by-id load (`loadTracesForRecall`) reads it. Through 0.17.1 the two hydrations loaded it under `''`, so after a restart a recall of its scope did not return it, and a by-id load of it then answered nothing. Rows this store and the `Memory` facade write name both, and load as before.

### Upgrading standalone memory

`Memory.recall()` now reads the source, confidence and trust policy stored with each trace.
When a row lacks a policy, the reader uses the source's default policy. A row with no source
or policy counts as a user statement and allows personalization only, unless `ingest()` cut it
from a document: that text may be claimed as fact and does not lapse. This applies to existing
rows too. `minConfidence` now compares the confidence a row holds. Standalone `AgentMemory.recall()` previously ignored `usableFor`. It now requires
every requested use to pass, so a store of user statements alone returns no results for
`authorization` or `factClaim`. Omitting `usableFor` keeps the same recall order.
A policy with a flag missing allows no more than its source does by default, and words held
back as an unproven premise support neither use. When an agent rewrites a trace with
`memory_update`, or merges traces in words of its own with `memory_merge`, the new words
support neither. A merge that joins the old words keeps the uses that every source permits, and
lapses when the first of those sources does.

### Upgrading from 0.17.0 or earlier

- A trace's trust policy is written into its Brain row's metadata (`policy`) and read back when a store loads the row. Through 0.17.0 a trace loaded from the Brain (a fresh store's hydration) had no policy, so a `retrieve()` with `usableFor` let it through whatever policy it was stored with; a user statement, stored with `usableForAuthorization: false`, passed an `authorization` check after a restart. A row an earlier release wrote holds no policy and loads as before.
- A recall whose query the embedding manager gives no vector reports the dense leg as `{ ran: false, reason: 'no_embedder' }` in the recall capture's `legs`, and the process writes one `memory.recall.leg_absent` line (`leg: 'dense'`, `reason: 'no_embedder'`). Through 0.17.0 the leg read `ran: true` with no candidates. The recall returns no traces, as before. `MemoryStore.query` sets `emptyQueryVector: true` on its result then, and an error the embedding call throws is rethrown unchanged, known by `isQueryEmbeddingFailure(error)`.
- The capture's dense leg counts in `ineligible` the traces the `usableFor` trust-policy check dropped; through 0.17.0 it read 0. `retrieve()`'s `diagnostics.recall` carries the `legs` the capture reports.
- `MemoryStore` gains `loadTracesForRecall(ids)` and `addTraceListener(listener)`; see [Lexical and Hybrid Search](../text/LEXICAL_AND_HYBRID_SEARCH.md#reading-memory-traces-by-id-and-following-a-store). The ranking `retrieve()` returns and the block are unchanged.

### Upgrading from 0.16.0 or earlier

- A GMI turn sizes the memory block for the model each hop is sent to. When what the model's retrieved-context share (20% of its context) leaves after the turn's RAG and long-term-memory text is smaller than the block, the block is rendered again at that remainder from the turn's one recall: no second retrieval and no embedding call, and memories drop whole. Through 0.16.0 every model was sent the block assembled at the full budget, joined to the other context, and PromptEngine cut or summarised the joined text when the share was smaller. A model whose share holds the block gets the same block as before. See [Budget and the prompt share](#budget-and-the-prompt-share).
- PromptEngine takes the memory block as `PromptComponents.memoryContextText`, counts it into the prompt and never reduces it: when the prompt must be reduced, only `retrievedContext` is summarised or truncated, to what the share leaves beside the block. Through 0.16.0 the GMI joined the block into `retrievedContext`, so a reduction could cut or summarise it. A prompt nothing was reduced in is the same byte for byte: the block goes first, joined to the other context with `\n\n---\n\n`, as the GMI joined it.
- For a host that calls PromptEngine itself: the `anthropic_messages` and `generic_completion` templates send `retrievedContext`, and with it the memory block, in front of the person's words ([Where the block goes in the request](#where-the-block-goes-in-the-request)), as `openai_chat` does; through 0.16.0 they left it out. A prompt over its budget whose other context already fits beside the block leaves that context as it is and reports no cut.
- For a host that calls PromptEngine itself: on a prompt over its budget, `retrievedContext` is truncated to what the summariser is asked for (the share less the overrun), where through 0.16.0 the truncation kept the whole share; a target of 0 removes it (`removedComponents`) instead of asking the summariser for an empty summary. `PromptEngineResult.metadata.contextTokens` holds PromptEngine's counts of the memory block and of the other context before and after the budget step.
- A GMI turn's recall record (`GMIOutput.memoryRecall`, a session's `memoryRecall`) is the record of the hop that served the turn: its `budget` names the hop, the share and any clamp or re-render, and `delivery` says what reached the model. The `MEMORY_SOURCES_AVAILABLE` chunk and the runtime stream's `memorySources` update carry the assembly's record, without those fields. See [Recall Capture](#recall-capture).
- `ICognitiveMemoryManager` gains the optional `reassembleForBudget(context, tokenBudget)`, which `CognitiveMemoryManager` implements; the bridge asks a manager without it through `assembleForPrompt` again, at the lower budget, with the turn's query and scopes. A manager whose `reassembleForBudget` rejects is not asked again: the hop is sent no block.
- `IPromptEngine` gains the optional `acceptsMemoryContextText`, which PromptEngine sets. A host's own prompt engine without it is handed the memory block joined in front of `retrievedContext` with `\n\n---\n\n`, as through 0.16.0, so it still sends the block; such an engine can cut or summarise the block, and the record's `delivery.memoryBlockTokens` is 0, since only PromptEngine reports its counts.
- The bridge's trace entries "Cognitive memory assembly failed." and "Cognitive memory re-render for a model hop failed." carry the error's class (`errorName`), not its message, which can quote the turn's words. Through 0.16.0 the first carried `error` with the message.
- On `agent({ runtime: 'gmi' })` and `gmi()`, a `memory.recall` set beside a `cognition.memory` of the agent's own is not applied, as through 0.16.0, and the construction now writes one `memory.recall.option_ignored` line (`option: 'memory_recall'`). Set `recall` inside `cognition.memory`.
- On `gmi()`, `memory: null` is the option unset, as on the rest of `agent()`: on the `'light'` profile, and on a `CognitionConfig` that sets no memory, it leaves cognitive memory off. Through 0.16.0 the sessions ran without memory while the learning manifest reported the memory loop live, and a `memoryProviderOptions.tokenBudget` beside it wrote a `token_budget` `option_ignored` line.

### Upgrading from 0.15.124 or earlier

- `memory.recall` on `agent()` and `gmi()` sets the memory block's budget (`budget.totalTokens`, the whole block; 1,600 by default through the 0.21 releases, 6,400 after them) and the capture (`capture`, `'metadata'` by default), and the GMI's memory bridge asks for the manager's `recall.budget.totalTokens` in place of a fixed 1,600. Through the 0.21 releases a memory that set none assembled its block in those 1,600 tokens; after them, a memory keeps that block by setting `budget.totalTokens: 1600` ([Upgrading from 0.21.x or earlier](#upgrading-from-021x-or-earlier)). See [Recall Budget](#recall-budget).
- `CognitiveMemoryManager.initialize()` and `createAgentCognitiveMemory()` refuse a `recall` that holds a value of the wrong kind, or that is not an object or holds a `budget` that is not one, with a `RecallOptionError` naming the field. Through 0.15.124 they took any value.
- `createAgentCognitiveMemory()` puts `memory.recall` over the persona's `cognitiveMemoryConfig.recall` field by field, `budget.totalTokens` included: an agent budget that leaves the total unset keeps the persona's.
- On a GMI agent with cognitive memory on, `memoryProviderOptions.tokenBudget` never sized the memory block; when it is set and no `memoryProvider.getContext` reads it, the agent's construction writes one `memory.recall.option_ignored` line (`option: 'token_budget'`). On the default runtime, or with memory off, a `memory.recall.budget.totalTokens` that no `memoryProvider.getContext` reads writes one with `option: 'recall_budget'`.
- A GMI turn that fails after its memory assembly carries that assembly's capture on its error output (`GMIOutput.memoryRecall`), so a session's `stream()` settles `memoryRecall` with it. Through 0.15.124 the error output carried none.
- The capture record's `embedder` names the embedding provider and model of a memory `agent()` or `gmi()` builds.
- The GMI's reasoning-trace entry "Cognitive memory context assembled." no longer lists `includedMemoryIds`. It carries `tokensUsed`, `candidates`, `included`, `leftOut`, `retrieval`, `reranker` and `legsAbsent`, and lists the ids again with `recall: { traceIds: true }` on the memory manager's configuration. See [Recall Capture](#recall-capture).
- `assembleForPrompt()` returns a recall capture on `capture` unless the manager's `recall.capture` is `'off'`, and a GMI turn carries it as `GMIOutput.memoryRecall` and on a session's `send()` result as `memoryRecall`. The fields are optional, so a memory manager or an `IGMI` that sets none compiles unchanged. The runtime stream carries the record only under `'metadata+stream'`, so a stream consumer sees nothing new by default. The block is the same byte for byte with any capture setting.
- `LlmJudgeReranker` answers with `diagnostics` (`providerId: 'llm-judge'`, its `rankingModel` or `''`, latency, the passages it scored), so the capture names it `llm`. A manager's memory recall passes `maxDocuments: 100` on its rerank call, the limit `RerankerService` applied when the call named none.

### Upgrading from 0.15.122 or earlier

- A memory line that does not fit whole in what is left of its section is left out and its room goes to the next line that fits; no memory line carries ` …[cut]` (the persistent-memory text keeps its own `<!-- truncated -->` marker). The rule covers a retrieved trace, a graph association and the involuntary memory, for every caller of `assembleMemoryContext()` and `assembleForPrompt()`. In 0.15.121 and 0.15.122 such a line was cut at a word boundary to fit and ended with `…[cut]`, so a block that held a cut line now holds one memory fewer, or a shorter one that fits in its place. A block whose memories all fit is unchanged. See [Overflow: whole memories only](#overflow-whole-memories-only).
- The assembled context carries `lineOutcomes`: for each trace the block was given a line for, whether the block shows it (`included`) or not (`left_out`, with the reason `section_full` or `budget`), and the line's tokens. The field is optional on `AssembledMemoryContext`, so a memory manager that returns its own context compiles unchanged.

### Upgrading from 0.15.121 or earlier

- A graph association that leads to a trace the block already holds (a retrieved trace past the three that seed the graph walk, or the involuntary memory) is left out of Related Context, so the trace appears once and the next association takes its room. In 0.15.121 such a trace appeared in its own section and again, whole, in Related Context; through 0.15.120 the repeat was cut to 150 characters.
- The second pass, which spends the budget the first pass left unspent, only adds to the block: every line the first pass rendered stays, in its section and its order. In 0.15.121 the second pass rendered a section again from the start on its larger room, and a long item the first pass skipped could be cut to fit and push out a shorter line the first pass showed (a Related Context line, or a recalled trace).
- `MemoryAssemblerInput.graphContext`, which `assembleMemoryContext()` takes, is `(string | MemoryGraphAssociation)[]`: an entry is a plain line or `{ traceId, text }`. Through 0.15.121 it was `string[]`. Code that reads its elements as strings no longer type-checks; narrow each one first:

  ```typescript
  const lines = (input.graphContext ?? []).map((item) => (typeof item === 'string' ? item : item.text));
  ```

- `createAgentCognitiveMemory` passes the `cognitiveMemoryConfig` of the persona it is given to the manager it builds: `tokenBudget`, `encoding`, `decay`, `workingMemoryCapacity`, `observer`, `reflector`, `graph` (laid over its `{ backend: 'knowledge-graph' }`) and `infiniteContext`, a field or key set to `undefined` or `null` keeping the default. The persona loaders drop the `null` values a persona read from JSON holds inside `cognitiveMemoryConfig` (a field, a key inside a field, or the whole config set to `null`), so a host's `cognitiveMemoryFactory` gets a persona that matches `CognitiveMemoryPersonaConfig`. Through 0.15.121 the fields were declared and nothing read them, so the manager ran on the default shares and settings. `featureDetectionStrategy` is still not read: `createAgentCognitiveMemory` runs `'keyword'`. `infiniteContext` takes effect only with `maxContextTokens`, which `createAgentCognitiveMemory` does not set.

### Upgrading from 0.15.120 or earlier

What callers see differently in the memory block and its formatters:

- `assembleForPrompt()` renders each recalled trace whole. A trace that does not fit what is left of its section is left out (in 0.15.121 and 0.15.122 it was cut at a word boundary and ended with `…[cut]`; see [Upgrading from 0.15.122 or earlier](#upgrading-from-015122-or-earlier)), and budget a section leaves unused flows to the sections with content (see [Overflow Redistribution](#overflow-redistribution)), so a section can hold more than its share. Through 0.15.120 each trace was cut to about 300 characters (350 in the narrative style), and only Semantic Recall took budget other sections left unused.
- `formatMemoryTrace` and `formatMemoryTraces` (exported from `@framers/agentos/cognition/memory`) return the whole content of a trace when called without `maxChars`. Through 0.15.120 they cut it to about 300 characters (350 in the narrative style). A caller that needs a bound passes `formatMemoryTrace(trace, style, { maxChars })`.
- `assembleForPrompt()` puts a graph association's whole content in Related Context, and leaves the association out when it does not fit what is left of the section (in 0.15.121 and 0.15.122 it was cut to fit). Through 0.15.120 every association was cut to 150 characters.
- The involuntary memory is chosen from the traces the turn did not retrieve: every retrieved trace is left out of its pool, including one that did not fit the block. Through 0.15.120 only the traces that made it into the block were left out.
- A `tokenBudget` share of exactly 0 turns its section off. With the budget other sections leave unused flowing to the sections with content, a 0 share would otherwise still render its section. The default allocation has no zero share, so a host that sets none sees no change.
- Each line carries the UTC date the trace was stored after its age, and an age from a week on reads `N days ago`. Through 0.15.120 a line carried no date and an age from a week on read `Nw ago`. Ages of a day or more count UTC calendar days between the stored date and the turn's date, so the age and the date agree: a trace stored at 23:00 UTC on 2026-10-12 reads `27 days ago, 2026-10-12` at 00:30 UTC on 2026-11-08, one more than the whole 24-hour periods between them.
- The returned `allocation` holds the shares the assembly used, not the configured ones.

## Recall

A memory's `recall` setting holds seven fields. On `agent({ runtime: 'gmi' })` and `gmi()` it is `memory.recall`; on a persona, `cognitiveMemoryConfig.recall`; on a manager, the `recall` of its configuration, which a host of `AgentOS.create` sets on the manager its `gmiManagerConfig.cognitiveMemoryFactory` builds.

```typescript
const assistant = agent({
  runtime: 'gmi',
  provider: 'openai',
  memory: {
    embedding: { provider: 'openai' },
    store: { path: './brain.sqlite' },
    recall: {
      budget: { totalTokens: 2400 },
      retrieval: 'hybrid',
      rerank: { kind: 'local', model: 'cross-encoder/ms-marco-MiniLM-L6-v2', revision: '233902d25c440f23af6f7d6e94d2946bac0bee0a' },
      capture: 'metadata',
    },
  },
  learning: { agentKey: 'assistant', mode: 'off' },
});

// The same fields on a manager:
await manager.initialize({ ...config, recall: { budget: { totalTokens: 2400 }, retrieval: 'hybrid', capture: 'metadata' } });
```

| Field | Values | Default | What it changes |
|---|---|---|---|
| `budget.totalTokens` | An integer of at least 0 | 6,400 | The size of the whole memory block a GMI turn sends, its preamble included; a model whose retrieved-context share holds less, or of whose context the prompt's fixed parts leave less, is sent a smaller block ([Recall Budget](#recall-budget)) |
| `maxTraces` | An integer from 1 to 1,000 | 20 | The most memories one recall returns for the block: the dense leg's cut under `'dense'`, the pool's cut under `'hybrid'` in place of `constants.topK`, after which a memory question's exact-words reserve can add at most one in ten of it (at least one). A call's own `topK`, and a retrieval policy's, come first. The budget then decides how many the block shows ([Recall Budget](#recall-budget)) |
| `retrieval` | `'dense'`, `'hybrid'` | `'dense'` | How a turn finds its memories, and whether the block shows them in two sections or in one (the legs, the pool and the rules below) |
| `order` | `'cognitive'`, `'relevance'` | `'cognitive'` | The order the dense leg ranks and cuts its candidates in: the six-signal score, or similarity alone with a neutral mood. With a reranker the final order is the reranker's blend, and under `'hybrid'` an exact-word hit can still come first (Order, below) |
| `rerank` | `'none'`, `{ kind: 'local', model, revision }`, `{ kind: 'llm', invoke, model }` | `'none'` | Whether a model reorders the recall's best candidates before the block is assembled (Rerank, below, and [Memory rerank](../text/RERANKING.md#memory-rerank)) |
| `capture` | `'metadata'`, `'metadata+stream'`, `'off'` | `'metadata'` | What a turn records of its recall and where the record goes, never what the block holds ([Recall Capture](#recall-capture)) |
| `speakerLabelStyle` | `'default'`, `'provenance'` | `'default'` | For the current user's own statements, `'provenance'` changes “They said” to “User asserted”. In both styles, disputed or explicitly asserted statements use “User asserted” and agreements use “Agreed”. |

Omitting all seven fields has the same effect as setting each to its default. A manager's `recall` also takes `constants` and `memoryQuestion` (both below), `traceIds` ([Recall Capture](#recall-capture)) and `embedder`, a label the capture copies. `agent()` and `gmi()` refuse a value of the wrong kind when the agent is built, and a manager when it initialises, naming the field ([Sessions served by GMIs](../getting-started/HIGH_LEVEL_API.md#sessions-served-by-gmis-runtime-gmi) lists the construction rules).

**Order.** `recall.order` sets the order the dense leg ranks and cuts its candidates in, under `'dense'` and `'hybrid'` alike. `'cognitive'`, the default, is the six-signal score ([Retrieval Priority Scoring](#retrieval-priority-scoring)): strength, recency and the mood weigh beside similarity, and each recall adds strength to its five best memories, so what was said or recalled lately leads. An old fact nearest the question keeps little more than its similarity term (0.35 × its cosine) and its importance once its strength and recency have decayed, while a line said a moment ago adds 0.10 of recency and a quarter of its strength to its own similarity term: a store with twenty or more fresh lines of far lower similarity can fill the recall's 20 places with them and cut the fact before the block is built, at any budget. `'relevance'` ranks and cuts the dense leg on similarity alone with a neutral mood: `scoringWeights` of similarity 1 and the other five signals 0, and `neutralMood: true`, each only where the call passes none of its own, read by the store's query and by the memory graph's re-score. A recall still records its accesses on its five best memories, and under `'relevance'` they no longer order the next one. Under `'relevance'` a memory the dense leg found carries its similarity to the question as its score (its `retrievalScore`), and under `retrieval: 'dense'` a retrieval `policy`'s `minScore` (0.28 by default) is compared with it, so a policy set for the six-signal score can suppress a recall (`diagnostics.suppressed: 'weak_hits'`) that `'cognitive'` returns. The setting applies to every recall the manager runs, a direct `retrieve()` included; `AgentMemory.getTracesByType()` and `getRelationalMemories()`, which list one type's memories for an empty question, keep the six-signal order. Under `'hybrid'` the setting orders the dense leg's list, which the fusion reads; the other legs, the fused order, the memory-question reserve and a reranker work as under `'cognitive'`, so with a reranker the final order is the reranker's blend, an exact-word hit can still come first, and a memory only the exact-words or recency leg found keeps its cognitive score as its `retrievalScore`. `agent()` and `gmi()` refuse `order`, any value, where no cognitive recall runs (the default runtime, or a GMI agent with memory off), and refuse a value other than the two.

```typescript
const assistant = agent({
  runtime: 'gmi',
  provider: 'openai',
  memory: { embedding: { provider: 'openai' }, recall: { order: 'relevance' } },
});
```

**A host with no embedding model.** Cognitive memory embeds every trace it stores and every query it recalls for, whatever the recall setting. A manager is built on an `embeddingManager`, and an `agent()` or `gmi()` memory that finds no embedding model fails the session's first turn with an error naming `memory.embedding`. `'hybrid'` does not lift that: its exact-words and recency legs run beside the dense leg and carry a turn alone whenever the dense leg returns nothing, which happens when the embedder gives the turn's query no vector or throws, and when the vector search finds no memory in the turn's scopes (When something is missing, below). Set `memory.embedding`.

`recall.retrieval` sets how a turn finds its memories. `'dense'`, the default, is the vector recall: the store's query by meaning and its six-signal ranking ([Retrieval Priority Scoring](#retrieval-priority-scoring)), shown in Relevant Memories and Recent Experiences. `'hybrid'` adds two legs and fuses all three into one pool:

| Leg | What it reads | How many |
|---|---|---|
| `dense` | The vector index, as `'dense'` reads it: the query embedded once, the six-signal ranking, the memory graph's activation | `topK × overFetch` (60) |
| `exact_words` | The store's full-text index (`memory_traces_fts`, or Postgres's tsvector column) through the storage adapter's full-text query; on a store with no Brain, an in-process index of the words of the traces this process filed or loaded (with a vector store that outlives the process, a trace another process filed is not in it), a query word matching the words that begin with it | `topK × overFetch` (60) |
| `recency` | The newest traces | `recentTopK` (10) |

The turn's scopes, types and `timeRange.after` are inside each leg's query, so another user's or organization's rows are never read, and a trace under `minConfidence` or one whose trust policy refuses the asked `usableFor` passes no leg (`legs[].ineligible` counts them, with no id). A `retrieve()` with no `scopes` gets the dense leg over the store's known scopes and nothing from the other two, which never read without a scope: the capture reports them `{ ran: false, reason: 'no_scopes' }` and `lexicalBackend: 'none'`.

**The pool.** Every candidate of every leg stays in the pool, an exact-words-only one included, ordered by reciprocal rank fusion: `0.7 / (60 + dense rank) + 0.3 / (60 + exact-words rank) + 0 / (60 + recency rank)`, a leg that did not return a trace adding nothing. Equal scores keep a fixed order: by exact-words rank, then by recency rank (newest first), then by id, so recency-only candidates follow every other candidate. A trace only the exact-words or recency leg found carries the store's cognitive score with similarity 0 (`MemoryStore.scoreForRecall`) as its `retrievalScore`, never a rank-fusion score. A trace deleted while the legs ran leaves the pool. A rerank (`recall.rerank`, below) orders the cut pool and leaves every fused score and each trace's `retrievalScore` as they were. A recall the retrieval policy suppresses (`diagnostics.suppressed`) returns no memory and its capture records no recalled candidate, as under `'dense'`; it returns the call's supplied candidates alone (Supplied candidates, below). The pool is cut at `topK` (20) and shown as one section, `## Relevant Memories (facts and past events, most relevant first — for context; answer when they ask)`, in fused order, on the `recall` share (unset: the Semantic Recall and Recent Episodic shares together; see [Default Budget Allocation](#default-budget-allocation)).

| Constant | Start | |
|---|---|---|
| `rrfK` | 60 | The rank smoothing |
| `denseWeight` | 0.7 | |
| `sparseWeight` | 0.3 | The exact-words leg's weight |
| `recencyWeight` | 0 | The recency leg adds candidates and moves no fused score |
| `overFetch` | 3 | The dense and exact-words legs return `topK × overFetch` |
| `topK` | 20 | The pool's cut (a turn's `topK` sets it) |
| `nearDuplicate` | 0.80 | The token-set Jaccard index at which two memories are one |
| `recentTopK` | 10 | The recency leg's size |

They are `RECALL_CONSTANTS`; a manager's `recall.constants` lays values over them by name, for a bench that tunes them, and they move only through measured runs. A name that is not one of the eight, a count (`topK`, `overFetch`, `recentTopK`) that is not an integer from 1 to 1,000, a `nearDuplicate` outside (0, 1], or any other value that is not a finite number of at least 0 is refused at construction.

**When exact words changes the block.** At these constants an exact-words-only candidate does not reach the block of a large store: at exact-words rank 1 it scores 0.3 / 61 = 0.0049, below a dense-only candidate at rank 60 (0.7 / 120 = 0.0058), so with sixty dense candidates it sorts after them and the cut at 20 leaves it out (the capture records it `left_out`, reason `budget`). Exact words changes the block where a candidate is in both lists, since its two terms add, and where the dense leg returned fewer than sixty.

**Dedupe.** Two candidates whose words (runs of letters, digits and `_`, lower-cased, stop words dropped) are equal or have a Jaccard index of at least `nearDuplicate` are one memory: a trace a consolidation pass rewrote, or two writers filed from one exchange, differ in a few words, while two memories of one subject that differ in a fifth of their words stay apart. A changed value keeps two texts apart in two ways. A one-character word counts, a stop word among them (`a`, `i`), though the exact-words leg drops it, so "My locker number is 7" and "My locker number is 9" are two memories, and so are "We meet in room A" and "We meet in room I". Two texts that each hold a word with a digit the other lacks (a different number, code, date or amount) are two memories whatever else they share, so a correction of such a value is never dropped as a duplicate, however long the text. A correction that changes one word with no digit is one memory with the text it corrects when the two share eight or more other words (8 of 10 is 0.80), and the newer text stays: of two near-duplicates whose words differ, the one with the newer `createdAt` is kept, since such a pair is most often one memory after a correction or a rewrite and the later text is its current state. It takes the better of the two fused scores and the higher-ranked one's place, and keeps its own `ranks` (the legs that found its text), so "My sister Ana moved out of the old riverside flat last spring and now lives in Lisbon" is shown where the older text ending "Porto" ranked, and the Porto text is not shown. Two candidates with the same words, or a pair of which one has no `createdAt` (a supplied candidate given none), keep the higher fused score; on equal scores the newer, in the older one's place, and with no time to compare, the one earlier in the pool. A candidate dropped against a text that a newer one then replaced is looked at again: it stays dropped only when it repeats a kept text, so `duplicateOf` always names a text it repeats. Each kept text then carries the best fused score and the highest place of the texts it stands for (its own and those dropped against it), so a text kept again takes its score and place back. A memory corrected twice, each correction one word apart from the text before and the first and last two words apart, shows its first text beside its last: the middle text is dropped against the last, and the first repeats no kept text, so it is kept. Under `'dense'` all three show. The capture records the other `left_out` with reason `dedupe` and `duplicateOf`, the id it repeats, and a re-render for a model hop keeps that record. A graph association whose memory the cut pool holds, in the same words or nearly, is not shown in Related Context. The check reads the pool after its cut at `topK`, so when the memory a dropped candidate repeats is past the cut, the graph can still lead to the dropped one: Related Context then shows it, and the capture records it `included` under `graphAssociations`, with its `duplicateOf`.

**Memory questions.** A turn that asks about something said before gets room for what only its exact words found. The rule, `isMemoryQuestion(turnText)` (exported from `@framers/agentos/cognition/memory`), lower-cases the turn's text and matches, each at a word boundary, one of: `remember`, `recall`, `remind me`, `did i (say|tell|mention)`, `have i (told|mentioned|said)`, `what did i (say|tell)`, `what was my`, `what('s| is) my … (name|favou?rite|birthday)`, `last time`, `earlier (i|you) (said|mentioned)`, `you (said|told me)`. A typographic apostrophe (`’`, as a phone keyboard types it) reads as `'`. It is deterministic, calls no model, and reads English only. A host replaces it on the manager with a function of the turn's text (a JSON persona cannot hold one); one that throws, returns a promise (its rejection is handled), or answers anything but `true`, is read as no:

```typescript
await manager.initialize({ ...config, recall: { retrieval: 'hybrid', memoryQuestion: (text) => /\b(remember|lembra)\b/i.test(text) } });
```

When it fires, the candidates found by exact words and not by meaning that the cut at `topK` left out are reserved, in exact-words rank order, at most one in ten of `topK` and at least one (2 at `topK` 20). They follow the cut in `retrieve()`'s `retrieved`. A reserve is room, never a promise: before the recall section fills, it sets aside each reserved line's whole tokens while they fit, in reserve order; the other lines then fill what is left in fused order, and the reserved lines render after them. A reserved line that does not fit whole is left out (`section_full`, or `budget` when the section had no room at all), and a line that lost its room to a reserve is `section_full`. The capture records `memoryQuestionReserve: { fired, added }` every turn (`fired` when the rule said yes, whatever it found; `added`, the reserved lines the block shows), marks each reserved candidate `reserve: true`, and the process writes `memory.recall.reserve_fired` with `added` at debug level. With the capture `'off'` the block reserves the same room. At the starting constants an exact-words-only candidate never reaches the cut of a store with sixty dense candidates ([When exact words changes the block](#recall)), so on a large store the reserve is how a memory question shows such a memory.

**Supplied candidates.** A caller adds facts it holds outside the memory (an account's plan, an attachment's text) to one call's pool with `supplied`, on `assembleForPrompt()` or `retrieve()`:

```typescript
const context = await manager.assembleForPrompt('Which plan am I on?', 1600, mood, {
  scopes: [{ scope: 'user', scopeId: 'u1' }, { scope: 'organization', scopeId: 'acme' }],
  supplied: [{ id: 'acct-plan', text: 'The account is on the Team plan, renewed 2026-10-01.', scope: { scope: 'organization', scopeId: 'acme' }, score: 0.5, createdAt: Date.UTC(2026, 9, 1) }],
});
```

- **Scope.** `scope` is required and must equal one of the call's `scopes`, `scope` and `scopeId` as passed on both sides (`'acme'` and `'Acme'` are two). A candidate outside them, and every candidate on a call with no `scopes`, is dropped before the pool, so it is never shown and its id is never recorded: the capture counts it in `suppliedRejected.outOfScope` and the process writes `memory.recall.supplied_rejected` with the counts alone. A caller's data for another user or organization cannot reach a turn that does not read that scope.
- **What drops one.** A supplied candidate has no type, confidence or trust policy, so a call that sets `types`, `minConfidence` or `usableFor` drops every one; so does a blank `id` or `text`, an `id` given twice, and a `createdAt` before `timeRange.after`. A call adds at most `topK × overFetch` (60), as many as a leg returns, the best-scored first and the unscored after them. These count as `suppliedRejected.ineligible`. One whose `id` names a memory the pool or the store holds is that memory and is not added, so a caller's text never takes a stored memory's id and hides its Related Context line: one the pool holds is shown as that memory and not counted, and one only the store holds counts as `ineligible`.
- **Score.** `score` is on the caller's own scale and is compared with the fused scores as it is; a retrieval policy's `minScore` reads the recalled memories alone, so a supplied score neither lifts weak hits past it nor is suppressed with them. Those are at most 0.0164 at the starting constants (`1 / 61` with both weights), so a score above about 0.02 puts the candidate ahead of every recalled memory; without one it takes the lowest fused score of the pool. The capture records it with `ranks: { supplied: n }` and that score.
- **Shown, never stored.** A kept candidate joins the pool before the dedupe and the cut and is shown as a semantic memory line with its own age and date (`createdAt`, or now) and no speaker. Its `retrievalScore` is 1, a fact the caller vouches for, and its `score` orders the pool; the line shows neither. Nothing supplied is written to the store, recorded as accessed, focused in working memory or used to seed the memory graph's walk.
- **Hybrid only.** Under `'dense'` there is no pool: supplied candidates are not read, and are counted as `ineligible` with the same line. `agent()` and `gmi()` pass none: a host that builds its own manager passes them to `assembleForPrompt()`.

**When something is missing.** The turn goes on with what can run. The capture names each leg that did not run with its reason, and the process writes one `memory.recall.leg_absent` line per leg and reason. A reranker that does not answer leaves the recall in its own order, and the capture's `reranker` gives the reason.

| Missing | What runs | The capture | Log line |
|---|---|---|---|
| No `memory.store` (no Brain) | Meaning, exact words in process, recency | `lexicalBackend: 'in_process'` | none |
| An embedder that gives the query no vector, or throws | Exact words and recency | `dense`: `no_embedder` | `memory.recall.leg_absent` |
| A Brain with no full-text index | Meaning and recency | `exact_words`: `no_index`, `lexicalBackend: 'none'` | `memory.recall.leg_absent` |
| A leg whose query throws | The other legs | that leg: `query_error` | `memory.recall.leg_absent` |
| A recall with no `scopes` | Meaning | `exact_words` and `recency`: `no_scopes`, `lexicalBackend: 'none'` | `memory.recall.leg_absent`, one for each leg |
| Every leg | The other sections; no recall section | every leg absent, no candidates | `memory.recall.leg_absent`, one for each leg and reason |
| The local rerank model, while it loads | The recall, in its own order | `reranker`: `loading` | `memory.recall.rerank_skipped` |
| The local rerank model, after a failed load or with Transformers.js not installed | The recall, in its own order. On Node a later call can retry the worker load after 60 seconds | `reranker`: `unavailable` | `memory.recall.rerank_unavailable` (`load_failed` or `missing_dependency`), once per process for each |
| A rerank reached `timeoutMs`, or the local worker queue was full | The recall, in its own order | `reranker`: `timeout` | `memory.recall.rerank_skipped` |
| A usable answer from the reranker: it threw, left out a candidate it was sent, or put a score in for one it could not compute | The recall, in its own order | `reranker`: `error` | `memory.recall.rerank_skipped`; `memory.recall.rerank_failed_scoring` with the count for a substituted score |
| A reranker after three failures or timeouts in a row | The recall, in its own order, for 60 seconds | `reranker`: `backoff` | `memory.recall.rerank_skipped`, once when the back-off begins |

The leg rows are `'hybrid'`'s. Under `'dense'` the dense leg is the only one: a query the embedder gives no vector recalls no memory, with the same `no_embedder` reason and line, and an embedding call that throws fails the turn's memory assembly, which the GMI records in its reasoning trace ("Cognitive memory assembly failed.") before it sends the turn with no block. The rerank rows hold under both ([Memory rerank](../text/RERANKING.md#memory-rerank) has each reason in full). No line carries a memory's text, the turn's text or an id.

The dense leg reads a scope whose vector query throws as a scope with no memories, under `'hybrid'` as under `'dense'`: the store's query cannot tell that failure from a scope that has no collection yet, so the leg runs with that scope's candidates missing and reports no reason.

**No new call.** Hybrid embeds the query once, as dense does, and calls no vendor: the exact-words and recency legs read the store and the process.

**Not `HybridRetriever`.** [`HybridRetriever`](../architecture/hybrid-retriever.md) is a separate class a caller builds beside a manager, with a BM25 index of its own and the `rerankerService` it is given. The manager's recall does not use it, and `recall.retrieval` changes nothing in it. [Lexical and Hybrid Search](../text/LEXICAL_AND_HYBRID_SEARCH.md#other-lexical-search-in-the-package) sets the two beside the package's other lexical search.

**Rerank.** With cognitive memory enabled, recall runs on each user-initiated turn with text when the memory policy allows recall. When a configured, available reranker scores eligible candidates, that work is part of the turn. `recall.rerank` reranks the recalled memories, under `'dense'` and `'hybrid'` alike. `'none'`, the default, runs no reranker. `{ kind: 'local', model, revision }` scores with a cross-encoder on the host, at a pinned commit of the model's repository (`revision` is a whole commit id in lower case; a branch, a tag or an upper-case id is refused): scoring sends no memory text over the network. `{ kind: 'llm', invoke, model }` has the host's own model call judge them, which sends the turn's text and the first 200 characters of each candidate to that model's provider. No remote reranking service is offered for memories, no environment variable turns a rerank on, and a `rerankerService` on the manager's configuration is not read for memory recall ([Memory rerank](../text/RERANKING.md#memory-rerank) holds the settings, the bounds and the notes on memories and remote services).

```typescript
await manager.initialize({
  ...config,
  recall: { rerank: { kind: 'local', model: 'cross-encoder/ms-marco-MiniLM-L6-v2', revision: '233902d25c440f23af6f7d6e94d2946bac0bee0a' } },
});
await manager.recallReady(); // the model has loaded, or was found unavailable
```

The reranker scores the recall's best 20 candidates (`maxCandidates`) against the turn's own text inside `timeoutMs` (1,500 ms for `local`, 10,000 for `llm`), and they are reordered by `0.7 × the score each holds + 0.3 × its rerank score`; the candidates past `maxCandidates` keep their order after them. When `maxCandidates` exceeds `topK`, `'dense'` widens retrieval (when the reranker can attempt a pass, bounded by `min(maxCandidates, topK × overFetch)`) and `'hybrid'` keeps per-source fetch limits at `topK × overFetch` while drawing up to `maxCandidates` candidates from the existing deduplicated pool (which can hold candidates across multiple legs) before slicing to `topK`, falling back to the ordinary top `topK` pre-rerank hits when the reranker skips or fails. Under `'dense'` the score is the trace's retrieval score, and the blend replaces it. Under `'hybrid'` it is the fused score as a share of the best positive recalled fused score in the rerank window, clamped to 0–1: the fused scores and each trace's `retrievalScore` stay; on a memory question, a reserved candidate promoted into the final `topK` cut is not repeated (and carries no `reserve` flag), while any remaining reserved candidate appends after the cut (carrying its `rerankScore` in the capture if it fell inside the scored window, or no `rerankScore` if it sat past the window). A supplied candidate in the window is scored with the rest; its `score` is on the caller's scale, so supplied scores do not set the denominator when the window has a positive recalled fused score (negative supplied scores clamp to a share of 0, and scores above the denominator clamp to 1). When only supplied candidates have positive scores in the window, the highest positive score in the window sets the denominator; if no score in the window is positive, every entry gets a share of 0. A memory deleted while the reranker runs leaves the recall and its record, as one deleted while the legs ran does. A rerank never fails a turn. Until the local model has loaded (`loading`), after a failed load or with Transformers.js missing (`unavailable`), when the deadline expires or the local worker queue is full (`timeout`), on a provider's error, an answer that leaves a candidate out or a substituted score (`error`) and for 60 seconds after three failures in a row (`backoff`), the order stands and the capture's `reranker` gives the reason. On Node the local model runs in a shared worker process when the host can start the worker and uses a compatible model cache. A host with a custom cache or an unavailable worker scores in process. The worker queue holds four waiting requests by default (`maxQueuedPasses`). Waiting for the worker counts toward the deadline, and scores that arrive late are discarded. The first load starts when the manager initialises. The first session turn of an `agent({ runtime: 'gmi' })` or `gmi()` opens its manager on demand, so its first turns can record `loading` ([Memory rerank](../text/RERANKING.md#memory-rerank)). A built manager's rerank changes through `applyRecallConfig({ rerank })`, never by writing its configuration: the provider is built once.

A host can open the manager early or update it between turns with [`agent.applyRecallConfig()`](../getting-started/HIGH_LEVEL_API.md#change-recall-between-turns). The call updates recall for all sessions using that manager and waits until the reranker's load settles or the reranker is stopped by replacement or shutdown.

## Recall Budget

A GMI's memory bridge assembles each turn's block within the manager's `recall.budget.totalTokens`: the whole block, the preamble included, in tokens of about four characters. Unset, it is 6,400 (`DEFAULT_RECALL_BUDGET_TOKENS`). A model whose retrieved-context share holds less is sent a smaller block ([Budget and the prompt share](#budget-and-the-prompt-share)): a block fills the whole 6,400 only where 20% of the model's context, less the turn's other retrieved context, is at least 6,400, which for a turn with no other retrieved context is a model of 32,000 tokens of context, and where the request's fixed parts (the system prompt, the current turn's messages, the memory message's frame and overhead, any host note, the tool schemas the request carries, the turn's response schema as its instruction or its payload, a response format the turn forwards, and the request's passthrough parameters) leave at least 6,400 tokens of that context. At 0 the turn sends no block and its capture records every candidate left out with the reason `budget`; the turn goes on, and the memory still files the turn and runs its recall.

```typescript
await manager.initialize({ ...config, recall: { budget: { totalTokens: 2400 } } });

// The same setting on an agent's memory:
const assistant = agent({ runtime: 'gmi', provider: 'openai', memory: { embedding: { provider: 'openai' }, recall: { budget: { totalTokens: 2400 } } } });
```

`initialize()` checks the recall settings before it builds anything: a `budget.totalTokens` that is not an integer of at least 0, a `capture` outside the four levels below, a `retrieval` other than `'dense'` and `'hybrid'`, an `order` other than `'cognitive'` and `'relevance'`, or a `rerank` that is neither `'none'` nor a `local` or `llm` setting with its fields, is refused with a `RecallOptionError` naming the field (`option`, with `reason: 'invalid_value'`, or `'unsupported_provider'` for a `rerank` of another `kind`), after one `memory.recall.option_rejected` line. A host of `AgentOS.create` sets `recall` on the manager its `gmiManagerConfig.cognitiveMemoryFactory` builds; `agent()` and `gmi()` set it from `memory.recall` ([GMIs from agent()](../GMI.md#gmis-from-agent)). The bridge reads it at each turn, so a change to a built manager's configuration applies from its next turn. A direct `assembleForPrompt()` call passes a budget of its own, and `AgentMemory.getContext()` passes its caller's `tokenBudget`, 2,000 by default.

**What the budget counts.** The GMI's block is counted whole, its preamble and section headers included, at about four characters a token (`estimateMemoryTokens`). A host's `memoryProvider.getContext()` block on `agent()` without cognitive memory is counted the same way on the `<memory_recall>` string the model receives, its tags, note, keys, dates and escapes included, plus one token for each `^` data mark, which a tokenizer reads as a token of its own beside the next word (`memoryRecallBlockTokens`); records past the budget are left out from the last, then catalog entries where the first record would not fit beside them, then the first record's text is cut to fit. So one `budget.totalTokens` gives both runtimes blocks of about the same size.

**How many memories compete for it.** A recall's cut is `recall.maxTraces` memories, 20 when unset, plus under `'hybrid'` a memory question's exact-words reserve; a call's own `topK` or a retrieval policy's replaces it. A host's `memoryProvider.getContext()` is passed it as `maxTraces`, and its block carries at most that many records; unset, its records are not capped. When the budget is large and the memories short, the limit binds first: at 6,400 tokens a dense recall of 20 short memories can fill half the budget. Set `maxTraces` high enough that the budget binds, for example to compare two runtimes at one budget:

```typescript
const assistant = agent({
  runtime: 'gmi',
  provider: 'openai',
  memory: { embedding: { provider: 'openai' }, recall: { budget: { totalTokens: 6400 }, maxTraces: 60 } },
});
```

### Budget and the prompt share

PromptEngine gives retrieved context 20% of a model's context (`PROMPT_CONTEXT_SHARE`; the context is the model's `optimalContextTokens`, else its `maxContextTokens`). The memory block shares that room with the turn's other retrieved context, the RAG text and the long-term-memory text, which the share holds first. The block is also held to what the prompt's fixed parts leave of the model's context. For each model hop of a turn, the GMI works out the block's budget with `effectiveRecallBudget`:

```
effective = max(0, min(budget.totalTokens, floor(0.20 × context) − other context, floor((context − fixed parts) ÷ rate)))
```

An 8,000-token model has a share of 1,600 tokens. A turn with 1,400 tokens of long-term-memory text leaves 200 for memory, so a block of more than 200 tokens, assembled at the default 6,400, is rendered again at 200: the same candidates and sections through the assembler alone (`reassembleForBudget`), with no retrieval, embedding or rerank call, and the memories that do not fit drop whole. With no other retrieved context the same model takes at most its whole share, 1,600 tokens, of the 6,400. The other context is sized with the assembler's estimate of about four characters a token. PromptEngine counts with its own estimate, 3.8 characters a token for a model id containing `gpt-4` and 4.2 for one containing `claude`, so on a `gpt-4` model a block and other context that the clamp fit into the share can be over it by PromptEngine's count, by up to 5.3% of the share. PromptEngine takes the difference from the other context, to nothing where it must, and the record's `delivery.otherContext.cutBy` names the cut; it never reduces the block. A block with no other context beside it, or with less than the difference, therefore stays over the share by PromptEngine's count: on a 32,000-token `gpt-4` model with no other retrieved context, a block that fills the 6,400-token budget is sent whole, and PromptEngine counts its 25,600 characters as 6,737 tokens, 337 over the 6,400-token share ([The budget and the delivery count](#the-budget-and-the-delivery-count)).

The fixed parts are the ones no step of PromptEngine's budget reduces: the system prompt, the current turn's messages, the memory message's frame and overhead, any host note, the tool schemas the request carries, the turn's response schema as its instruction or its payload, a response format the turn forwards, and the request's passthrough parameters. PromptEngine never reduces the memory block either, so a block that fits the share can still take the request past the model's context when the fixed parts are long; the last term of the formula holds the block to what they leave. A 32,000-token model has a share of 6,400 tokens, the whole default budget. A turn whose fixed parts (the system prompt, the question and the memory message's frame and overhead) come to 27,000 tokens leaves 5,000 of the context, so a block of more than 5,000 tokens is rendered again at 5,000 (the `rate` is 1 on most model ids, below), where a 1,600-token block is sent as it is. The bound holds a budget a host sets as it holds the default.

That term sizes the block. The earlier history and the other retrieved context are held by PromptEngine's budget step, which sees the prompt and not what travels beside it: the tool schemas are a request parameter, a response schema's payload is another, and a response schema's instruction is written into the prompt after it is built. So the GMI counts those for each request, with a response format the turn forwards and the request's passthrough parameters (`customModelParams`), and passes the count to the prompt build as `PromptComponents.reservedTokens`. PromptEngine takes the reservation off the model's context before it reduces the history and the other context, and keeps them only within what is left beside the parts it counts and the block. A 32,000-token model at a rate of 1, with 24,000 tokens of system prompt, question and memory-message overhead including the frame, 3,000 tokens of tool schemas and 10,000 tokens of earlier history, is sent a 5,000-token block and no earlier history: the request is 32,000 tokens. With nothing reserved, PromptEngine would keep about 3,000 tokens of the history beside a prompt it counts as 32,000, and the request would be about 35,000.

- **What is counted.** PromptEngine's `estimateFixedPromptTokens` counts the system prompts, `userInput`, the current turn's messages (with the tool round the turn's first message belongs to) and any tools in the prompt's components, each as the budget step counts it, and the cognitive memory message's frame and overhead. It also counts the frame for any application note or retrieved text attached to the current user message, including the host's note and its separator. On a later model call of a turn, where that note is a user message of its own after the tool results, it counts that message's 5 tokens too; the budget step counts them while the note has text to send. The GMI adds the tool schemas the turn offers, as PromptEngine's estimate of their JSON, and the turn's response schema as the hop carries it. On a hop whose prompt carries the schema (no payload of that provider and model takes it), that is the schema's instruction, which is written into the prompt as a system message after PromptEngine builds it. On a hop whose request carries the schema as a parameter (a strict `json_schema`, Anthropic's JSON output format or forced schema tool, Gemini's `responseSchema`), it is that payload, as PromptEngine's estimate of its JSON: the payload travels beside the prompt, as the tool schemas do. The completion gateway gives it through `schemaPayload`; a gateway of the host's own without that method has no payload counted. On a turn with a response schema the tool schemas are counted only where the request carries them. `createCompletionGateway` sends such a request the schema and no tools, and says so through `toolsSentWithSchema`, so its turn counts none: an agent with 30,000 tokens of tool schemas on a 32,000-token model still sends a block on a response-schema turn. A gateway of the host's own without that method, or one whose method answers true, has the tool schemas counted, as a request that carries both needs. The GMI adds the response format the turn forwards (`responseFormat`, a JSON schema it carries included), which the request sends as given, as PromptEngine's estimate of its JSON. On a turn with a response schema it is left out only where the gateway sends the lowered schema in its place: `createCompletionGateway` does, and says so through `responseFormatReplacedWithSchema`. A gateway of the host's own without that method, or one whose method answers false, may pass the format through to its provider, so it is counted beside the schema. The GMI also adds the request's passthrough parameters (`customModelParams`), as PromptEngine's estimate of their JSON. Where a built-in provider writes the request (a GMI without a gateway calls it directly, and the gateway of `createCompletionGateway` says so through `requestWrittenByProvider`), they are counted as the hop's provider sends them: without the keys the provider strips: Gemini's fields (`generationConfig` among them) on an OpenAI, OpenRouter or Anthropic hop, OpenAI's `response_format` on a Gemini or Anthropic hop, Anthropic's `output_config` on an OpenAI or Gemini hop. The CLI bridges never read them and have none counted. OpenAI and the providers that send through its request builder (MiniMax, Groq, Mistral, Together, xAI, Venice, bf16.ai, Opper, Requesty, LiteLLM), OpenRouter, Anthropic and Gemini write them over the request's top-level fields last, so there their `tools` replace the turn's tool schemas, and where the provider accepts it, their `response_format` replaces the response format or the schema's payload. Requesty's typed `responseFormat` takes only `json_object`, a `response_format` in `customModelParams` goes out as written, a schema included, and other vendors' parameters are stripped. The count excludes fields the request replaces. Gemini and Anthropic strip `response_format` and still send the schema's payload, so a `{ type: 'json_object' }` written for an OpenAI primary leaves the payload counted on a Gemini or Anthropic hop. Ollama writes them into its `options`, where they replace nothing, and a provider of the host's own has them counted whole, beside what they might replace. A `CompletionGateway` of the host's own without `requestWrittenByProvider`, or one that answers false, may write the request its own way whatever provider its hop names (the passthrough parameters at the root of an OpenAI-compatible body, say), so its passthrough parameters are counted whole, beside the tools and the response format they could replace: a `response_format` of 7,300 tokens on such a gateway's Gemini hop is in the reservation. A host can pass tools or a schema of its own there, on a request the gateway sends without the turn's own tools too. The record's `budget.fixedPromptTokens` is the sum, and the tool schemas, the response schema's part, the forwarded response format and the passthrough parameters are the `reservedTokens` the prompt is built with. Called by a host, `estimateFixedPromptTokens` also counts the components' own `reservedTokens`. For a template that receives memory in its retrieved context, it also counts the memory entry's source and content labels when that context is a list.
- **What is not.** The history before the turn and the other retrieved context, which PromptEngine reduces when the prompt is over its budget, to nothing where it must. It drops the oldest earlier messages by the count its budget step measures them with (each message's text at the model's rate, an assistant message's tool calls with their arguments as the request sends them where the template sends them (the OpenAI chat template does, the built-in Anthropic and generic templates do not, and a host's own template, one registered under a built-in's name included, is counted as sending them), each call's Gemini `thoughtSignature` with it except where a built-in provider that sends only a call's id, type and function writes the request (`ModelTargetInfo.requestWrittenByProvider` on an OpenAI, MiniMax, Groq, Mistral, Together, xAI, Venice, bf16.ai, LiteLLM, OpenRouter, Requesty or Ollama hop), the thinking the model receives with it, and 5 tokens for the message), so the history it keeps fits what it was held to: twenty earlier messages of 20 characters held to 100 tokens keep the newest ten, and four earlier tool rounds whose calls carry about 2,500 tokens of arguments each, on an 8,000-token model, keep the newest round. A direct call with no `userInput` and no current-turn messages keeps at least the newest earlier message, with the tool round it belongs to, even where that is over the target. PromptEngine subtracts `reservedTokens` from the model's context. It counts the cognitive memory message's frame and message overhead against that context, while the retrieved-context share counts the block text itself. Any host note or other retrieved text uses a separate frame on the current user message. The history and retrieved-context shares are 35% and 20% of the whole context. What a `beforeModelCall` hook adds to the built prompt is not counted on a turn's first model call, by the block's bound or by the reservation: the hook runs after the prompt is built. On `agent({ runtime: 'gmi' })` and `gmi()` the runtime's own hook adds the chain-of-thought instruction to each call that offers tools (about 95 tokens by default; `chainOfThought: false` sends none), the schema's instruction on a `generate()` of an agent with a response schema, and a `memoryProvider`'s recall, then runs `onBeforeGeneration`. On a later model call of a turn that sizes a memory block (after a tool round or a repair), the GMI asks what the hook will add before it builds the prompt (`GMIBaseConfig.modelCallAdditions`, which that runtime answers with those three texts) and adds the count to the reservation: each system text with the blank line that joins it, and the recall message with a message's 5 tokens. So the block a later call sends again fits beside them. What `onBeforeGeneration` changes is never counted. The reply's output tokens: the bound sizes the block against the model's context as PromptEngine budgets it, and reserves no room for the reply.
- **Two estimates, one bound.** The fixed parts are counted with PromptEngine's estimate and the block is rendered in the assembler's, four characters a token. On a model id containing `gpt-4` PromptEngine counts 3.8 characters a token, so 1,000 of the block's tokens read 1,053 there ([The budget and the delivery count](#the-budget-and-the-delivery-count)). The `rate` of the formula is that ratio, and what the fixed parts leave is divided by it: 1,000 tokens left on such a model give the block a budget of 949, whose 3,796 characters PromptEngine counts as 999. The record's `budget.blockTokenRate` is the rate, `1.053`, wherever it is above 1. On every other model id the rate is taken as 1 and the record carries none: a `claude` id's 0.953 never gives the block more than what is left. The share's own clamp is not divided. There PromptEngine takes the difference from the other context while the turn has any, and a block with none beside it reads up to 5.3% over the share by PromptEngine's count and is sent whole, as above: 6,737 tokens against a 6,400-token share on a 32,000-token `gpt-4` model. That block still fits what the fixed parts leave of the model's context, by PromptEngine's count, because this bound is the one divided.
- **Fixed parts over the context.** A turn whose fixed parts alone are as large as the model's context, or larger, is sent no block (`clampReason: 'zero_remaining'`), and its prompt goes out as PromptEngine built it, with the earlier history and the other retrieved context reduced to nothing and the `TOKEN_BUDGET_EXCEEDED_POST_OPT` warning when it is over; with tokens reserved, the warning's message gives them. AgentOS adds no check of its own before the call.
- **A host's own prompt engine** gets the bound when it has `estimateFixedPromptTokens`; without the method its block is sized by the share alone, as before. It is handed the reservation as `PromptComponents.reservedTokens`, in its own `estimateTokenCount`, and reduces its prompt for it only if it reads the field. A count that throws, or is not a finite number of at least 0, leaves the share alone to size the block, with one warning in the turn's reasoning trace.

On every hop:

- A hop whose budget holds the block gets the turn's first rendering unchanged.
- Each fallback hop is sized for its own model, always from the turn's first rendering and its one recall: a turn whose primary fails before any output and whose fallback has a smaller context sends the fallback a smaller block, and a fallback with a larger context gets the first rendering whole.
- Each later model call of the turn (after a tool round or a repair) is sized the same way, from the same first rendering, beside its own fixed parts: the turn's tool calls and results are among them, and so is what the runtime's hook adds. A call whose tool result leaves less than the block gets the block rendered again at what is left, the next call with more room gets the first rendering whole, and a call whose fixed parts fill the model's context sends no block and keeps its tool round whole, with the `TOKEN_BUDGET_EXCEEDED_POST_OPT` warning when the request is over.
- The later-call fixed estimate includes the overhead of an augmentation sent as its own user message and the blank line when a string provider joins a framed note to other text. It leaves reducible retrieved text and its framing out of the fixed parts. The retrieved-context share still includes that text.
- On a CLI provider that writes its own request (`gemini-cli`, `claude-code-cli`), PromptEngine counts the user's input, the host's note, the memory block and the other retrieved context as the provider escapes them (`&amp;`, `&lt;`, `&gt;`) in a request of tagged messages, and as raw text in a request of one user message, which the provider sends untagged. Retrieved context it cuts to its share is measured escaped until it fits. A block whose escaped text is more than the fixed parts leave of the model's context is rendered again from the turn's recall at the budget that scales it to fit, up to three times.
- A budget of 0, from either bound, sends the hop no block; the record lists every candidate left out for the budget.
- A manager without `reassembleForBudget` is asked through `assembleForPrompt()` again, at the lower budget, with the turn's query and scopes, on the hops of the turn's first model call. On a later model call it is never asked again, since that would be a second recall: a later call whose budget is smaller than the first rendering sends no block, the record lists each memory the first rendering showed as left out with the reason `budget`, with no tokens used, and its `budget` has neither `renderFailed` nor `reassembled`. A re-render that fails, a rejected `reassembleForBudget` included, sends the hop no block and starts no second recall, and the turn goes on: the record's `budget` has `renderFailed: true` and no `reassembled`, and each memory the first rendering showed is left out with the reason `render_failed`.
- A context size or count that is not a finite number in range skips the clamp, and the block is sent as assembled.

PromptEngine counts the block into the prompt and never reduces it. When a prompt is over its budget, or the block and the other context are over the share, only the other context is summarised or truncated, to what the share leaves beside the block less the prompt's overrun, and a target of 0 removes it. Where the prompt fits its budget without the other context, the context keeps no more than it holds less the overrun, so context under its share gives the overrun up too: a prompt 230 tokens over, with 400 tokens of other context in an 800-token share, keeps 170 of them. Where the prompt is over without the other context as well, giving it up would not make the prompt fit, and the first rule alone applies. When all other context is removed and there is no host note, the current user message carries no application-note frame. The `TOKEN_BUDGET_EXCEEDED_POST_OPT` check still counts any separate cognitive memory message and its frame.

Each clamp writes one `memory.recall.budget_clamped` line (`requested`, `effective`, `hop`, `reason`: `prompt_share` when what the share left was the smaller bound, `fixed_prompt` when what the fixed parts left was, `zero_remaining`, or `invalid` for a skipped clamp), and a remainder of 0 also one `memory.recall.allocation_exhausted` line (`requested`, `candidates`). The turn's recall record names the clamp ([Recall Capture](#recall-capture)).

## Recall Capture

Every `assembleForPrompt()` returns, beside the block, a record of what the assembly recalled and what became of each candidate: `context.capture`, a [`MemoryRecallCapture`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/recall/capture.ts) of version `memory-recall-capture/1`.

```typescript
const context = await manager.assembleForPrompt('which locker holds the stove?', 1600, mood, { scopes });

context.capture;
// {
//   version: 'memory-recall-capture/1',
//   retrieval: 'dense',
//   budget: { requested: 1600, effective: 1600 },
//   tokensUsed: 412,
//   allocation: { workingMemory: 0.15, semanticRecall: 0.4, ... },
//   legs: [{ leg: 'dense', ran: true, candidates: 6, ineligible: 0, ms: 3 }],
//   lexicalBackend: 'none',
//   reranker: { provider: 'none', reason: 'none_configured' },
//   memoryQuestionReserve: { fired: false, added: 0 },
//   candidates: [
//     { id: 'mt_7', ranks: { dense: 1 }, fusedScore: 0.71, outcome: 'included', tokens: 38, section: 'semanticRecall' },
//     { id: 'mt_2', ranks: { dense: 2 }, fusedScore: 0.64, outcome: 'left_out', reason: 'section_full', tokens: 126, section: 'semanticRecall' },
//     ...
//   ],
//   timings: { legsMs: 4, fuseMs: 0, dedupeMs: 0, rerankMs: 0, assembleMs: 1, totalMs: 5 },
// }
```

Each candidate is a memory the recall returned, in the order it ranked them. Under `dense` that is the recalled list, after a rerank when one answered; under `hybrid` it is the whole pool in fused order, the candidates past the cut at `topK` and the ones the dedupe dropped included, and when a rerank answered the cut's candidates stand in the order it gave them, in the places the cut holds in that list:

| Field | Value |
|-------|-------|
| `id` | The trace's id |
| `ranks` | Its 1-based rank in each leg that returned it. Under `dense`, `{ dense: n }`, the rank the vector recall's cognitive scores gave it, before any rerank; under `hybrid`, a rank for each of `dense`, `exact_words` and `recency` that returned it, or `supplied` for a caller's candidate. |
| `fusedScore` | The score the candidates were ordered by. Under `dense`, the trace's retrieval score, after the blend with its rerank score when a rerank scored it; under `hybrid`, its reciprocal-rank-fusion score ([Recall](#recall)), at most 0.7 / 61 + 0.3 / 61 = 0.0164 at the starting constants, and not a retrieval score: a kept candidate that took the place of a near-duplicate with a better score carries that score, and a supplied candidate its own `score` (or the pool's lowest) |
| `rerankScore` | The score the reranker gave it before the blend; set only for a candidate a rerank scored |
| `outcome` | `included` when the block shows it, `left_out` otherwise |
| `reason` | Set only for a candidate left out: `section_full` when its line did not fit whole in what its section was offered, `budget` when its section was offered no tokens (or no section had a line for it; under `hybrid`, a candidate past the cut at `topK`), `dedupe` under `hybrid` when another candidate holds the same memory, `render_failed` on a GMI hop sent no block because rendering it again for the hop failed |
| `reserve` | `true` on a candidate a memory question reserved room for, past the cut ([Recall](#recall), Memory questions) |
| `duplicateOf` | Under `hybrid`, for a candidate the dedupe dropped: the id of the candidate that holds the same memory. Set with `reason: 'dedupe'`, or with `outcome: 'included'` on one the block shows only through its graph association ([Recall](#recall)) |
| `tokens` | Tokens of its line, about 4 characters a token: as rendered when included, as it would render whole when left out |
| `section` | The section of the block its line belongs to, as in [`lineOutcomes`](#overflow-whole-memories-only): `recall` for the one Relevant Memories section under `hybrid` |

The included candidates are every memory the block shows. A memory the block shows that the recall did not return (a trace reached only through its graph association) comes after the ranked ones, with empty `ranks` and a `fusedScore` of 0.

The rest of the record:

| Field | Value |
|-------|-------|
| `retrieval` | `dense` (the default) or `hybrid`, as the manager's `recall.retrieval` sets ([Recall](#recall)) |
| `budget` | `requested` and `effective`: the token budget the block was asked for and assembled in. A GMI turn's record adds the serving hop's sizing ([Budget and the prompt share](#budget-and-the-prompt-share)): `hop` (0 for the route's primary), `promptShareTokens` and `otherContextTokens` (the model's share and the other context it holds first), `fixedPromptTokens` (the prompt's fixed parts, which the block's budget is held beside in the model's context; absent on a host's prompt engine that does not count them), `blockTokenRate` (how many tokens the prompt engine counts for one of the block's on this model, which what the fixed parts leave is divided by; present only when above 1), `clampReason` (`prompt_share` or `fixed_prompt`, after the smaller bound, or `zero_remaining` when nothing was left) when `effective` is below `requested`, `reassembled: true` when the block was rendered again at `effective`, and `renderFailed: true` when rendering it again failed and the hop was sent no block |
| `delivery` | A GMI turn's record only: what reached the model. `memoryBlockTokens` (PromptEngine's count of the block, which it never reduces; the count is PromptEngine's own estimate, which on a `gpt-4` model can read above the budget's: [The budget and the delivery count](#the-budget-and-the-delivery-count)); `otherContext`, when the turn had RAG or long-term-memory text, with `ragTokens` and `longTermMemoryTokens` (the assembler's estimate), `deliveredTokens` (PromptEngine's count of what it sent) and `cutBy` (`prompt_engine_truncate` or `prompt_engine_summarize`) when PromptEngine reduced it; `issueCodes`, PromptEngine's `RAG_SUMMARIZATION_FAILED` or `TOKEN_BUDGET_EXCEEDED_POST_OPT`; `promptReplacedByHook: true` when the host's `beforeModelCall` replaced the hop's prompt, so the counts are of the prompt PromptEngine built |
| `tokensUsed`, `allocation` | As on the assembled context |
| `legs` | Each recall leg: whether it ran, why not (`reason`), how many candidates it returned, how many the eligibility checks dropped (`ineligible`, a count with no id) and how long it took. The vector recall is one leg, `dense`; its time covers the query's embedding, the vector search, the scoring and the memory graph's activation, not the rerank, and its `ineligible` counts the traces the `usableFor` trust-policy check dropped. When the embedding manager gives the query no vector, the dense leg is `{ ran: false, reason: 'no_embedder' }` with no candidates, and the process writes one `memory.recall.leg_absent` line for it. Under `hybrid` the exact-words and recency legs follow, and a call that passed `supplied` adds a `supplied` entry: the candidates it added to the pool, and in `ineligible` the ones it refused as ineligible |
| `lexicalBackend` | The full-text backend the exact-words leg read: `fts5` or `fts4` (SQLite), `postgres_tsvector`, `in_process` (a store with no Brain), or `none` when the leg did not run and under `dense`, which reads none |
| `reranker` | The reranker that scored the candidates: `{ provider: 'none', reason: 'none_configured' }` with no `recall.rerank`; with one, `local` (the cross-encoder, with its `model` and `revision`) or `llm` (the LLM judge over the host's model call, with its `model`), the `candidates` it was sent (the recall's best, at most `maxCandidates`, 20) and its `ms`; or `{ provider: 'none', reason }` when it did not answer and the order stood: `loading`, `unavailable`, `timeout`, `error` or `backoff` ([Recall](#recall), Rerank) |
| `memoryQuestionReserve` | `{ fired, added }`: whether the turn was a memory question, and how many reserved candidates the block shows ([Recall](#recall), Memory questions). Always `{ fired: false, added: 0 }` under `dense` |
| `suppliedRejected` | Set when the call refused a supplied candidate: `{ outOfScope, ineligible }`, counts with no id ([Recall](#recall), Supplied candidates) |
| `timings` | Milliseconds of each stage, rounded: `legsMs` (recall, the persistent-memory read and the prospective check, which run together), `fuseMs` and `dedupeMs` (under `hybrid`; 0 under `dense`), `rerankMs` (the rerank, whether it answered or not), `assembleMs` (the graph walk and the assembler), `totalMs` |

`embedder` is the manager's `recall.embedder`, a label of the embedding provider and model the memory was built with: `agent()` and `gmi()` set it to the ones their memory resolved, and it is unset on a manager that names none.

**Which stage a record shows.** `assembleForPrompt()` returns the assembly's record. A GMI turn's record (`GMIOutput.memoryRecall`, a session's `memoryRecall`, a runtime stream's `FINAL_RESPONSE.memoryRecall`) is the record of the hop that served the turn: the same candidates, with that hop's `budget` and its `delivery`, and, when the block was rendered again for the hop, that rendering's outcomes and `tokensUsed`. The stream's `MEMORY_SOURCES_AVAILABLE` chunk, and the `memorySources` update it becomes, carry the assembly's record, sent before the model call, so they hold neither `hop` nor `delivery`. A hop whose share held the block was sent the first rendering: its record has no `reassembled`, even when an earlier hop of the turn was sent a re-render.

**What it holds.** Ids, ranks, scores, counts and timings, never a memory's text or the query's.

**Who may read a capture.** Ids and scores can concern memories of other scopes the turn reads (an organization's, a persona's), so the host decides who sees a capture, under its logging allow-list: a capture handed to the user a turn served can name memories that user's own scope does not hold. Whether ids and scores alone expose anything across those scopes is not established; evidence that they do turns the default to `'off'`.

**Where it goes.** The manager's `recall.capture` decides; on `agent()` and `gmi()` it is `memory.recall.capture`:

| `recall.capture` | `AssembledMemoryContext.capture` | GMI turn: `GMIOutput.memoryRecall`, a session's `send()` result `memoryRecall`, its `stream()` result's `memoryRecall` promise | Runtime stream: `METADATA_UPDATE` with `memorySources`, `FINAL_RESPONSE.memoryRecall` |
|---|---|---|---|
| `'metadata'` (default) | Set | Set | Not sent |
| `'metadata+stream'` | Set | Set | Sent, the update before the reply's text; a turn that stops for the host's tool calls ends, after the host's results, with a `FINAL_RESPONSE` that carries the capture the turn announced. The runtime stream is the one `AgentOS.create()`'s `processRequest()` returns: a session of `agent({ runtime: 'gmi' })` or `gmi()` records under `'metadata+stream'` what it records under `'metadata'`, and its `stream()` parts carry no memory part |
| `'metadata+text'` | Set | Set, with a separate `memoryShown` result for recalled items shown to the model | Not sent |
| `'off'` | Unset | Unset | Not sent |

**Recall text.** With `'metadata+text'`, `memoryShown` lists the text, speaker when known, and date of the recalled items shown on the serving hop. On a souled GMI, the list includes cognitive memory items (`source: 'memory'`, with an ISO 8601 date) and the soul provider's items (`source: 'provider'`, with the date as the block phrases it). A page note carries its page and has no trace id. Other items carry the trace id, which a souled agent's host can pass to `correctUserMemory` for the person who owns the trace. A provider's trace ids stay out of the model's data block. `send()` omits `memoryShown` when there are no shown items. An opted-in `stream()` exposes it as a promise that resolves at the end of the stream and yields an empty list when there are no shown items; a stream that ends on an error lists what the hop last tried was sent, as `memoryRecall` reports that hop. A host hook can remove or rewrite entries in either recall source. A block that reaches the model unchanged lists every entry, identical entries included. Otherwise the receipt lists each unchanged entry that reached the model on the serving hop when it can be matched to one original. Removed entries, rewritten entries and ambiguous duplicates are omitted. The default capture keeps recall text out of the turn result. Opting in puts people's words in the result, so keep `memoryShown` out of application logs.

```typescript
await manager.initialize({ ...config, recall: { capture: 'metadata+stream' } });

// The same setting on an agent's memory:
const assistant = agent({ runtime: 'gmi', provider: 'openai', memory: { embedding: { provider: 'openai' }, recall: { capture: 'off' } } });
```

The setting is read at each `assembleForPrompt()` and `retrieve()`, so a change to a built manager's configuration applies from its next turn. The block is the same byte for byte whatever it says. Under `'off'` the manager builds no part of the record: a `retrieve()` result carries neither `diagnostics.recall` (the dense ranks, the reranker's scores, the dense leg's time, the `legs` the capture reports) nor `diagnostics.reranker`, and the assembly takes no timings. A configured reranker still orders the traces.

**The reasoning trace.** With a memory block assembled, the GMI's reasoning trace gets the entry "Cognitive memory context assembled." with `tokensUsed`, `candidates`, `included`, `leftOut`, `retrieval`, `reranker` (the provider) and `legsAbsent` (each leg that did not run, with its reason). `recall: { traceIds: true }` adds `includedMemoryIds`. With the capture `'off'` the counts come from the block's `lineOutcomes`, so `leftOut` still counts the memories the block left out, and `retrieval` from the manager's `recall.retrieval`. The entry never holds text.

### The budget and the delivery count

A GMI turn's record measures the block with two estimates:

| Field | Counted by | Rule |
|---|---|---|
| `tokensUsed`, each candidate's `tokens`, and the limits they are held to (`budget.requested`, `budget.effective`) | The assembler | `ceil(characters / 4)` for each section, header and separator, summed ([`MemoryPromptAssembler.ts` L70-L71](https://github.com/framerslab/agentos/blob/f181338e45e19bde535541b1a614f20182ccd0d8/src/cognition/memory/core/prompt/MemoryPromptAssembler.ts#L70-L71)) |
| `delivery.memoryBlockTokens` | PromptEngine, with the id of the model the hop calls | `ceil(characters / 3.8)` for a model id that contains `gpt-4`, `ceil(characters / 4.2)` for one that contains `claude`, `ceil(characters / 4)` for any other ([`PromptEngine.ts` L584-L599](https://github.com/framerslab/agentos/blob/f181338e45e19bde535541b1a614f20182ccd0d8/src/core/llm/PromptEngine.ts#L584-L599)) |

The budget is kept in the assembler's count: `tokensUsed` counts the block's headers and separators and never exceeds the budget ([`MemoryPromptAssembler.ts` L518-L519](https://github.com/framerslab/agentos/blob/f181338e45e19bde535541b1a614f20182ccd0d8/src/cognition/memory/core/prompt/MemoryPromptAssembler.ts#L518-L519)), so a block assembled at a budget of `N` tokens holds at most `4 × N` characters. PromptEngine counts the same text with its own divisor ([`PromptEngine.ts` L1125-L1127](https://github.com/framerslab/agentos/blob/f181338e45e19bde535541b1a614f20182ccd0d8/src/core/llm/PromptEngine.ts#L1125-L1127)), and the GMI writes that count into the record ([`GMI.ts` L2247](https://github.com/framerslab/agentos/blob/f181338e45e19bde535541b1a614f20182ccd0d8/src/cognition/substrate/GMI.ts#L2247)):

- On a model id that contains `gpt-4`, `delivery.memoryBlockTokens` reads up to about 5.3% above `tokensUsed` (4 / 3.8). A block that fills the default 6,400-token budget reads up to 6,737, and one that fills a 1,600-token budget up to 1,685. The block is within its budget, and the record's delivery count can be above the budget's figure.
- On a model id that contains `claude`, it reads at or under `tokensUsed` (4.2 characters a token against 4).
- On any other model id both estimates divide by four, and it reads at or under `tokensUsed`.

To hold `delivery.memoryBlockTokens` at or under a figure `T` on a `gpt-4` model, set `budget.totalTokens` to `floor(T × 0.95)`: the block then holds at most `3.8 × T` characters, which PromptEngine counts as at most `T`. For 6,400 that budget is 6,080, and for 1,600 it is 1,520. On every other model id the budget itself bounds the count.

Two things stay outside both counts and the budget. The fixed line that opens the note ([Where the block goes in the request](#where-the-block-goes-in-the-request)), which `budget.fixedPromptTokens` does count, is 107 characters with its line break ([`PromptEngine.ts` L150-L169](https://github.com/framerslab/agentos/blob/f181338e45e19bde535541b1a614f20182ccd0d8/src/core/llm/PromptEngine.ts#L150-L169)). And the labels `Source: cognitive_memory` and `Content:` are counted with the block only for a host that calls PromptEngine itself with its other retrieved context as a list ([`PromptEngine.ts` L127-L130](https://github.com/framerslab/agentos/blob/f181338e45e19bde535541b1a614f20182ccd0d8/src/core/llm/PromptEngine.ts#L127-L130)); a GMI passes that context as one string ([`GMI.ts` L2006](https://github.com/framerslab/agentos/blob/f181338e45e19bde535541b1a614f20182ccd0d8/src/cognition/substrate/GMI.ts#L2006)), so its record counts the block's text alone.

---

## Write Record

A session turn's result says what became of the turn in memory, beside `memoryRecall` and `historyOmitted`. On an agent whose memory provider observes its turns (a [`souledAgent()`](../getting-started/HIGH_LEVEL_API.md#souledagent-soul-plus-a-memory-wiki), or an `agent()` whose `memoryProvider` has `observe`), `send()`'s result carries `memoryWrite` and so does `stream()`'s: a promise of the turn's write record, on the legacy runtime and on `runtime: 'gmi'`. On a `souledAgent()` on `runtime: 'gmi'` with cognitive memory on, the turn is filed by its GMI's memory into the souled agent's own store, under the person's key, and the record names the traces it filed there ([GMI.md](../GMI.md#gmis-from-agent)).

```typescript
const result = await session.send('My canary is LARK-7.');
const record = await result.memoryWrite;
// { entries: [
//   { role: 'user', outcome: 'written', traceId: '…' },
//   { role: 'assistant', outcome: 'written', traceId: '…' } ] }
```

`entries` has one entry for each side of the turn that had text, the user's message first. A turn with an empty reply has the entry of the user's message alone, and a message with no text (an image alone) has no entry of its own.

| `outcome` | With | Meaning |
|---|---|---|
| `written` | `traceId` | The side was filed as that trace |
| `skipped` | `reason` | The agent's rules filed nothing. On a `souledAgent()`: `policy_off`, `policy_failed` and `minor_no_retention` (the host's `memoryPolicy`), `screened` and `screen_failed` (the host's `screen`), `forgotten` (the person was forgotten before the write or while it ran, and nothing of it is left), `no_subject` (a user id no memory key can be built from), `corrected` (the reply of a turn that was running when `correctUserMemory` changed the person's memory; what the person said in that turn is filed: [Delete or correct one memory](../getting-started/HIGH_LEVEL_API.md#delete-or-correct-one-memory)) |
| `failed` | `errorName` | The write threw or rejected: the error's class name |

**What it holds.** Ids, outcomes, reasons and error class names, never the turn's text and never an error's message, which can quote the text.

**When it settles.** The turn does not wait for its writes. On `send()` the promise is on the result the turn resolves with and settles when the writes have; on `stream()` it settles after the stream has ended and the writes have. On a `souledAgent()` a person's writes run one after another with that person's compiles and deletions, so a record can settle after a compile that was running. The promise never rejects. On the legacy runtime a stream runs once it is read, so the record of a stream nobody reads does not settle.

**A turn that is not filed.** A turn whose model call failed rejects and files neither side. A stream that ended in an error or that its `abortSignal` stopped, a turn whose input a guard replaced, and on the legacy runtime a turn whose input a guard rewrote, are not observed: the record has no entry. On `runtime: 'gmi'` a rewritten turn is observed with the rewritten text ([On the GMI runtime](../safety/GUARDRAILS_USAGE.md#on-the-gmi-runtime)), and its record has its entries.

**A souled agent's GMI memory.** The GMI's memory files a turn once the session keeps it, so the turns above that are not filed file neither side there too, and so does a structured send whose answer does not parse. A write of the GMI's memory that throws or rejects (its embedding provider down, for one) is a `failed` entry; the log writes it as `memory.hook_failed` with the hook `soulMemory`, the error's type and code, on the first failure and then at the 10th, 100th and so on, and never as the memory provider's `observe`. A write whose trace is stored and that then fails to write its key's registry row or compile mark is a `written` entry, logged the same way. The turn's own recall goes on with the provider's block.

**A host's own provider.** The entry of a side is what the provider's `observe` resolved with. An `observe` that resolves with nothing leaves no entry, and one that throws or rejects gives a `failed` entry while the log keeps its `memory.hook_failed` line ([High-Level API](../getting-started/HIGH_LEVEL_API.md#schema-validation-and-retries)). A provider wrapped with `guardMemoryProvider()` answers `skipped` with `forgotten` for a forgotten person, and for everybody while its ledger lacks a key that a tombstone was written with. Otherwise it answers what the provider itself resolves with.

**Where it is unset.** On `generateText()` and `streamText()`, on a one-shot `generate()` or `stream()`, and on an agent with no observing memory provider. The cognitive memory of a `gmi()` or `agent({ runtime: 'gmi' })` files the turn inside the turn, awaits those writes and adds no entry: the record is the memory provider's. A seat's session of a team on that runtime calls no `observe` and carries no record.

---

## Infinite Context Window

With `infiniteContext.enabled` and a `maxContextTokens`, the manager keeps the conversation inside the model's window: `trackMessage()` records each message, and `compactIfNeeded(systemPromptTokens, memoryBudgetTokens)`, called before the prompt is assembled, summarizes the oldest messages once the system prompt, the memory budget and the conversation reach `compactionThreshold` of the window (0.75 by default). It returns the messages to send: one summary message in place of the summarized ones, then the rest as they were.

```typescript
await memory.initialize({
  ...deps,
  maxContextTokens: 128_000,
  infiniteContext: { enabled: true, strategy: 'sliding', preserveRecentTurns: 20 },
});

memory.trackMessage('user', text);
const messages = await memory.compactIfNeeded(systemPromptTokens, memoryBudgetTokens);
const history = memory.getSummaryContext(); // the summaries, oldest first
```

- **Turns.** Each user message opens the next turn, and the replies and tool messages after it share its number; messages before the first user message are turn 0.
- **What is kept.** The newest `preserveRecentTurns` turns (two messages a turn) stay as they are while older messages remain to summarize. A shorter conversation over the threshold gives up its two oldest messages. The newest message, the one the next call answers, is never summarized: when it is all that is left, nothing is compacted and no compaction is logged.
- **Strategies.** `sliding` (the default) writes one summary of the oldest messages. `hierarchical` keeps a summary per segment and, with a summarizer, merges six of them into a level-1 summary and four level-1 summaries into a level-2 one; its summary message holds the newest summary whole and the older ones, cut from their end, only as far as the window's room under the compaction threshold allows, so without a summarizer, which merges nothing, they do not pile up in the window (the summary chain keeps them all). `hybrid` also runs the observer, when one is configured, over the segment and the reflector over its notes, and hands the resulting traces to `encode()`; their ids go into the compaction's log entry.
- **Summarizer.** `infiniteContext.llmInvoker` takes a prompt and answers the summary; without it the manager uses the reflector's, the observer's or the feature-detection invoker, with the system prompt `You are a conversation summarizer.` With none of them, or when a call fails or answers nothing, compaction writes an extractive summary from the conversation itself: the segment's first and last user messages (`sliding`), its user messages cut to 80 characters (`hierarchical`), or the ten most important observation notes, else its first three user messages (`hybrid`). In `sliding` and `hybrid` the summary an earlier compaction left in the segment comes first, carried forward, so the window keeps the condensed history from the start. The strategy's own extract is cut to the tokens the segment held less the summary message's header (25 at the least), and the earlier summary is cut from its end to what is left of the window's room under the compaction threshold once the system prompt, the memory budget, the kept turns, the header and that extract are counted; each cut falls at a space when one lies in the second half of the length. So the summary takes no more of the window than the turns it replaces, and carried history never grows the window past the threshold. The manager logs one line when it runs without a summarizer.
- **Transparency.** `getCompactionHistory()`, `searchCompactionHistory(keyword)`, `getContextWindowStats()` and `getContextTransparencyReport()` read the compaction log; `transparencyLevel` `'full'` keeps each entry's dropped fragments and observation notes, `'summary'` (the default) drops them, and `'silent'` keeps no entries. The summaries form a chain (`RollingSummaryChain`) that merges its oldest summaries once it passes `maxSummaryChainTokens` (2,000 by default), with the summarizer or, without one, by joining and cutting them.

Source: [`pipeline/context/`](https://github.com/framerslab/agentos/tree/master/src/cognition/memory/pipeline/context).

---

## Configuration

### CognitiveMemoryConfig (Top-Level)

```typescript
interface CognitiveMemoryConfig {
  // --- Required dependencies ---
  workingMemory: IWorkingMemory;      // Existing AgentOS working memory
  knowledgeGraph: IKnowledgeGraph;    // Existing AgentOS knowledge graph
  vectorStore: IVectorStore;          // Vector store for embeddings
  embeddingManager: IEmbeddingManager; // Embedding generation

  // --- Agent identity ---
  agentId: string;
  traits: HexacoTraits;              // { honesty, emotionality, extraversion, agreeableness, conscientiousness, openness }
  moodProvider: () => PADState;      // Callback returning current 3-axis affect coordinates ({ valence, arousal, dominance }; normalize AffectState via normalizeAffectState)

  // --- Feature detection ---
  featureDetectionStrategy: 'keyword' | 'llm' | 'hybrid';
  featureDetectionLlmInvoker?: (systemPrompt: string, userPrompt: string) => Promise<string>;

  // --- Tuning ---
  encoding?: Partial<EncodingConfig>;        // See defaults below
  decay?: Partial<DecayConfig>;              // See defaults below
  workingMemoryCapacity?: number;            // Default: 7 (Miller's number)
  tokenBudget?: Partial<MemoryBudgetAllocation>;
  collectionPrefix?: string;                 // Default: 'cogmem'

  // --- Batch 2 (optional, no-op when absent) ---
  observer?: Partial<ObserverConfig>;
  reflector?: Partial<ReflectorConfig>;
  graph?: Partial<MemoryGraphConfig>;
  consolidation?: Partial<ConsolidationConfig>;

  // --- Further options ---
  persistentMemory?: PersistentMemorySource;   // the persistent markdown working memory
  cognitiveMechanisms?: CognitiveMechanismsConfig;
  infiniteContext?: Partial<InfiniteContextConfig>;
  maxContextTokens?: number;                   // required for infiniteContext
  enableGraphActivation?: boolean;
  brain?: Brain;
  persistAccessState?: boolean;                // Default: true (see Access state across restarts)
  recall?: ManagerRecallConfig;               // See Recall Budget and Recall Capture
}

interface ManagerRecallConfig {
  budget?: { totalTokens?: number };           // Default: 6400, the whole block (see Recall Budget)
  maxTraces?: number;                          // Default: 20, the most memories one recall returns (1 to 1,000)
  capture?: 'metadata' | 'metadata+stream' | 'metadata+text' | 'off'; // Default: 'metadata' (see Recall Capture)
  retrieval?: 'dense' | 'hybrid';              // Default: 'dense' (see Recall)
  rerank?:                                     // Default: 'none' (see Recall, Rerank)
    | 'none'
    | { kind: 'local'; model: string; revision: string; timeoutMs?: number; maxCandidates?: number }
    | { kind: 'llm'; invoke: (system: string, user: string, model?: string) => Promise<string>; model: string; timeoutMs?: number; maxCandidates?: number };
  traceIds?: boolean;                          // Default: false
  embedder?: { provider: string; model: string }; // A label for the capture record
  constants?: Partial<RecallConstants>;        // The hybrid recall's constants (see Recall)
  memoryQuestion?: (turnText: string) => boolean; // Replaces the memory-question rule (see Recall)
}
```

### Encoding Defaults

| Parameter | Default | Description |
|-----------|---------|-------------|
| `baseStrength` | 0.5 | Base encoding strength before modulation |
| `flashbulbThreshold` | 0.8 | Emotional intensity threshold for flashbulb |
| `flashbulbStrengthMultiplier` | 2.0 | Strength boost for flashbulb memories |
| `flashbulbStabilityMultiplier` | 5.0 | Stability boost for flashbulb memories |
| `baseStabilityMs` | 3,600,000 | Base stability (1 hour) |

### Decay Defaults

| Parameter | Default | Description |
|-----------|---------|-------------|
| `pruningThreshold` | 0.05 | Strength below which traces are pruned |
| `recencyHalfLifeMs` | 86,400,000 | Recency boost half-life (24 hours) |
| `interferenceThreshold` | 0.7 | Cosine similarity threshold for interference |

### Graph Defaults

| Parameter | Default | Description |
|-----------|---------|-------------|
| `backend` | `'knowledge-graph'` | Graph backend selection |
| `maxDepth` | 3 | Spreading activation max hops |
| `decayPerHop` | 0.5 | Activation decay per hop |
| `activationThreshold` | 0.1 | Minimum activation to continue |
| `hebbianLearningRate` | 0.1 | Co-activation edge strengthening rate |

### Consolidation Defaults

| Parameter | Default | Description |
|-----------|---------|-------------|
| `intervalMs` | 3,600,000 | Run interval (1 hour) |
| `maxTracesPerCycle` | 500 | Max traces per cycle |
| `mergeSimilarityThreshold` | 0.92 | Similarity threshold for merging |
| `minClusterSize` | 5 | Min cluster size for schema integration |

---

## Quick Start

Minimal setup with core features (no LLM calls, no Batch 2):

```typescript
import { CognitiveMemoryManager } from '@framers/agentos/memory';

const memory = new CognitiveMemoryManager();

await memory.initialize({
  workingMemory: existingWorkingMemory,
  knowledgeGraph: existingKnowledgeGraph,
  vectorStore: existingVectorStore,
  embeddingManager: existingEmbeddingManager,
  agentId: 'my-agent',
  traits: { openness: 0.7, conscientiousness: 0.8, emotionality: 0.5 },
  moodProvider: () => ({ valence: 0, arousal: 0.3, dominance: 0 }),
  featureDetectionStrategy: 'keyword',
});

// Encode a user message
const mood = { valence: 0.2, arousal: 0.4, dominance: 0 };
const trace = await memory.encode(
  'I prefer deploying with Docker Compose',
  mood,
  'content',
  { type: 'semantic', scope: 'user', tags: ['deployment', 'docker'] },
);

// Retrieve relevant memories before prompt construction
const result = await memory.retrieve('How should I deploy?', mood, { topK: 5 });

// Assemble for prompt injection (1000 token budget)
const context = await memory.assembleForPrompt('How should I deploy?', 1000, mood);
console.log(context.contextText);    // Formatted memory context
console.log(context.tokensUsed);     // Actual tokens used
```

Full setup with all Batch 2 features:

```typescript
const llmInvoker = async (system: string, user: string) => {
  const response = await openai.chat.completions.create({
    model: 'gpt-6-luna',
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
  });
  return response.choices[0].message.content ?? '';
};

await memory.initialize({
  // ... core config as above ...
  observer: { activationThresholdTokens: 30_000, llmInvoker },
  reflector: { activationThresholdTokens: 40_000, llmInvoker },
  graph: { backend: 'knowledge-graph', maxDepth: 3, decayPerHop: 0.5 },
  consolidation: { intervalMs: 3_600_000, minClusterSize: 5 },
});

// Observer: feed each message
await memory.observe('user', 'I need to deploy by Friday', mood);
await memory.observe('assistant', 'I can help with that deployment.', mood);

// Prospective: register a reminder
const pm = memory.getProspective()!; // built by initialize()
await pm.register({
  content: 'User needs deployment done by Friday',
  triggerType: 'time_based',
  triggerAt: fridayTimestamp,
  importance: 0.9,
  recurring: false,
});

// Consolidation runs automatically on timer, or manually:
const consolidation = await memory.runConsolidation();
console.log(`Pruned ${consolidation.prunedCount}, created ${consolidation.schemasCreated} schemas`);
```

---

## Integration with GMI

A GMI with cognitive memory calls the manager through [`CognitiveMemoryBridge`](https://github.com/framerslab/agentos/blob/master/src/cognition/substrate/CognitiveMemoryBridge.ts) at two points of its turn. The calls below show a standalone GMI. A workspace-backed souled agent instead files accepted session turns under its user's or anonymous session's conversation key and uses a neutral stamp by default. In these examples, `mood` is the GMI's 3-axis affect state (`valence`, `activation`, `assertiveness`, normalized to `{ valence, arousal, dominance }` on the low-level manager interface; `AgentMemory` and `MultimodalMemoryBridge` accept canonical `AffectState` directly) and `gmiMood` is its mood label.

### Before Prompt Construction (Retrieve + Assemble)

```typescript
// Before the turn's first model call, with the user's message as the query:
const memoryContext = await cognitiveMemory.assembleForPrompt(
  userMessage,
  cognitiveMemory.getConfig().recall?.budget?.totalTokens ?? 6400, // token budget: the configured budget, 6,400 by default
  mood,
  { scopes }, // the scopes of the turn's user, session, conversation, persona and organization
);
// memoryContext.contextText joins the prompt's retrieved context
```

### After the Turn (Observe + Encode)

The GMI checks for a stop before filing or any other after-turn work. Schema validation and repairs run inside the same GMI turn before it commits. The repair reads the whole current turn, including any tool results, and the history limit still applies to previous turns. The turn commits once the answer passes and files the original user message and accepted reply. If validation runs out of attempts, the turn files neither side and counts all completed attempts toward usage. A turn stopped by then skips filing both sides, turn-summary RAG ingestion, the final sentiment wait and the metaprompt check. A turn that passes the check is committed. If a stop arrives during its after-turn work, the session reports the completed reply and usage, and `session.close()` waits for the turn before shutting down its GMI. A souled agent's mind files the exchange once the session accepts the reply. A host that calls `GMI.shutdown()` directly gets a bounded wait (`shutdownTimeoutMs`, 8000 ms by default). The GMI then closes its memories, so a write still under way can fail to land. See [Getting a GMI](../GMI.md#getting-a-gmi).

```typescript
// After the turn, for the user's message:
await cognitiveMemory.observe('user', userMessage, mood);
await cognitiveMemory.encode(userMessage, mood, gmiMood, {
  type: 'episodic',
  scope: 'user',
  scopeId: userId,
  sourceType: 'user_statement',
});

// Then for the reply:
await cognitiveMemory.observe('assistant', assistantResponse, mood);
await cognitiveMemory.encode(assistantResponse, mood, gmiMood, {
  type: 'semantic',
  scope: 'user',
  scopeId: userId ?? sessionId,
  sourceType: 'agent_inference',
  tags: ['assistant', personaId, userId],
});
```

A later turn's block shows the reply as the agent's own earlier words, a past exchange whose content starts `You said: `, and never as a fact; it reads that from the `agent_inference` sourceType and the `assistant` tag ([Trace Lines](#trace-lines)).

With a learning layer the GMI reads and files under the scope ids its learner session gives the turn: the user's message and the reply both go under the turn's own user scope id (the learner's, or the session's form on a turn with no learner), each encode runs inside the user's write chain with the tombstone read before it and once it has committed, and the recall lists only the turn's own scopes ([Where a turn's memory is filed and read](../GMI.md#where-a-turns-memory-is-filed-and-read)).

---

## What the layer adds to a vector store

| # | Plain vector memory | Cognitive memory |
|---|-------------------|-------------------|
| 1 | Every memory equally strong | Encoding strength from HEXACO traits, arousal (Yerkes-Dodson) and mood |
| 2 | No forgetting | Ebbinghaus decay with per-trace stability |
| 3 | No spaced repetition | Retrieval grows stability (desirable difficulty) and doubles the review interval |
| 4 | No working memory limit | Slot-based working memory, 5 to 9 slots by traits |
| 5 | No emotional context | 3-axis affect (`valence`, `activation`, `assertiveness`) snapshot at encoding, affect-congruent retrieval bias |
| 6 | One retrieval signal (similarity) | Six-signal score (strength, similarity, recency, emotion, graph, importance) |
| 7 | No memory graph | `IMemoryGraph` with 8 edge types and spreading activation |
| 8 | No consolidation | Five steps: decay sweep, replay, schema integration, conflict resolution, reinforcement |
| 9 | No prospective memory | Time, event and context triggers, one-shot or recurring |
| 10 | No observer or reflector | Personality-biased observation notes, reflected into traces by an LLM |
| 11 | No provenance | Source type, confidence, verification count and contradictions on each trace |

---

## Source Files

All source lives in `src/cognition/memory/`:

| File | Export |
|------|--------|
| `core/types.ts` | [`MemoryTrace`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/types.ts), [`MemoryType`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/types.ts), [`MemoryScope`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/types.ts), [`ScoredMemoryTrace`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/types.ts) and the other shared types |
| `core/config.ts` | [`CognitiveMemoryConfig`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/config.ts), [`EncodingConfig`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/config.ts), [`DecayConfig`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/config.ts), defaults |
| `CognitiveMemoryManager.ts` | [`CognitiveMemoryManager`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/CognitiveMemoryManager.ts), [`ICognitiveMemoryManager`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/CognitiveMemoryManager.ts) |
| `core/eventTime.ts` | `eventTimeOf`: the check of a call's `at` ([Filing and Recalling at a Given Time](#filing-and-recalling-at-a-given-time)) |
| `core/encoding/EncodingModel.ts` | [`computeEncodingStrength`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/encoding/EncodingModel.ts), [`yerksDodson`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/encoding/EncodingModel.ts), [`buildEmotionalContext`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/encoding/EncodingModel.ts) |
| `core/encoding/ContentFeatureDetector.ts` | [`createFeatureDetector`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/encoding/ContentFeatureDetector.ts), [`IContentFeatureDetector`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/encoding/ContentFeatureDetector.ts) |
| `core/decay/DecayModel.ts` | [`computeCurrentStrength`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/decay/DecayModel.ts), [`updateOnRetrieval`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/decay/DecayModel.ts), [`computeInterference`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/decay/DecayModel.ts) |
| `core/decay/RetrievalPriorityScorer.ts` | [`scoreAndRankTraces`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/decay/RetrievalPriorityScorer.ts), [`detectPartiallyRetrieved`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/decay/RetrievalPriorityScorer.ts) |
| `core/working/CognitiveWorkingMemory.ts` | [`CognitiveWorkingMemory`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/working/CognitiveWorkingMemory.ts) |
| `retrieval/store/MemoryStore.ts` | [`MemoryStore`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/store/MemoryStore.ts) |
| `core/prompt/MemoryPromptAssembler.ts` | [`assembleMemoryContext`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/prompt/MemoryPromptAssembler.ts) |
| `core/prompt/MemoryFormatters.ts` | [`formatMemoryTrace`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/prompt/MemoryFormatters.ts), [`FormattingStyle`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/prompt/MemoryFormatters.ts) |
| `retrieval/graph/IMemoryGraph.ts` | [`IMemoryGraph`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/graph/IMemoryGraph.ts), [`MemoryEdgeType`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/graph/IMemoryGraph.ts), [`ActivatedNode`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/graph/IMemoryGraph.ts) |
| `retrieval/graph/SpreadingActivation.ts` | `spreadActivation` |
| `retrieval/graph/GraphologyMemoryGraph.ts` | [`GraphologyMemoryGraph`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/graph/GraphologyMemoryGraph.ts) |
| `retrieval/graph/KnowledgeGraphMemoryGraph.ts` | [`KnowledgeGraphMemoryGraph`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/graph/KnowledgeGraphMemoryGraph.ts) |
| `pipeline/observation/MemoryObserver.ts` | [`MemoryObserver`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/pipeline/observation/MemoryObserver.ts), [`ObservationNote`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/pipeline/observation/MemoryObserver.ts) |
| `pipeline/observation/MemoryReflector.ts` | [`MemoryReflector`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/pipeline/observation/MemoryReflector.ts), [`MemoryReflectionResult`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/pipeline/observation/MemoryReflector.ts) |
| `pipeline/observation/ObservationBuffer.ts` | [`ObservationBuffer`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/pipeline/observation/ObservationBuffer.ts) |
| `retrieval/prospective/ProspectiveMemoryManager.ts` | [`ProspectiveMemoryManager`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/prospective/ProspectiveMemoryManager.ts), [`ProspectiveMemoryItem`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/prospective/ProspectiveMemoryManager.ts) |
| `pipeline/consolidation/ConsolidationPipeline.ts` | [`ConsolidationPipeline`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/pipeline/consolidation/ConsolidationPipeline.ts), [`ConsolidationResult`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/pipeline/consolidation/ConsolidationPipeline.ts) |

---

## Relationship to Persistent Working Memory

AgentOS provides two complementary working memory systems:

| | Baddeley Cognitive Working Memory | Persistent Markdown Working Memory |
|---|---|---|
| Purpose | In-session attention modeling | Cross-session user context |
| Lifespan | Single session (in-memory) | Persists in a markdown file the host names (Wunderland: `agents/<agent id>/working-memory.md` in its workspace) |
| Updates | Automatic activation decay | Agent calls `update_working_memory` tool |
| Format | Capacity-limited slots (7±2) | Free-form markdown template |
| Budget | 15% of prompt tokens | 5% of prompt tokens |

Both are injected into the system prompt simultaneously. The persistent memory appears as `## Persistent Memory` before the cognitive slots. See [Persistent Working Memory](./WORKING_MEMORY.md) for details.

---

## Mechanism Implementation Reference {#mechanism-implementation-reference}

The eight cognitive mechanisms live under `src/cognition/memory/mechanisms/`. Each mechanism is a pure function with one mutation responsibility on a [`MemoryTrace`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/types.ts). The [`CognitiveMechanismsEngine`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/mechanisms/CognitiveMechanismsEngine.ts) binds them to lifecycle hooks on [`MemoryStore`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/store/MemoryStore.ts) and `MemoryPromptAssembler`.

### Source-tree layout

```
src/cognition/memory/mechanisms/
├── types.ts                          # CognitiveMechanismsConfig + shared types
├── defaults.ts                       # DEFAULT_MECHANISMS_CONFIG + resolveConfig()
├── CognitiveMechanismsEngine.ts      # Lifecycle hook orchestrator
├── PersonaDriftMechanism.ts          # Trait drift proposals during consolidation
├── retrieval/
│   ├── Reconsolidation.ts            # Emotional drift on access
│   ├── RetrievalInducedForgetting.ts # Competitor suppression
│   ├── InvoluntaryRecall.ts          # Random memory surfacing
│   └── MetacognitiveFOK.ts           # Feeling-of-knowing scoring
├── consolidation/
│   ├── TemporalGist.ts               # Verbatim→gist compression
│   ├── SchemaEncoding.ts             # Schema-congruent detection
│   ├── SourceConfidenceDecay.ts      # Source-type decay multipliers
│   └── EmotionRegulation.ts          # Reappraisal & suppression
└── index.ts                          # Barrel exports
```

### Lifecycle hook points

| File | Method | Hook | When |
|---|---|---|---|
| `store/MemoryStore.ts` | `recordAccess()` | `engine.onAccess(trace, mood)` | After spaced-repetition update |
| `store/MemoryStore.ts` | `query()` | `engine.onRetrieval(scored, candidates, cutoff, entities)` | After scoring, before return |
| `prompt/MemoryPromptAssembler.ts` | `assembleMemoryContext()` | `engine.onPromptAssembly(allTraces, retrievedIds)` | Before final return, when the input carries `mechanismsEngine` and `allTraces`; `assembleForPrompt()` passes neither |
| `CognitiveMemoryManager.ts` | `encode()` | `engine.onEncoding(trace, embedding)` | After the trace is embedded |
| `CognitiveMemoryManager.ts` | `initialize()` | Engine construction | Dynamic import when config present |

`ConsolidationPipeline` calls `engine.onConsolidation()` in each run when the manager was initialized with `cognitiveMechanisms`.

### Per-mechanism API

Retrieval-time (synchronous):

```typescript
applyReconsolidation(trace: MemoryTrace, currentMood: PADState, config): void
applyRetrievalInducedForgetting(retrieved, competitors, config): { suppressedIds: string[] }
selectInvoluntaryMemory(allTraces, alreadyRetrievedIds, config): MemoryTrace | null
detectFeelingOfKnowing(scoredCandidates, retrievalCutoff, config, queryEntities): MetacognitiveSignal[]
```

Consolidation-time (async; LLM gist extraction is opt-in):

```typescript
applyTemporalGist(traces, config, llmFn?): Promise<number>
applySchemaEncoding(trace, traceEmbedding, clusterCentroids, config): SchemaEncodingResult
applySourceConfidenceDecay(traces, config): number
applyEmotionRegulation(traces, config): number
```

### HEXACO modulation

[`CognitiveMechanismsEngine`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/mechanisms/CognitiveMechanismsEngine.ts) accepts optional [`HexacoTraits`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/config.ts) at construction. When provided, mechanism parameters are scaled by personality dimensions before any hook fires:

```typescript
this.mechanismsEngine = new CognitiveMechanismsEngine(config.cognitiveMechanisms, config.traits);
```

Modulation runs once via `applyPersonalityModulation()`. Trait-to-parameter scaling formulas live in `CognitiveMechanismsEngine.ts`.

### Guard conditions

- **Flashbulb immunity:** traces with `encodingStrength >= 0.9` are skipped by RIF, temporal gist and emotion regulation. Reconsolidation skips a trace whose `encodingStrength` is at least `immuneAboveImportance`, whose default of 9 no strength (0 to 1) reaches, so by default no trace is immune to it.
- **Dead-trace protection:** RIF skips traces with `encodingStrength < 0.1`.
- **Inactive skip:** all consolidation mechanisms skip `isActive === false` traces.
- **Disabled bypass:** every mechanism returns immediately when `config.enabled === false`.
- **Corrections kept:** reconsolidation and temporal gist skip a trace tagged `correction`, the tag a person's own correction of their memory is stored under, so it keeps its emotional context and its text.
- **A recall that skips reconsolidation:** `retrieve()` and `assembleForPrompt()` called with `skipReconsolidation: true` pass `{ reconsolidate: false }` to `recordAccess()`: the access is counted, strength and stability update, and `engine.onAccess()` is not called for the traces that recall reads.

### Rehydration

`CognitiveMemoryManager.rehydrate(traceId)` returns a trace's archived verbatim content from the manager's `archive`. The manager passes that archive to neither the temporal-gist mechanism nor its consolidation pipeline, so gisting through the manager keeps no archived copy to rehydrate; the temporal-gist mechanism archives first only when its own config carries an archive. The archive is backed by [`IMemoryArchive`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/archive/IMemoryArchive.ts) (default [`SqlStorageMemoryArchive`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/archive/SqlStorageMemoryArchive.ts)), which uses the same [`StorageAdapter`](https://github.com/framerslab/sql-storage-adapter/blob/master/src/core/contracts/index.ts) contract as [`Brain`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/store/Brain.ts). Archive tables (`archived_traces`, `archive_access_log`) live in the same database when the adapter is shared. `MemoryToolsExtension` declares an `includeRehydrate` option and does not read it, so no `rehydrate_memory` tool is registered.

### Perspective encoding

[`PerspectiveObserver`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/pipeline/observation/PerspectiveObserver.ts)`.rewrite()` rewrites an event witnessed by several agents through each witness's HEXACO personality, mood and relationships, and returns one first-person trace per witness; the host encodes each with `encode(..., { perspectiveSource })`. The observer does not archive the objective event. Perspective-encoded traces have their reconsolidation `driftRate` halved so retrieval-time drift does not compound the encoding-time shift. The `maxDriftPerTrace` cap (0.4) still bounds total drift. Gating: only `important`-tier witnesses with `event.importance >= 0.3` (`importanceThreshold`) and entity overlap receive LLM rewrites; others fall back to objective encoding.

### Metadata storage

Mechanism metadata is stored in `trace.structuredData.mechanismMetadata` (type [`MechanismMetadata`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/mechanisms/types.ts)), avoiding changes to the core `MemoryTrace` interface. The metadata persists in the vector store's metadata JSON column.

### Testing

Each mechanism is a pure function testable in isolation:

```bash
npx vitest run src/cognition/memory/mechanisms/
npx vitest run src/cognition/memory/mechanisms/__tests__/retrieval.test.ts
npx vitest run src/cognition/memory/mechanisms/__tests__/consolidation.test.ts
npx vitest run src/cognition/memory/mechanisms/__tests__/engine.test.ts
npx vitest run src/cognition/memory/mechanisms/__tests__/types.test.ts
```

---

## References

The runtime constants, formulas, weights, and design decisions in this page are grounded in the cognitive-science and information-retrieval literature listed below. Citations are inline throughout the doc; this section consolidates them for review and audit.

### Cognitive science foundations

- Atkinson, R. C., & Shiffrin, R. M. (1968). [*Human memory: A proposed system and its control processes.*](https://en.wikipedia.org/wiki/Atkinson%E2%80%93Shiffrin_memory_model) In K. W. Spence & J. T. Spence (Eds.), *The psychology of learning and motivation* (Vol. 2, pp. 89–195). Academic Press. — Multi-store memory model.
- Baddeley, A. D., & Hitch, G. (1974). [*Working memory.*](https://www.sciencedirect.com/science/article/pii/S0079742108604521) In G. H. Bower (Ed.), *The psychology of learning and motivation* (Vol. 8, pp. 47–89). Academic Press. — Working memory model with slot-based capacity.
- Baddeley, A. D. (2003). [*Working memory: Looking back and looking forward.*](https://doi.org/10.1038/nrn1201) *Nature Reviews Neuroscience*, 4(10), 829–839. — Updated synthesis.
- Tulving, E. (1972). [*Episodic and semantic memory.*](https://psycnet.apa.org/record/1973-08477-001) In E. Tulving & W. Donaldson (Eds.), *Organization of memory* (pp. 381–403). Academic Press. — LTM taxonomy (episodic / semantic / procedural).
- Ebbinghaus, H. (1885). [*Über das Gedächtnis: Untersuchungen zur experimentellen Psychologie*](https://www.gutenberg.org/files/55518/55518-h/55518-h.htm) (English: *Memory: A Contribution to Experimental Psychology*, 1913 trans. Ruger & Bussenius). Duncker & Humblot. — The original forgetting curve `S(t) = S₀ · e^(-Δt / stability)`.
- Yerkes, R. M., & Dodson, J. D. (1908). [*The relation of strength of stimulus to rapidity of habit-formation.*](https://onlinelibrary.wiley.com/doi/abs/10.1002/cne.920180503) *Journal of Comparative Neurology and Psychology*, 18(5), 459–482. — Inverted-U arousal curve.
- Brown, R., & Kulik, J. (1977). [*Flashbulb memories.*](https://psycnet.apa.org/record/1977-29748-001) *Cognition*, 5(1), 73–99. — Flashbulb memory phenomenon.
- Bower, G. H. (1981). [*Mood and memory.*](https://doi.org/10.1037/0003-066X.36.2.129) *American Psychologist*, 36(2), 129–148. — Mood-congruent encoding.
- Anderson, J. R. (1983). [*A spreading activation theory of memory.*](https://psycnet.apa.org/record/1984-00248-001) *Journal of Verbal Learning and Verbal Behavior*, 22(3), 261–295. — ACT-R spreading activation. See also the [ACT-R home page](https://act-r.psy.cmu.edu/).
- Hebb, D. O. (1949). [*The Organization of Behavior: A Neuropsychological Theory.*](https://en.wikipedia.org/wiki/Organization_of_Behavior) Wiley. — "Cells that fire together, wire together."
- Johnson, M. K., Hashtroudi, S., & Lindsay, D. S. (1993). [*Source monitoring.*](https://psycnet.apa.org/record/1993-18254-001) *Psychological Bulletin*, 114(1), 3–28. — Source-monitoring framework underpinning the per-source decay multipliers.

### Personality and 3-axis affect structure

- Ashton, M. C., & Lee, K. (2007). [Empirical, theoretical, and practical advantages of the HEXACO model of personality structure](https://doi.org/10.1177/1088868306294907). *Personality and Social Psychology Review*, 11(2), 150–166. — HEXACO six-factor model.
- Mehrabian, A., & Russell, J. A. (1974). *An Approach to Environmental Psychology*. Cambridge, MA: MIT Press; Russell, J. A., & Mehrabian, A. (1977). [Evidence for a three-factor theory of emotions](https://doi.org/10.1016/0092-6566(77)90037-X). *Journal of Research in Personality*, 11(3), 273–294. — 3-axis affect model (`valence`, `activation`, `assertiveness`).

### Retrieval-augmented generation

- Gao, L., Ma, X., Lin, J., & Callan, J. (2022). [*Precise zero-shot dense retrieval without relevance labels.*](https://arxiv.org/abs/2212.10496) arXiv:2212.10496. — HyDE retrieval (opt-in; see [HyDE Retrieval](./HYDE_RETRIEVAL.md) for when it helps).
- Lei, F., et al. (2025). [*Never come up empty: Adaptive HyDE retrieval for improving LLM developer support.*](https://arxiv.org/abs/2507.16754) arXiv:2507.16754. — Adaptive HyDE thresholding on a 3M-post Stack Overflow corpus.
- Edge, D., Trinh, H., Cheng, N., Bradley, J., Chao, A., Mody, A., Truitt, S., & Larson, J. (2024). [*From local to global: A graph RAG approach to query-focused summarization.*](https://arxiv.org/abs/2404.16130) arXiv:2404.16130. — Microsoft GraphRAG.

### Cognitive architectures for language agents

- Park, J. S., O'Brien, J. C., Cai, C. J., Morris, M. R., Liang, P., & Bernstein, M. S. (2023). [*Generative agents: Interactive simulacra of human behavior.*](https://arxiv.org/abs/2304.03442) arXiv:2304.03442. — Smallville generative agents; the canonical "persona + memory + reflection" demo.
- Sumers, T. R., Yao, S., Narasimhan, K., & Griffiths, T. L. (2023). [*Cognitive architectures for language agents.*](https://arxiv.org/abs/2309.02427) arXiv:2309.02427. — CoALA framework that AgentOS's memory taxonomy follows.

### Benchmarks

- Wu, D., Wang, J., Hu, P., et al. (2024). [*LongMemEval: Benchmarking chat assistants on long-term interactive memory.*](https://arxiv.org/abs/2410.10813) ICLR 2025. — The benchmark agentos-bench reports against.

### Implementation references

Source files cited inline:

- [`src/cognition/memory/CognitiveMemoryManager.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/CognitiveMemoryManager.ts) — top-level orchestrator
- [`src/cognition/memory/core/decay/DecayModel.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/core/decay/DecayModel.ts) — Ebbinghaus formula + spaced repetition
- [`src/cognition/memory/mechanisms/defaults.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/mechanisms/defaults.ts) — eight cognitive mechanism defaults
- [`src/cognition/memory/retrieval/hyde/MemoryHydeRetriever.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/hyde/MemoryHydeRetriever.ts) — HyDE retriever
- [`src/cognition/memory/retrieval/graph/graphrag/GraphRAGEngine.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/graph/graphrag/GraphRAGEngine.ts) — GraphRAG implementation
