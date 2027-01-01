---
title: "RelationshipEngine (Per-User Relational State)"
description: "How AgentOS models opt-in per-user and peer-agent relational state (trust, respect, affection, tension, milestones, boundaries) with HEXACO sensitivity, hysteresis decay, Brain v4 SQL persistence, GDPR erasure, and closed-loop mood, memory, drift, and avatar integration."
keywords: [agentos relationship engine, ai agent trust affection, persistent companion state, hexaco relationship dynamics, gmi relationship, brain v4 schema, gdpr erasure, relational ai memory]
---

# RelationshipEngine

`RelationshipEngine` tracks durable, per-counterparty relational state for an AgentOS agent across four bounded axes (`trust`, `respect`, `affection`, `tension`), optional host-defined `customAxes`, non-decaying `milestones` and `boundaries`, and an auditable provenance event log.

Relationship tracking is **strictly opt-in** (`relationship: false` by default). Existing agents keep identical prompts, memory scoring, mood trajectories, and SQL schemas until you opt in with `relationship: true`, a named preset (`'professional'`, `'friendly'`, `'companion'`), or a full `RelationshipConfig` object.

---

## Architecture

```mermaid
flowchart TD
    U["User turn (userId, userText, sessionId)"] --> P["prepareTurn()"]
    P --> Pol["MemoryPolicy + ForgottenLedger check"]
    P --> Disc["Turn-driven onDisclosureDue (optional)"]
    P --> Cris["Fail-closed onCrisisSignal hook (optional)"]
    P --> Read["Read snapshot + applyDecay() + hysteresis bands"]

    Read --> C1["Prompt posture (<= 120 tokens, locked boundaries verbatim)"]
    Read --> C2["Affective mood coupling (moodCoupling)"]
    Read --> C3["Memory encoding & retrieval salience (memorySalience)"]
    Read --> C4["Avatar bindings getAvatarBindings(userId) (avatarBindings)"]

    M["Assistant reply"] --> O["observeTurn() (tracked-async or sync)"]
    O --> Score["Lexical scorer + optional evaluator (HEXACO-weighted, clamped)"]
    Score --> Store["Brain v4 SQLite / Postgres store (CAS version + _lineage)"]
    Store --> GMI["GMI events (trust milestone, tension spike, repair, threshold)"]
    Store --> C5["Consolidation persona drift feed (driftFeed, commit-ordered cursor)"]
```

---

## Quickstart

### On `agent()`, `gmi()`, or `souledAgent()`

Enable a built-in preset directly on `agent()`, `gmi()`, or `souledAgent()`:

```ts
import { gmi } from '@framers/agentos';

const mentor = gmi({
  provider: 'openai',
  model: 'gpt-6.2-sol',
  instructions: 'You are a calm engineering mentor.',
  personality: {
    agreeableness: 0.75,
    emotionality: 0.35,
    conscientiousness: 0.85,
  },
  relationship: 'friendly',
});

const session = mentor.session('user-42');
await session.send('Thanks for catching that migration bug before release.');

const state = await mentor.getRelationship?.('user-42');
console.log(state?.stage, state?.axes, state?.warmth);

// Always pass userId on shared agents; unscoped calls return neutral zero bindings.
const avatar = mentor.getAvatarBindings('user-42');
console.log(avatar.trust, avatar.affection, avatar.relationshipWarmth);
```

### Full configuration with custom axes, locked boundaries, and safety hooks

```ts
import { gmi } from '@framers/agentos';

const companion = gmi({
  provider: 'openai',
  model: 'gpt-6.2-sol',
  instructions: 'You are an ongoing study partner.',
  relationship: {
    profile: 'companion',
    customAxes: {
      masteryConfidence: { initial: 40, min: 0, max: 100, decayPerHour: 0.05 },
    },
    defaultBoundaries: [
      { id: 'no-medical-advice', rule: 'Never diagnose medical conditions.', locked: true },
    ],
    writeMode: 'tracked-async',
    onCrisisSignal: async ({ text }) =>
      detectCrisis(text) ? { active: true } : null,
    onDisclosureDue: async ({ counterpartyId, reason }) => {
      await notifyUiAiDisclosure(counterpartyId, reason);
    },
    onError: (error, ctx) => {
      logger.warn({ err: error, op: ctx.operation }, 'relationship hook/store error');
    },
  },
});
```

