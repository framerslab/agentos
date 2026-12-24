---
title: "Stacked GraphRAG & Entity-Graph Activation"
description: "How AgentOS stacks Layer 1 scoped entity-graph spreading activation and Layer 2 per-scope GraphRAG community retrieval on top of dense and hybrid cognitive memory recall."
keywords: [agentos graphrag, stacked graphrag, spreading activation, act-r memory, entity graph, community summaries, hybrid retrieval, gmi memory, cognitive memory]
---

# Stacked GraphRAG & Entity-Graph Activation

AgentOS cognitive memory supports two complementary graph layers that stack cleanly on top of dense and hybrid (BM25 + dense) recall:

- **Layer 1 — Scoped entity-graph activation (`memory.graphActivation` / `enableGraphActivation`):** zero-LLM-cost heuristic entity extraction, scoped `co_occurs` bridge edges in the knowledge graph, and Anderson ACT-R spreading activation feeding the sixth `graphActivation` signal into retrieval scoring.
- **Layer 2 — Per-scope GraphRAG (`memory.graphRag` / `graphRag`):** an isolated `GraphRAGEngine` per `(scope, scopeId)` that indexes entities, relationships, and communities, contributes 1-hop expanded traces as a `graph_rag` recall leg in Reciprocal Rank Fusion (RRF), and optionally renders verified entity/community summary lines inside `Related Context`.

Both layers are **opt-in** (`false` by default) so existing agents keep identical latency and token footprints until you enable them, and both enforce strict per-scope isolation, authoritative re-verification after async waits, and full GDPR deletion fencing.

---

## Architecture

```mermaid
flowchart TD
    Q["User query + turn scopes"] --> D["Dense cognitive search (6-signal composite)"]
    Q --> L["Lexical / exact-words leg (when retrieval = hybrid)"]
    Q --> L1["Layer 1: Entity-graph spreading activation (co_occurs bridges)"]
    Q --> L2["Layer 2: Per-scope GraphRAGEngine localSearch"]

    L1 -->|"graphActivation signal (weight 0.10)"| D
    L2 -->|"graph_rag leg (1-hop trace IDs, RRF weight 0.25)"| F["RRF fusion + optional cross-encoder rerank"]
    D --> F
    L --> F

    F --> V["Authoritative post-wait verification (active, scope, content, eligibility)"]
    L2 -->|"GraphRagContextItem summaries (bound to source trace IDs, contents, scopes)"| V
    V --> P["MemoryPromptAssembler (memories + Related Context within token budget)"]
```

### How the layers compose

| Stack level | What runs | Extra LLM calls | Best suited for |
|---|---|---|---|
| **Baseline dense** | Dense cognitive vector recall + Ebbinghaus decay + 6-signal composite (entity-graph activation disabled; default trace co-activation graph still active unless `graph.disabled: true`) | `0` | Short histories, lowest latency |
| **+ Layer 1 (`graphActivation: true`)** | Baseline + heuristic entity extraction + scoped `co_occurs` bridge edges + ACT-R spreading activation | `0` | Multi-entity recall across turns where names/projects link separate episodes |
| **+ Hybrid (`recall: { retrieval: 'hybrid' }`)** | Dense + lexical/BM25 exact-words leg fused by RRF | `0` | Exact codes, names, dates, identifiers, and mixed semantic + keyword recall |
| **+ Layer 2 (`graphRag: true`)** | Isolated per-scope `GraphRAGEngine` with pattern extraction + entity embeddings + community clustering + `graph_rag` RRF leg + verified summaries | `0` (uses embeddings only) | Multi-hop relational queries across long per-user or per-thread histories |
| **+ Layer 2 with `llmInvoker`** | Layer 2 with LLM-driven entity/relationship extraction and community summaries | Per batched flush | Dense narrative corpora where structured LLM extraction outperforms pattern matching |

---

## Quickstart

### On `gmi()`, `agent({ runtime: 'gmi' })`, or `souledAgent()`