### Standalone `RelationshipEngine`

You can also import and run `RelationshipEngine` directly from `@framers/agentos` or `@framers/agentos/cognition/relationship`:

```ts
import {
  RelationshipEngine,
  InMemoryRelationshipStore,
} from '@framers/agentos/cognition/relationship';

const engine = new RelationshipEngine({
  agentId: 'guide-1',
  config: 'professional',
  store: new InMemoryRelationshipStore(),
});

const prep = await engine.prepareTurn({
  counterpartyId: 'user-42',
  userText: 'Can you help kill the zombie process after the fatal crash?',
  sessionId: 'sess-1',
});

const obs = await engine.observeTurn({
  counterpartyId: 'user-42',
  userText: 'Can you help kill the zombie process after the fatal crash?',
  assistantText: 'Yes — check the parent PID with ps -ef first.',
  prep,
});
```

---

## Built-In Profiles

Passing `relationship: true` aliases `'professional'`. Every preset in `RELATIONSHIP_PRESETS` is deeply frozen and validated synchronously at agent construction time (unknown presets, out-of-range axes, or invalid budget/key shapes fail loudly with `TypeError` or `RangeError`).

| Setting | `'professional'` (and `true`) | `'friendly'` | `'companion'` |
|---|---|---|---|
| `axes.trust` (`initial` / `decayPerHour`) | `50` / `0` | `50` / `0` | `50` / `0` |
| `axes.respect` (`initial` / `decayPerHour`) | `50` / `0` | `50` / `0` | `50` / `0` |
| `axes.affection` (`enabled` / `initial` / `decayPerHour`) | **`false`** (`null` in SQL & DSAR) / `0` | `true` / `50` / `0` | `true` / `50` / `0` |
| `axes.tension` (`initial` / `decayPerHour`) | `0` / `0.5` | `0` / `0.5` | `0` / `0.5` |
| `consumers.promptContext` | `true` | `true` | `true` |
| `consumers.moodCoupling` | `false` | `true` | `true` |
| `consumers.memorySalience` | `false` | `true` | `true` |
| `consumers.avatarBindings` | `true` | `true` | `true` |
| `consumers.driftFeed` | `false` | `true` | `true` |
| `lexiconMode` | `'technical'` | `'standard'` | `'standard'` |
| `disclosureIntervalMs` | `undefined` | `undefined` | `10_800_000` (3 h, inert unless `onDisclosureDue` is set) |
| `writeMode` | `'tracked-async'` | `'tracked-async'` | `'tracked-async'` |
| `maxPromptTokens` / `maxEventsPerPair` | `120` / `200` | `120` / `200` | `120` / `200` |

When `axes.affection.enabled` is `false` (the `'professional'` default), `affection` is stored as SQL `NULL`, omitted from `warmth` via renormalization over `trust` and `respect`, mapped to `0` on `AvatarBindingInputs` and drift feeds, and exported truthfully as `affection: null` with `disabledAxes: ['affection']`.

---

## How Scoring, Decay, and Hysteresis Work

### Four core axes, custom axes, milestones, and boundaries

- **Bounded core axes (`[0, 100]`):** `trust`, `respect`, `affection` (nullable when disabled), and `tension`.
- **Derived `warmth` (`[0, 1]`):** Weighted blend of positive axes (`trust`, `respect`, and `affection` when enabled) discounted by `tension`, scaled by `/ 100` and clamped to `[0, 1]`.
- **Custom axes (`customAxes`):** Arbitrary host-defined numeric axes (`key` matching `RELATIONSHIP_KEY_REGEX`) with finite bounds constrained to safe integer spans (`[-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]`) and overflow-saturating arithmetic.
- **Non-decaying `milestones` and `boundaries`:** Explicit milestones (max 120 chars) and boundaries (max 160 chars) never decay over time. Boundaries marked `locked: true` are never truncated during prompt rendering; `resolveRelationshipConfig()` validates locked boundaries against `maxPromptTokens` (max 120 tokens / 480 chars) upfront, and if a reopened store contains persisted locked boundaries that exceed a lowered budget, `prepareTurn()` reports the conflict via `onError` and falls back to rendering locked boundaries verbatim while dropping optional posture text.

### Lexical scoring, anti-runaway clamps, and HEXACO sensitivity

1. **Zero-LLM lexical scorer (`scoreTurn()`):** Evaluates written user turns without extra LLM calls. Under `lexiconMode: 'technical'` (the `'professional'` default), software/ops terminology (`kill`, `fatal`, `abort`, `crash`, `destroy`, etc. — plus any host `neutralTerms`) is neutralized so debugging sessions do not trigger false tension spikes. Non-Latin text is attenuated automatically, and `lexiconMode: 'off'` disables lexical scoring when you rely solely on explicit API calls or a custom `evaluator`.
2. **HEXACO trait modulation (`computeHexacoSensitivity()`):** The agent's six HEXACO traits ([Ashton & Lee, 2007](https://doi.org/10.1177/1088868306294907)) shape sensitivity multipliers (for example, high Agreeableness/Emotionality amplify affection and trust responsiveness while modulating tension recovery). See [HEXACO Personality](./HEXACO_PERSONALITY.md).
3. **Anti-runaway per-turn clamps & realized deltas:** Automatic lexical deltas are strictly clamped per turn, and `applyDelta()` persists **realized post-clamp deltas (`after - before`)** so provenance history, consolidation drift sums, and later event supersessions never exaggerate changes near axis limits. Automatic no-op writes below the minimum delta threshold (`< 0.01` with no structured changes) are skipped cleanly.
4. **Custom `evaluator` hook:** Supply `evaluator(ctx)` to integrate a domain classifier or LLM grader alongside (or in place of) the lexical scorer.

### Asymmetric decay and persisted hysteresis bands

- **Lazy read-time decay (`applyDecay()`):** Decay is computed lazily from elapsed time (`nowMs() - lastUpdatedAtMs`) without background polling timers. By default, `tension` decays toward `0` (`0.5` points/hour) while `trust`, `respect`, and `affection` do not decay unless configured.
- **Hysteresis bands & stages:** Each axis maps to `'low' | 'moderate' | 'high'` with entry/exit hysteresis bands so values oscillating near a threshold do not flicker prompt posture or stage (`'strained' | 'guarded' | 'neutral' | 'warm' | 'trusted'`). Current bands are persisted inside `bands_json` on every SQL write so reloads preserve hysteresis state identically across in-memory, SQLite, and PostgreSQL stores.

---

## Closed-Loop Integration Across AgentOS

Each of the five downstream consumers can be toggled independently under `relationship.consumers`:

1. **Prompt posture (`promptContext`):** Injects a compact `## Relationship Context` section (hard-capped at `<= 120` tokens / `480` chars) before the agent's `hardLimits` tail across both GMI turns and legacy `agent().session().send()` / `.stream()` (including multi-step tool loops and structured `SystemContentBlock[]` system prompts).
2. **Affective mood coupling (`moodCoupling`):** Maps relational warmth and tension into bounded 3-axis affect (`valence`, `activation`, `assertiveness`; Mehrabian & Russell, 1974; [Russell & Mehrabian, 1977](https://doi.org/10.1016/0092-6566(77)90037-X)) offsets on the GMI's emotional state (scoped strictly to the active turn's `userId`).
3. **Memory salience (`memorySalience`):** Feeds both pre-turn relational warmth/tension and a synchronous lexical `turnImpactDelta` preview into `EncodingModel` and `RetrievalPriorityScorer` so emotionally significant exchanges boost memory encoding and recall before filing runs.
4. **Avatar bindings (`avatarBindings`):** Exposes synchronous `agent.getAvatarBindings(userId?)` / `gmi.getAvatarBindings(userId?)` reading cached live `trust`, `affection`, and `relationshipWarmth` normalized to `[0, 1]`. Unscoped calls without `userId` always return neutral zeros so shared multi-user agents never leak another user's live state.
5. **Consolidation persona drift (`driftFeed`):** Exposes commit-ordered net deltas via `sumDeltasAfterCursor()` / `consumeConsolidationDriftWindow()` to `ConsolidationPipeline` (wired on both standard and `souledAgent()` GMI cognitive memory) while `filterLearnableDriftProposals()` locks operator-only HEXACO traits against uncontrolled drift.

### Named GMI Events

When significant relational transitions occur, `RelationshipEngine` emits structured hints surfaced on the triggering turn through `GMIEventType` (before metaprompts evaluate, with zero stale cross-turn leaks):

- `GMIEventType.RELATIONSHIP_MILESTONE` (`'relationship_milestone'`)
- `GMIEventType.RELATIONSHIP_TRUST_MILESTONE` (`'relationship_trust_milestone'`)
- `GMIEventType.RELATIONSHIP_TENSION_SPIKE` (`'relationship_tension_spike'`)
- `GMIEventType.RELATIONSHIP_REPAIR` (`'relationship_repair'`)
- `GMIEventType.RELATIONSHIP_THRESHOLD_CROSSED` (`'relationship_threshold_crossed'`)

---

## Public API Reference

When `relationship` is enabled on `agent()`, `gmi()`, or `souledAgent()`, these methods are exposed directly on the agent handle (explicit API calls always await durable persistence synchronously):

| Method | Signature | Behavior |
|---|---|---|
| `getRelationship` | `(userId: string) => Promise<RelationshipSnapshot \| null>` | Returns current decayed snapshot for `userId`, or `null` if no record exists or the user is suppressed by policy/erasure. |
| `recordRelationshipEvent` | `(userId: string, event: RelationshipEventInput) => Promise<RelationshipSnapshot>` | Applies explicit axis deltas, custom axis deltas, milestones, or boundaries with provenance `source` and `reasonCode`. |
| `supersedeRelationshipEvent` | `(userId: string, eventId: string, replacement: RelationshipEventInput) => Promise<RelationshipSnapshot>` | Atomically compensates a previously recorded event's numeric axis deltas and applies `replacement` (at most one supersession per target event). Prior milestones and boundaries are not auto-reverted; amend a milestone via `supersedeMilestones`, update an existing boundary in place by matching `id` via `addBoundaries` (`source: 'operator'` required for `locked: true` boundaries), and use `resetRelationship` to remove boundaries completely. |
| `getRelationshipHistory` | `(userId: string, opts?: { limit?: number; sinceMs?: number }) => Promise<RelationshipEventRecord[]>` | Reads provenance events for `userId` in reverse chronological order (returns `[]` if user is erased/invalidated). |
| `resetRelationship` | `(userId: string) => Promise<void>` | Drains accepted in-flight tracked-async writes for `userId`, deletes persisted relationship snapshot and events, and bumps lineage so stale caches/preps are rejected. |
| `getAvatarBindings` | `(userId?: string) => AvatarBindingInputs & Record<string, unknown>` | Synchronous lookup of cached normalized avatar bindings for `userId`; returns neutral zero relationship fields when `userId` is omitted or uncached. |

---

## Persistence, Concurrency, and Brain v4 Schema

When backed by an AgentOS `Brain` (SQLite via `better-sqlite3`/`sql.js` or PostgreSQL via `pg`), `RelationshipEngine` automatically uses `BrainRelationshipStore` over two Brain v4 tables (`migrations/v3-to-v4.ts`, `LATEST_SCHEMA_VERSION = 4`):

- **`agentos_relationships`**: Primary key `(brain_id, agent_id, counterparty_kind, counterparty_id)`. Stores core axes (`affection` nullable), `custom_axes_json`, `milestones_json`, `boundaries_json`, `bands_json` (persisted hysteresis bands + `_lineage` UUID), `version`, `created_at`, `updated_at`, and `last_turn_at`.
- **`agentos_relationship_events`**: Primary key `(brain_id, event_id)`, where `event_id` is version-prefixed (`<12-digit-version>-<uuid>`) for deterministic commit-ordered drift cursors. Enforces a partial unique index `agentos_rel_events_supersedes` so an original event can be superseded at most once.

### Concurrency & multi-host durability

- **Optimistic CAS + row locks:** Transitions check both `version` and raw `bands_json` (carrying `_lineage`) on `UPDATE`, using `SELECT ... FOR UPDATE` on PostgreSQL and serialized transactions where required. Concurrent conflicts retry outside the transaction or raise `RelationshipConcurrencyError` (`RELATIONSHIP_CAS_CONFLICT`) when caller-pinned versions collide.
- **Per-pair lineage & cache safety:** Each pair carries a persisted `_lineage` UUID refreshed on reset or winning import. Process-local caches (30 s TTL default on SQLite/RAM, `0` on PostgreSQL) and drift cursors validate lineage tokens so out-of-order reads, stale resets, or peer-process writes never resurrect retired state.
- **Pair-coherent `Brain` fork and merge:** `Brain` fork copies relationship rows cleanly; `Brain` merge reads source snapshots and events in one snapshot transaction and applies winning `(agent_id, counterparty_kind, counterparty_id)` pairs coherently (replacing both snapshot and event stream together when the source wins, leaving destination untouched when the destination wins).
- **Non-blocking replies & clean shutdown:** Under `writeMode: 'tracked-async'` (default), turns return immediately without waiting for persistence while `agent.close()` / `gmi.close()` drains accepted pending writes before closing the Brain. Storage read/write errors during turns never abort or fail a committed reply — they log `relationship.storage_failed` and notify `onError`.

---

## Privacy, Safety, and Controller Duties

`RelationshipEngine` integrates directly with AgentOS's user-privacy controls (see [Your Duties as the Controller](../safety/MEMORY_HOST_DUTIES.md)):

1. **`MemoryPolicy` & minor suppression:** When `MemoryPolicy` marks a user `minor: true`, `profiling: 'off'`, or `longTerm: 'off'`, `RelationshipEngine` suppresses reads, writes, prompt posture, mood coupling, salience, avatar bindings, and consolidation drift across all entry points.
2. **Atomic GDPR erasure (`forgetUserMemory`):** On `souledAgent()`, deleting a user erases both `agentos_relationships` and `agentos_relationship_events` inside `forgetUserMemory`'s locked `deletes()` step, records a WAL checkpoint (`oweLogCheckpoint()`), invalidates all in-memory caches/in-flight ops so delayed reads cannot repopulate state, and propagates errors from unreadable external stores so startup replay fails closed.

   On a plain `gmi()` agent with learning and relationships enabled, `agent.learning.forgetUser(userId)` records the deletion in the learning store, waits for pending turn writes, then erases the user's scores and events. A write that commits after the deletion checks again and removes the late rows. Peer-agent rows stay. The `relationship store` report entry gives a count or a failure reason. Repeat the call to retry a failed erase. A turn skips relationships if the learning store says the user was forgotten or cannot answer.

   Each agent has its own rows for a user. The rows have an agent id and no learning namespace. Deleting a user clears that user's scores and events for every agent in the same brain and relationship store, across all `learning.namespace` values. A host that builds a learning layer and an engine separately calls `engine.eraseUser(userId)` itself after the layer's deletion.

3. **Cold DSAR export (`exportUserMemory`):** Drains pending writes within the export deadline (reporting deadline timeouts truthfully in `unread` with store name `'relationship store'`), and includes `held.relationship` and `profiling.relationship` (with truthful `affection: null` and `disabledAxes` when affection is disabled).
4. **Per-agent retention pruning:** Automatic age/count pruning (`retentionDays`, `maxEventsPerPair`) and retention sweeps scope strictly to `(brain_id, agent_id, counterparty_kind)` so one agent's shorter retention window cannot delete a peer agent's provenance on a shared Brain.
5. **Fail-closed crisis bypass (`onCrisisSignal`):** Runs before lexical scoring and relational modulation; when active (or if the hook throws), relational prompt posture, affective mood coupling, and automatic lexical scoring freeze for that turn and emit zero-PII `relationship.crisis_bypassed` / `onCrisisBypassed`.
6. **Turn-driven AI disclosure (`onDisclosureDue`):** Fires purely from turn timestamps (zero background `setInterval` timers) at `session_start` and after `disclosureIntervalMs` elapses, advancing the cadence timestamp only after the callback resolves.

---

## What It Does Not Do

- **No silent activation:** Leaving `relationship` unset keeps the entire module off with zero prompt tokens, zero SQL writes, and zero latency overhead.
- **No implicit cross-user leakage:** Calling `getAvatarBindings()` without a `userId` returns neutral zeros rather than falling back to the most recent user on a shared agent.
- **No hidden LLM billing:** Built-in scoring is local lexical evaluation plus HEXACO weighting; no LLM call is made unless you explicitly pass a custom `evaluator`.
- **No autonomous legal compliance:** The library supplies `onCrisisSignal`, `onDisclosureDue`, `MemoryPolicy` suppression, `forgetUserMemory`, and `exportUserMemory`, but your product remains responsible for legal notices, age gating, and jurisdiction-specific disclosure wording.

---

## Source Files

- [`src/cognition/relationship/RelationshipEngine.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/relationship/RelationshipEngine.ts) — Engine orchestrator, turn prep/observe lifecycle, lineage-guarded caching, drift cursor consumption, and safety hooks
- [`src/cognition/relationship/RelationshipStore.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/relationship/RelationshipStore.ts) — `BrainRelationshipStore`, `SqlRelationshipStore`, `InMemoryRelationshipStore`, CAS + `FOR UPDATE` locking, and DSAR export helpers
- [`src/cognition/relationship/profiles.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/relationship/profiles.ts) — Frozen `RELATIONSHIP_PRESETS` and fail-loud `resolveRelationshipConfig()`
- [`src/cognition/relationship/scoring.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/relationship/scoring.ts) — Zero-LLM lexical scorer, technical jargon neutralizer, and non-Latin attenuation
- [`src/cognition/relationship/transitions.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/relationship/transitions.ts) — HEXACO sensitivity, asymmetric decay, hysteresis bands, clamped transitions, 3-axis affect (`valence`, `activation`, `assertiveness`) and salience derivation, and locked-boundary prompt renderer
- [`src/cognition/relationship/types.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/relationship/types.ts) — Public TypeScript interfaces and constants
- [`src/cognition/memory/retrieval/store/migrations/v3-to-v4.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/memory/retrieval/store/migrations/v3-to-v4.ts) — Brain v3-to-v4 migration adding `agentos_relationships` and `agentos_relationship_events`
- [`tests/relationship/RelationshipEngine.spec.ts`](https://github.com/framerslab/agentos/blob/master/tests/relationship/RelationshipEngine.spec.ts) — Unit & invariant suite
- [`tests/relationship/RelationshipStore.sql.spec.ts`](https://github.com/framerslab/agentos/blob/master/tests/relationship/RelationshipStore.sql.spec.ts) — SQLite/PostgreSQL durability, migration, concurrency, and merge lineage suite
- [`tests/relationship/RelationshipRuntime.e2e.spec.ts`](https://github.com/framerslab/agentos/blob/master/tests/relationship/RelationshipRuntime.e2e.spec.ts) — End-to-end `agent()`, `gmi()`, and `souledAgent()` lifecycle suite

## References

- Ashton, M. C., & Lee, K. (2007). [Empirical, theoretical, and practical advantages of the HEXACO model of personality structure](https://doi.org/10.1177/1088868306294907). *Personality and Social Psychology Review*, 11(2), 150–166.
- Mehrabian, A., & Russell, J. A. (1974). *An Approach to Environmental Psychology*. Cambridge, MA: MIT Press; Russell, J. A., & Mehrabian, A. (1977). [Evidence for a three-factor theory of emotions](https://doi.org/10.1016/0092-6566(77)90037-X). *Journal of Research in Personality*, 11(3), 273–294.

## See Also

- [Generalized Mind Instances (GMIs)](../GMI.md) — Full session runtime, cognition, and memory wiring
- [HEXACO Personality](./HEXACO_PERSONALITY.md) — Trait dimensions that modulate relational sensitivity and memory
- [Cognitive Memory System](./COGNITIVE_MEMORY.md) — Encoding, decay, salience scoring, and consolidation
- [Stacked GraphRAG & Entity-Graph Activation](./STACKED_GRAPHRAG.md) — Two-layer entity-graph and community retrieval
- [Soul Files & the Markdown Memory Wiki](../SOUL_FILES.md) — Per-user character souls and durable stores
- [Your Duties as the Controller](../safety/MEMORY_HOST_DUTIES.md) — Privacy, retention, DSAR export, and GDPR erasure