Enable Layer 1, hybrid recall, and Layer 2 together inside `memory`:

```ts
import { gmi } from '@framers/agentos';

const assistant = gmi({
  provider: 'openai',
  model: 'gpt-6.2-sol',
  instructions: 'You are a concise research partner who remembers prior discussions.',
  memory: {
    graphActivation: true,
    graphRag: true, // zero-LLM-cost pattern extraction + entity embeddings + community clustering
    recall: {
      retrieval: 'hybrid',
      budget: { totalTokens: 6400 },
    },
  },
});

const session = assistant.session('user-42');
await session.send('Maya is leading the Orion migration to Postgres 17.');
await session.send('Which database version is Maya migrating Orion to?');
```

Pass an object to `memory.graphRag` to tune weights, caps, or supply an optional `llmInvoker`:

```ts
const assistant = gmi({
  provider: 'openai',
  model: 'gpt-6.2-sol',
  memory: {
    graphActivation: true,
    graphRag: {
      enabled: true,
      topK: 10,
      weight: 0.25,
      minRelevance: 0.25,
      includeContext: true,
      queryTimeoutMs: 15_000,
      // Optional: omit for zero-LLM-cost pattern extraction + embeddings.
      llmInvoker: async (prompt, options) => myCheapExtractor(prompt, options),
    },
    recall: {
      retrieval: 'hybrid',
      rerank: 'local', // optional local cross-encoder after RRF fusion
    },
  },
});
```

### On `CognitiveMemoryManager` directly

```ts
import { CognitiveMemoryManager } from '@framers/agentos/memory';

const manager = new CognitiveMemoryManager();
await manager.initialize({
  workingMemory,
  knowledgeGraph,
  vectorStore,
  embeddingManager,
  agentId: 'research-agent',
  traits: { openness: 0.7, conscientiousness: 0.8 },
  moodProvider: () => ({ valence: 0.1, arousal: 0.2, dominance: 0.1 }),
  featureDetectionStrategy: 'keyword',
  enableGraphActivation: true,
  graphRag: {
    enabled: true,
    topK: 10,
    weight: 0.25,
    minRelevance: 0.25,
    includeContext: true,
    queryTimeoutMs: 15_000,
  },
});
```

---

## Layer 1: Scoped Entity-Graph Activation

When `memory.graphActivation: true` (or `CognitiveMemoryConfig.enableGraphActivation: true`) is enabled:

1. **Encode-time entity extraction (zero LLM cost):** When a trace is encoded without explicit `trace.entities`, `CognitiveMemoryManager` extracts heuristic entity mentions from the trace content and records them on the trace.
2. **Scoped `co_occurs` bridge edges:** `MemoryStore` upserts entity nodes into the `KnowledgeGraph` and writes scoped `related_to:co_occurs` relations connecting co-occurring entities with their originating trace IDs. Edges remain bound to their `(scope, scopeId)` so entities from one user or thread never activate traces in another.
3. **Query-time spreading activation (bounded):** At recall time, query entities seed Anderson ACT-R spreading activation (`SpreadingActivation.ts`). Activation propagates across linked entities and episodic memory nodes, feeding the `graphActivation` composite scoring signal (default weight `0.10`). Three walk bounds keep per-recall work flat as history grows (configurable on `SpreadingActivationConfig` and `MemoryStoreConfig.graphActivationWalk`; pass `Infinity` to disable a bound):
   - `maxNodes` (default `64`): maximum entity nodes the walk attempts to expand across all hops (when a hop exceeds remaining budget, highest-activation nodes expand first).
   - `maxNeighborsPerNode` (default `16`): maximum distinct neighbours one node spreads to, ranked by summed edge weight then id.
   - `maxNodeDegree` (default `256`): hub limit; a node with more distinct neighbours than this can be activated, but is not expanded.
   With `SqlKnowledgeGraph` on the same `Brain` (SQLite and PostgreSQL 16+), each expanded node runs one SQL query across all recalled scopes (`queryLiveCoOccursNeighbors`), joining `knowledge_edges` with live `memory_traces` rows to filter deleted/out-of-scope traces, deduplicate legacy vs scoped edges, collapse recurring entity pairs into one aggregated weight row, and compute exact live scope degree before hub checks and per-node capping. Other knowledge graphs fall back to `getRelations` with lean edge-trace validation (`id, scope, scope_id, metadata, deleted` instead of full content and embedding blobs). Graphs within all three bounds produce the same activation as an unbounded walk. On a 500-session LongMemEval-M slice, bounding the entity-graph walk and aggregating live neighbor reads cut Layer 1 spreading-activation latency **4.65x** (`9,302s -> 2,000s` per case, `0` errors). (Separate trace-seeded 1-hop associations in `Related Context` start from retrieved trace IDs rather than query-entity walks.)
4. **Refile & migration consistency:** When a trace moves scopes via `refileScope()` or migrates legacy scope keys via `ensureEncodedScopeIds()`, `MemoryStore` sweeps stale trace-scoped co-occurrence edges and rebuilds activation edges under the destination scope so bridge boosts survive migrations while actual deletions leave no orphan edges behind.

### Entity-graph ingest inside a caller's transaction

When `MemoryStore.store()` runs inside a transaction the host opened, `SqlKnowledgeGraph.upsertEntityGraphBatch()` adapts to each adapter's transaction model:

- **SQLite (`better-sqlite3`, `sql.js`, Capacitor SQLite, IndexedDB) inside `Brain.transaction()` or a host-opened `adapter.transaction()`:** `Brain` tracks host-opened transactions per async context (including direct calls on mutable adapters passed to `Brain.openWithAdapter()`), so a batch called inside the host's transaction joins it in a serialized `SAVEPOINT` without deadlocking on the adapter's queue. Direct `Brain.run`, `get`, `all`, and `exec` calls from the same transaction wait their turn behind any open savepoint, so a failed batch rollback never undoes another store's durable trace row, and queued calls are refused if the enclosing transaction settles before they start. (Frozen or externally proxied adapter objects cannot be instrumented in place; open transactions through `brain.transaction()` or `brain.adapter.transaction()` when wrapping an adapter in a frozen object or external proxy.)
- **PostgreSQL inside `Brain.transaction()`, `brain.adapter.transaction()`, a mutable adapter passed to `Brain.openWithAdapter()`, or a write-barrier holder:** The batch writes on the open transaction connection inside a serialized `SAVEPOINT`. On error, `upsertEntityGraphBatch()` throws `EntityGraphBatchInTransactionError` (`recovered: true` when the savepoint rolled back and released cleanly so the caller's transaction remains usable; `recovered: false` with `recoveryError` when savepoint creation or rollback/release failed, which also poisons a write-barrier frame so the holder rolls back instead of committing partial rows). `MemoryStore` skips per-item `upsertEntity`/`upsertRelation` fallbacks through the pool so it never waits on locks the caller's transaction holds or fails foreign-key checks against uncommitted entity rows, and stops retrying further relation chunks if `recovered` is `false`. (Frozen or externally proxied adapter objects cannot be instrumented in place; open transactions through `brain.transaction()` or `brain.adapter.transaction()` when wrapping an adapter in a frozen object or external proxy.)
- **Outside any transaction in the caller's async context:** Every adapter opens a fresh `Brain.transaction()` so the batch commits atomically. On single-connection adapters (`sql.js`, Capacitor SQLite, IndexedDB), independent batches and independent write statements (`Brain.run`/`exec`) wait for another caller's open transaction to settle instead of slipping into it and being undone by its rollback, while read-only `Brain.get`/`all` run without waiting on another caller's transaction.

---

## Layer 2: Per-Scope GraphRAG (`ScopedGraphRagManager`)

Layer 2 is coordinated by [`ScopedGraphRagManager`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/recall/scopedGraphRag.ts) and backed by [`GraphRAGEngine`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/graph/graphrag/GraphRAGEngine.ts).

### Strict per-scope isolation

Each `(scope, scopeId)` pair receives its own `GraphRAGEngine` instance and dedicated in-memory entity/community vector store. Entities, relationship edges, and community summaries never cross user, persona, or conversation boundaries.

### Zero-dependency graph fallback

`GraphRAGEngine` uses `graphology` and `graphology-communities-louvain` when those optional packages are installed. When either package is unavailable, `GraphRAGEngine` automatically falls back to a built-in zero-dependency undirected graph with deterministic label-propagation community detection so Layer 2 works out of the box in Node, serverless runtimes, and tests with no extra native dependencies.

### Lazy batched ingestion with bounded durable reconciliation

- **O(1) encode buffering:** `enqueue(trace)` buffers newly encoded traces per scope without blocking turn generation on graph indexing.
- **Serialized reconciliation on query:** Before `localSearch()`, the scope's serialized queue reconciles buffered traces against a bounded durable read of that scope (newest first, including legacy metadata-filed rows) so direct `Brain` writes, edits, soft-deletes, scope refiles, and process restarts stay synchronized without unbounded memory growth. Unchanged rows that match the local store cache skip full trace reload so long scopes pay delta cost per turn.
- **Incremental embeddings and clustering:** `GraphRAGEngine` caches each entity's last embedded `${name}: ${description}` text and skips re-embedding when subsequent documents leave that text unchanged. Community detection and hierarchy construction run in linear `O(E + R)` time and run only when graph topology (nodes, edges, or edge weights) changes. A rebuild builds the new community set on the side and swaps it in only when it finishes, so a rebuild cut short keeps the prior communities and marks them for another rebuild. A graph saved while a rebuild was pending is stored without communities, and a restart re-detects them on first use; a graph saved after a finished rebuild reloads its communities as they were.
- **Entity-version filtering:** Returned entity hits verify numeric `metadata.entityVersion` against the expected live entity version (while remaining backward-compatible with persisted vectors predating version metadata) so concurrent refreshes cannot leak stale similarity scores.
- **Cooperative cancellation on timeout and teardown:** Each scope entry attaches an `AbortController` to in-flight ingestion, removal, and search operations; timed-out flushes, scope resets, deletions, and `dispose()` abort active embedding batches cleanly before tearing down the scope's vector store.

### Recall fusion and `Related Context`

1. **`graph_rag` recall leg:** Matched entities and 1-hop related edges expand to their originating trace IDs and feed into `pipeline.ts` as the `graph_rag` leg (`weight: 0.25` in RRF under `retrieval: 'hybrid'`, or merged alongside dense hits).
2. **Optional context summaries (`includeContext: true`):** Compact entity, relationship, and community summary lines are returned as `GraphRagContextItem` records carrying:
   - `text`: the rendered summary line,
   - `sourceTraceIds`: every trace ID that contributed to the summary,
   - `sourceContents`: the exact indexed text snapshot per source trace ID,
   - `sourceScopes`: the `(scope, scopeId)` of each source trace at summary generation time.

---

## Authoritative Verification, Refiles, and GDPR Erasure

Because reranking, prompt assembly, and budget rerenders can await asynchronous work while concurrent writers edit, refile, or delete memories, Stacked GraphRAG enforces five safety invariants:

1. **Authoritative post-wait verification:** Before returning GraphRAG-contributed candidates or rendering `GraphRagContextItem` summaries, `pipeline.ts` and `scopedGraphRag.ts` re-read the authoritative live traces from `MemoryStore` and confirm every contributing trace is still active, still belongs to the requested allowed scopes, still passes `isEligibleForRecall()`, and still matches its scored/indexed content snapshot.
2. **Baseline outage isolation:** When GraphRAG is disabled or contributes no candidates/context, recall does not run the secondary verification read on baseline hits. If a GraphRAG verification read fails while GraphRAG is active, optional GraphRAG summaries and GraphRAG-only candidates are dropped without wiping valid baseline hits.
3. **Refile-epoch detection:** `MemoryStore.loadTracesForRecall()` tracks per-namespace refile epochs across batch reads and re-reads any uncached trace copied before a concurrent mid-batch refile, preventing moved traces from leaking into the old scope's summary.
4. **Budget-rerender staleness guard:** `CognitiveMemoryManager.reassembleForBudget()` checks stored association text snapshots and GraphRAG source snapshots against current trace state, excluding edited, moved, or deleted entries from both `Related Context` and captured `shownTexts`.
5. **Deletion fencing & timeout detachment:**
   - `beginDeleting()` / `endDeleting()` fences trace IDs while `forgetUserMemory` or soft-deletes execute so concurrent recalls cannot re-ingest tombstoned rows.
   - `forgetTraces()` skips unrelated scopes, verifies complete removal on affected scopes, and resets the scope's GraphRAG index if removal fails or is incomplete.
   - A single shared `queryTimeoutMs` deadline (default `15000`, maximum accepted value `2_147_483_647`; larger values throw a `TypeError`) bounds scope flushes, `localSearch()` calls, and eligibility verification across all requested scopes with an unref'd timer (final in-memory community sorting and context formatting complete afterward). If the deadline expires before any scope finishes or in a later scope after an earlier scope matched traces, remaining scopes are skipped and the `graph_rag` leg degrades as absent (dropping partial earlier-scope GraphRAG matches while leaving baseline recall intact); if it expires in a later scope after earlier scopes returned no ranked traces, the leg returns `ran: true` with no traces. Timed-out queued scope flushes detach cleanly from the active scope map so shutdown and GDPR erasure never deadlock on a hung `llmInvoker`.
   - Non-fatal failures degrade cleanly to baseline recall and log compact error labels (`name`/`code`, omitting raw message bodies and prompt/memory text) via `contentSafeConsole`.

---

## Configuration Reference

### High-level `MemoryConfig` (`gmi()`, `agent({ runtime: 'gmi' })`, `souledAgent()`)

| Option | Type | Default | Description |
|---|---|---|---|
| `memory.graphActivation` | `boolean` | `false` | Enables Layer 1 heuristic entity extraction, scoped `co_occurs` edges, and ACT-R spreading activation (`graphActivation` composite weight `0.10`). |
| `memory.graphRag` | `boolean \| MemoryGraphRagConfig` | `false` | Enables Layer 2 per-scope `GraphRAGEngine` retrieval. `true` uses zero-LLM-cost pattern extraction + entity embeddings + community clustering. |
| `memory.recall.retrieval` | `'dense' \| 'hybrid'` | `'dense'` | Set `'hybrid'` to fuse dense, exact-words/lexical, and `graph_rag` legs via RRF. |
| `memory.recall.rerank` | `'none' \| 'local' \| ...` | `'none'` | Optional reranker applied after RRF fusion; verified against live trace state before emission. |

### `MemoryGraphRagConfig` (`memory.graphRag` or `CognitiveMemoryConfig.graphRag`)

| Option | Type | Default | Description |
|---|---|---|---|
| `enabled` | `boolean` | required | Activates per-scope Layer 2 GraphRAG retrieval. |
| `llmInvoker` | `(prompt: string, options?: { maxTokens?: number; temperature?: number }) => Promise<string>` | `undefined` | Optional LLM callback for entity/relationship extraction and community summaries. Omit for zero-LLM-cost pattern extraction + entity embeddings + community clustering. |
| `topK` | `number` | `10` | Maximum matched entities requested per scope in `localSearch()`. |
| `weight` | `number` | `0.25` | RRF weight assigned to the `graph_rag` recall leg under `retrieval: 'hybrid'`. |
| `minRelevance` | `number` | `0.25` | Minimum entity similarity threshold in `localSearch()`. |
| `includeContext` | `boolean` | `true` | Appends verified entity/relationship/community summary lines into `Related Context` during prompt assembly. |
| `queryTimeoutMs` | `number` | `15000` | Shared wall-clock deadline in milliseconds bounding scope flushes, `localSearch()`, and eligibility verification across all requested scopes (maximum accepted value `2_147_483_647`; larger values throw a `TypeError`; final in-memory community sorting and formatting finish afterward). If the deadline expires before any scope completes, or in a later scope after an earlier scope produced ranked traces, remaining scopes are skipped and the `graph_rag` leg degrades as absent (dropping partial earlier-scope GraphRAG matches); if it expires in a later scope with no earlier ranked traces, the leg reports `ran: true` with no traces. Timed-out queued flushes detach cleanly without hanging deletion or shutdown. |

---

## What It Does Not Do

- **No cross-user global knowledge graph:** Layer 2 isolates every `(scope, scopeId)` into its own `GraphRAGEngine` and vector store. If you want shared organization-wide facts, file them explicitly under a shared scope (`organization` or persona scope) that callers are authorized to query.
- **No silent LLM billing:** Setting `memory.graphRag: true` never invokes a chat/completion LLM unless you explicitly pass `llmInvoker`. It uses only the configured embedding manager plus local pattern extraction and community clustering.
- **Not enabled by default yet:** Both `memory.graphActivation` and `memory.graphRag` default to `false` so latency-sensitive workloads do not pay indexing or graph-search overhead unless opted in.

---

## Source Files

- [`src/cognition/memory/retrieval/recall/scopedGraphRag.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/recall/scopedGraphRag.ts) — Per-scope `ScopedGraphRagManager`, `MemoryGraphRagConfig`, `GraphRagContextItem`, deletion fencing, and timeout detachment
- [`src/cognition/memory/retrieval/graph/graphrag/GraphRAGEngine.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/graph/graphrag/GraphRAGEngine.ts) — Entity/relationship extraction, community clustering, zero-dep graph fallback, and `localSearch`
- [`src/cognition/memory/retrieval/graph/SpreadingActivation.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/graph/SpreadingActivation.ts) — Anderson ACT-R spreading activation
- [`src/cognition/memory/retrieval/graph/knowledge/KnowledgeGraph.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/graph/knowledge/KnowledgeGraph.ts) — Scoped entity nodes and `co_occurs` edges
- [`src/cognition/memory/retrieval/recall/pipeline.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/recall/pipeline.ts) — Multi-leg recall orchestration, RRF fusion, and post-wait verification
- [`src/cognition/memory/retrieval/store/MemoryStore.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/store/MemoryStore.ts) — Refile-epoch tracking, activation rebuild on refile/migration, and Brain listener isolation
- [`src/cognition/memory/CognitiveMemoryManager.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/CognitiveMemoryManager.ts) — Encode-time entity extraction, Layer 1/Layer 2 wiring, and budget rerender staleness checks
- [`tests/memory/StackedGraphRag.spec.ts`](https://github.com/framerslab/agentos/blob/master/tests/memory/StackedGraphRag.spec.ts) — End-to-end tests covering Layer 1, Layer 2, scope isolation, refiles, timeouts, and GDPR deletion

## See Also

- [Cognitive Memory System](./COGNITIVE_MEMORY.md) — Full eight-subsystem cognitive memory reference
- [Memory System Overview](../MEMORY_SYSTEM_OVERVIEW.md) — End-to-end retrieval pipeline and benchmark overview
- [Generalized Mind Instances (GMIs)](../GMI.md) — Session runtime, memory wiring, and prompt assembly
- [Hybrid BM25 + Dense Retriever](../architecture/hybrid-retriever.md) — Lexical + dense fusion mechanics
- [Reranking](../text/RERANKING.md) — Local cross-encoder, Cohere, and LLM-judge rerankers
- [Your Duties as the Controller](../safety/MEMORY_HOST_DUTIES.md) — Per-user memory privacy, retention, and erasure
