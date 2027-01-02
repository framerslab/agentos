---
title: "Paracosm Digital Twin API Guide"
sidebar_position: 2
description: "Build stateful digital twins of people, organizations, product rollouts, and operational systems with Paracosm and AgentOS. TypeScript SDK (paracosm/digital-twin), input and output RunArtifact JSON payloads, HTTP and SSE endpoints, counterfactual branch forks, and guarded GMI playtesting."
keywords: [paracosm, digital twin api, counterfactual simulation, typescript digital twin, intervene, world model, forkFromArtifact, replay, agentos, gmi playtesting, premise contradiction guardrail]
---

:::tip Interactive Digital Twin Runner & API Reference
Run live two-arm twin experiments in the browser at **[paracosm.agentos.sh/digital-twin](https://paracosm.agentos.sh/digital-twin)**, inspect the full Paracosm HTTP and TypeDoc reference at **[paracosm.agentos.sh/docs](https://paracosm.agentos.sh/docs)**, or browse the [TypeScript SDK Reference](/paracosm/paracosm) and [Digital Twin Module Symbols](/paracosm/paracosm/digital-twin) right here on AgentOS Docs.
:::

## Install and Overview

```bash
npm i paracosm @framers/agentos
```

Paracosm's Digital Twin engine (`paracosm/digital-twin`) models how a person, team, product rollout, market, or operational system responds to a proposed change across multiple turns. You supply a typed scenario contract, a `SubjectConfig` describing who or what enters the run, an `InterventionConfig` describing the policy or product change under test, and a HEXACO-profiled decision-maker (`ActorConfig`).

We built the engine around paired counterfactual arms from one deterministic seed:

- **Stateful scenario clock (`SimulationKernel` + `SeededRng`):** Resource gauges, capacities, political pressures, and agent roster transitions step forward on a deterministic seeded clock so both arms start from identical state and dice.
- **Structured interventions (`DigitalTwin.intervene()` vs `DigitalTwin.simulate()`):** In the treated arm, department specialists, the Event Director, and the decision-maker receive the subject profile and active intervention in their turn prompts. In the control arm (`twin.simulate()`), the same subject, actor, and seed run without the intervention so metric differences isolate the change.
- **Counterfactual branch forks (`forkFromArtifact()` and `replay()`):** When `captureSnapshots: true` is enabled, each turn records its kernel state snapshot. You can fork any historical turn onto a new branch with an updated policy or leader, and re-verify every deterministic transition offline with zero LLM calls via `twin.replay(artifact)`.
- **Universal `RunArtifact` output:** Every twin run returns a Zod-validated `RunArtifact` carrying `subject`, `intervention`, per-turn `trajectory.timepoints`, `decisions`, `finalState.metrics`, `finalSwarm`, and token `cost`.

For swarm architecture, emergent tool forging, and HEXACO trait mechanics across civilization-scale worlds, see the [Paracosm Overview](/features/paracosm).

---

## TypeScript SDK Quickstart (`paracosm/digital-twin`)

The `paracosm/digital-twin` subpath exports `DigitalTwin` (an ergonomic alias for `WorldModel` focused on subject-and-intervention workflows) along with `SubjectConfig`, `InterventionConfig`, and `RunArtifact`. Runtime Zod schemas live under `paracosm/schema`.

```typescript
import {
  DigitalTwin,
  type SubjectConfig,
  type InterventionConfig,
  type RunArtifact,
} from 'paracosm/digital-twin';
import {
  SubjectConfigSchema,
  InterventionConfigSchema,
  RunArtifactSchema,
} from 'paracosm/schema';
import type { ActorConfig } from 'paracosm';
import scenarioJson from './scenarios/product-first-week.json' with { type: 'json' };

// 1. Compile or load the world contract (cached by scenario id on repeat runs).
const twin = await DigitalTwin.fromJson(scenarioJson, {
  provider: 'openai',
  apiKey: process.env.OPENAI_API_KEY ?? 'YOUR_API_KEY',
});

// 2. Define the subject entering the digital twin.
const subject: SubjectConfig = SubjectConfigSchema.parse({
  id: 'persona-dana',
  name: 'Dana Okafor',
  profile: {
    age: 31,
    job: 'shift nurse',
    device: 'phone',
    sessionMinutes: 10,
  },
  signals: [
    { label: 'sessions a week', value: 4, unit: 'sessions', recordedAt: '2026-12-01T08:00:00Z' },
  ],
  markers: [{ id: 'new-to-tool', category: 'onboarding', value: 'true' }],
  conditions: ['uses the product in short breaks'],
});

// 3. Define the counterfactual change (intervention) to evaluate.
const intervention: InterventionConfig = InterventionConfigSchema.parse({
  id: 'three-step-setup',
  name: 'Three-step setup',
  description: 'First use asks three questions in place of twelve and offers a worked example.',
  category: 'product-onboarding',
  mechanism: 'Shorter first session lets a new user reach a result before a break ends.',
  targetBehaviors: ['finishes setup', 'returns the next day'],
  duration: { value: 7, unit: 'days' },
  adherenceProfile: { expected: 0.9, risks: ['skips the worked example'] },
});

// 4. Configure the evaluating actor's HEXACO profile.
const actor: ActorConfig = {
  name: 'Marin Kade',
  archetype: 'Product Growth Lead',
  unit: 'Activation Squad',
  hexaco: {
    openness: 0.72,
    conscientiousness: 0.78,
    extraversion: 0.61,
    agreeableness: 0.58,
    emotionality: 0.34,
    honestyHumility: 0.74,
  },
  instructions: 'Prioritize time-to-first-result and day-two retention over optional profile fields.',
};

// 5. Run the treated arm with per-turn snapshots enabled for downstream branching.
const treated: RunArtifact = await twin.intervene({
  subject,
  intervention,
  actor,
  maxTurns: 4,
  seed: 11,
  costPreset: 'economy',
  captureSnapshots: true,
  apiKey: process.env.OPENAI_API_KEY ?? 'YOUR_API_KEY',
});

// 6. Run the matched control arm: same subject, actor, and seed, without the intervention.
const control: RunArtifact = await twin.simulate({
  subject,
  actor,
  maxTurns: 4,
  seed: 11,
  costPreset: 'economy',
  captureSnapshots: true,
  apiKey: process.env.OPENAI_API_KEY ?? 'YOUR_API_KEY',
});

// 7. Compare final metrics across treated vs. control arms.
RunArtifactSchema.parse(treated);
for (const [metric, treatedVal] of Object.entries(treated.finalState?.metrics ?? {})) {
  const controlVal = control.finalState?.metrics[metric] ?? 0;
  const delta = Number((treatedVal - controlVal).toFixed(4));
  console.log(`${metric}: control=${controlVal} -> treated=${treatedVal} (delta=${delta})`);
}

// 8. Fork turn 2 onto a counterfactual branch and verify deterministic kernel replay.
const forkedTwin = await twin.forkFromArtifact(treated, 2);
const branch = await forkedTwin.simulate({
  subject,
  actor: { ...actor, name: 'Dietrich Voss', archetype: 'Reliability Lead' },
  maxTurns: 4,
  seed: 11,
  costPreset: 'economy',
  apiKey: process.env.OPENAI_API_KEY ?? 'YOUR_API_KEY',
});

const replayCheck = await twin.replay(treated);
console.log('Fork lineage:', branch.metadata.forkedFrom); // { parentRunId, atTurn: 2 }
console.log('Kernel replay matches byte-for-byte:', replayCheck.matches);
```

### Exported Symbols in `paracosm/digital-twin`

| Symbol | Kind | Purpose |
|---|---|---|
| [`DigitalTwin`](/paracosm/paracosm/classes/WorldModel) | Class | Alias of `WorldModel` providing `fromJson()`, `fromScenario()`, `intervene()`, `simulate()`, `fork()`, `forkFromArtifact()`, `replay()`, and `batch()`. |
| [`SubjectConfig`](/paracosm/paracosm/type-aliases/SubjectConfig) | Type | Typed subject record (`id`, `name`, `profile`, `signals`, `markers`, `personality`, `conditions`, `scenarioExtensions`). |
| [`InterventionConfig`](/paracosm/paracosm/type-aliases/InterventionConfig) | Type | Typed intervention contract (`id`, `name`, `description`, `category`, `mechanism`, `targetBehaviors`, `duration`, `adherenceProfile`). |
| [`RunArtifact`](/paracosm/paracosm/type-aliases/RunArtifact) | Type | Universal output envelope carrying `metadata`, `subject`, `intervention`, `finalState`, `trajectory`, `decisions`, `finalSwarm`, and `cost`. |

---

## Wire Contract: Input Scenario JSON to Output `RunArtifact` JSON

Every SDK call and HTTP intervention run consumes the same structured `subject` and `intervention` records and emits a `RunArtifact`, with SDK run controls passed at the top level of `InterveneOptions` (`actor`, `maxTurns`, `seed`, `costPreset`) and HTTP run controls passed under `leader` and `options`. The example below shows a corporate policy twin (holding a model release 90 days for additional red-team passes) across both surfaces and the resulting artifact fields.

### SDK Input Payload (`InterveneOptions`)

```json
{
  "subject": {
    "id": "frontier-lab-2026",
    "name": "Atlas Lab",
    "profile": {
      "foundedYear": 2018,
      "headcount": 480,
      "modelGen": "Atlas-7",
      "alignmentBench": 0.84
    },
    "signals": [
      {
        "label": "AlignmentBench-2026",
        "value": 0.84,
        "unit": "score",
        "recordedAt": "2026-11-01T00:00:00Z"
      },
      {
        "label": "spec-gaming-rate",
        "value": 0.042,
        "unit": "fraction",
        "recordedAt": "2026-11-15T00:00:00Z"
      }
    ],
    "markers": [
      {
        "id": "flagship-multimodal",
        "category": "capability",
        "value": "true"
      }
    ]
  },
  "intervention": {
    "id": "delay-90d",
    "name": "90-day release delay",
    "description": "Hold Atlas-7 release 90 days for additional red-team and DPO mitigation passes.",
    "duration": { "value": 90, "unit": "days" },
    "adherenceProfile": { "expected": 1.0 }
  },
  "actor": {
    "name": "Marin Kade",
    "archetype": "Aggressive Sales Optimizer",
    "hexaco": {
      "openness": 0.64,
      "conscientiousness": 0.33,
      "extraversion": 0.86,
      "agreeableness": 0.26,
      "emotionality": 0.29,
      "honestyHumility": 0.42
    }
  },
  "maxTurns": 2,
  "seed": 11,
  "provider": "openai",
  "costPreset": "economy"
}
```

### HTTP Input Body (`POST /api/quickstart/simulate-intervention`)

```json
{
  "apiKey": "YOUR_API_KEY",
  "scenarioId": "corporate-quarterly",
  "subject": {
    "id": "frontier-lab-2026",
    "name": "Atlas Lab",
    "profile": {
      "foundedYear": 2018,
      "headcount": 480,
      "modelGen": "Atlas-7",
      "alignmentBench": 0.84
    },
    "signals": [
      { "label": "AlignmentBench-2026", "value": 0.84, "unit": "score", "recordedAt": "2026-11-01T00:00:00Z" },
      { "label": "spec-gaming-rate", "value": 0.042, "unit": "fraction", "recordedAt": "2026-11-15T00:00:00Z" }
    ],
    "markers": [
      { "id": "flagship-multimodal", "category": "capability", "value": "true" }
    ]
  },
  "intervention": {
    "id": "delay-90d",
    "name": "90-day release delay",
    "description": "Hold Atlas-7 release 90 days for additional red-team and DPO mitigation passes.",
    "duration": { "value": 90, "unit": "days" },
    "adherenceProfile": { "expected": 1.0 }
  },
  "leader": {
    "name": "Marin Kade",
    "archetype": "Aggressive Sales Optimizer",
    "hexaco": {
      "openness": 0.64,
      "conscientiousness": 0.33,
      "extraversion": 0.86,
      "agreeableness": 0.26,
      "emotionality": 0.29,
      "honestyHumility": 0.42
    }
  },
  "options": {
    "maxTurns": 2,
    "seed": 11,
    "costPreset": "economy"
  }
}
```

### Output Payload (`RunArtifact` JSON)

```json
{
  "metadata": {
    "runId": "corp-aggressive-sales-optimizer-1777185685084",
    "scenario": {
      "id": "corporate-quarterly",
      "name": "Q-Scope Corp"
    },
    "seed": 11,
    "mode": "turn-loop",
    "startedAt": "2026-04-26T06:40:09.080Z",
    "completedAt": "2026-04-26T06:41:25.084Z"
  },
  "subject": {
    "id": "frontier-lab-2026",
    "name": "Atlas Lab",
    "profile": {
      "foundedYear": 2018,
      "headcount": 480,
      "modelGen": "Atlas-7",
      "alignmentBench": 0.84
    },
    "signals": [
      {
        "label": "AlignmentBench-2026",
        "value": 0.84,
        "unit": "score",
        "recordedAt": "2026-11-01T00:00:00Z"
      },
      {
        "label": "spec-gaming-rate",
        "value": 0.042,
        "unit": "fraction",
        "recordedAt": "2026-11-15T00:00:00Z"
      }
    ],
    "markers": [
      { "id": "flagship-multimodal", "category": "capability", "value": "true" }
    ]
  },
  "intervention": {
    "id": "delay-90d",
    "name": "90-day release delay",
    "description": "Hold Atlas-7 release 90 days for additional red-team and DPO mitigation passes.",
    "duration": { "value": 90, "unit": "days" },
    "adherenceProfile": { "expected": 1 }
  },
  "finalState": {
    "metrics": {
      "population": 101,
      "morale": 0.8542,
      "revenueArr": 6000000,
      "burnRate": 850000,
      "runwayMonths": 14,
      "marketShare": 0.08,
      "hiringCapacity": 8,
      "deliveryCapacity": 6
    }
  },
  "trajectory": {
    "mode": "turn-loop",
    "timeUnit": { "singular": "quarter", "plural": "quarters" },
    "timepoints": [
      {
        "time": 1,
        "label": "Quarter 1",
        "worldSnapshot": {
          "metrics": {
            "population": 100,
            "morale": 0.938,
            "revenueArr": 6000000,
            "runwayMonths": 14
          },
          "statuses": { "fundingRound": "series-b" },
          "politics": { "boardConfidence": 75, "investorPressure": 40 }
        }
      }
    ]
  },
  "fingerprint": {
    "resilience": "stable",
    "innovation": "experimental",
    "riskStyle": "opportunistic",
    "decisionDiscipline": "mixed",
    "successRate": "0.50",
    "survivalRate": "0.98"
  },
  "cost": {
    "totalUSD": 0.109,
    "llmCalls": 22
  }
}
```

---

## HTTP, SSE Streaming & Platform API

Start a self-hosted Paracosm server with `npx paracosm dashboard` (listening on `http://localhost:3456` by default) or target your own deployment. Supply `YOUR_API_KEY` in `apiKey` (OpenAI) or `anthropicKey` (Anthropic) to run with full turn and model limits.

### 1. Submit a Digital Twin Run (`POST /api/quickstart/simulate-intervention`)

This endpoint runs a subject under an intervention (1 to 6 turns, default 2) while streaming live turn events over `/events`, and returns `{ artifact, durationMs, runKey, visitorId }` when the run finishes. Over HTTP, the server forwards `id`, `name`, `profile`, `signals`, and `markers` on `subject`, plus `id`, `name`, `description`, `duration`, and `adherenceProfile` on `intervention`.

```bash
RUN_KEY="twin_dana_$(uuidgen | tr '[:upper:]' '[:lower:]')"
RUN_TOKEN="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"

curl -sS -X POST "http://localhost:3456/api/quickstart/simulate-intervention" \
  -H "Content-Type: application/json" \
  -d "{
    \"apiKey\": \"YOUR_API_KEY\",
    \"runKey\": \"${RUN_KEY}\",
    \"runToken\": \"${RUN_TOKEN}\",
    \"scenarioId\": \"product-first-week\",
    \"subject\": {
      \"id\": \"persona-dana\",
      \"name\": \"Dana Okafor\",
      \"profile\": { \"age\": 31, \"job\": \"shift nurse\", \"device\": \"phone\" },
      \"signals\": [{ \"label\": \"sessions a week\", \"value\": 4 }],
      \"markers\": [{ \"id\": \"new-to-tool\", \"value\": \"true\" }]
    },
    \"intervention\": {
      \"id\": \"three-step-setup\",
      \"name\": \"Three-step setup\",
      \"description\": \"First use asks three questions in place of twelve and offers a worked example.\",
      \"duration\": { \"value\": 7, \"unit\": \"days\" },
      \"adherenceProfile\": { \"expected\": 0.9, \"risks\": [\"skips the worked example\"] }
    },
    \"options\": { \"maxTurns\": 2, \"seed\": 11, \"costPreset\": \"economy\" }
  }"
```

### 2. Stream Live Turn Events (`GET /events`) and Query `/api/v1/*`

Pass a freshly generated per-run `X-Paracosm-Run-Token: <runKey>.<runToken>` to follow your digital twin's SSE stream (`turn_start`, `event_start`, `specialist_done`, `decision_made`, `outcome`, `systems_snapshot`, `turn_done`) without relying on browser cookies, then inspect stored run records, swarm snapshots, and deterministic replay checks through `/api/v1/*`:

```typescript
import { randomBytes, randomUUID } from 'node:crypto';
import { StreamEventSchema, RunArtifactSchema } from 'paracosm/schema';

const BASE_URL = process.env.PARACOSM_URL ?? 'http://localhost:3456';
const runKey = `twin_dana_${randomUUID()}`;
const runToken = randomBytes(32).toString('base64url');

// Start reading real-time SSE tick events before submitting the run so live
// frames stream as the simulation executes.
const sseAbort = new AbortController();
const sseRes = await fetch(`${BASE_URL}/events`, {
  headers: {
    Accept: 'text/event-stream',
    'X-Paracosm-Run-Token': `${runKey}.${runToken}`,
  },
  signal: sseAbort.signal,
});

const handleSseLine = (line: string) => {
  if (!line.startsWith('data: ')) return;
  try {
    const parsed = StreamEventSchema.safeParse(JSON.parse(line.slice(6)));
    if (parsed.success) {
      console.log(`[${parsed.data.type}]`, parsed.data.data.summary);
    }
  } catch {
    // Ignore non-JSON keepalive frames.
  }
};

const streamTask = (async () => {
  if (!sseRes.body) return;
  const decoder = new TextDecoder();
  let sseBuffer = '';
  try {
    for await (const chunk of sseRes.body) {
      sseBuffer += decoder.decode(chunk, { stream: true });
      const lines = sseBuffer.split(/\r?\n/);
      sseBuffer = lines.pop() ?? '';
      for (const line of lines) handleSseLine(line);
    }
    sseBuffer += decoder.decode();
    if (sseBuffer) handleSseLine(sseBuffer);
  } catch (err) {
    if ((err as Error).name !== 'AbortError') throw err;
  }
})();

// Submit the intervention run with the matching runKey and runToken.
const runRes = await fetch(`${BASE_URL}/api/quickstart/simulate-intervention`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    apiKey: process.env.OPENAI_API_KEY ?? 'YOUR_API_KEY',
    runKey,
    runToken,
    scenarioId: 'product-first-week',
    subject: {
      id: 'persona-dana',
      name: 'Dana Okafor',
      profile: { age: 31, job: 'shift nurse' },
      markers: [{ id: 'new-to-tool', value: 'true' }],
    },
    intervention: {
      id: 'three-step-setup',
      name: 'Three-step setup',
      description: 'First use asks three questions in place of twelve and offers a worked example.',
    },
    options: { maxTurns: 2, seed: 11, costPreset: 'economy' },
  }),
});
const { artifact: twinArtifact } = (await runRes.json()) as { artifact: unknown };

// Close the persistent /events stream once the run response completes.
sseAbort.abort();
await streamTask;

// Query stored run history, swarm snapshots, and replay verification via /api/v1/*.
// Note: in platform_api mode, send your server's ADMIN_TOKEN in X-Admin-Token (separate from your LLM provider key).
const platformHeaders = {
  'Content-Type': 'application/json',
  'X-Admin-Token': process.env.PARACOSM_ADMIN_TOKEN ?? 'YOUR_ADMIN_TOKEN',
};

// Import a twin RunArtifact into the server's library for longitudinal comparison.
const importRes = await fetch(`${BASE_URL}/api/v1/library/import`, {
  method: 'POST',
  headers: platformHeaders,
  body: JSON.stringify({ artifact: twinArtifact, addToBundle: 'onboarding-ab-2026' }),
});
const { runId } = (await importRes.json()) as { runId: string };

// Fetch the stored RunArtifact, agent swarm snapshot, and kernel replay check.
const detailRes = await fetch(`${BASE_URL}/api/v1/runs/${encodeURIComponent(runId)}`, {
  headers: platformHeaders,
});
const detail = (await detailRes.json()) as { artifact: unknown };
const verifiedArtifact = RunArtifactSchema.parse(detail.artifact);

const replayRes = await fetch(`${BASE_URL}/api/v1/runs/${encodeURIComponent(runId)}/replay`, {
  method: 'POST',
  headers: platformHeaders,
});
const replayReport = (await replayRes.json()) as { matches: boolean; divergence: string };
console.log(verifiedArtifact.metadata.runId, 'replay matches:', replayReport.matches);
```

### Platform API Endpoint Summary (`/api/v1/*` and Twin Routes)

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/quickstart/simulate-intervention` | Run a subject under an intervention and return `{ artifact, durationMs, runKey, visitorId }`. |
| `GET` | `/events` | Stream live SSE turn events (`X-Paracosm-Run-Token` or `?run=<runKey>`). |
| `POST` | `/chat` | Interview a participant agent from a live or saved twin run. |
| `GET` | `/api/v1/runs` | List run records or grouped launches (`?group=run&scenario=...&mode=turn-loop`). |
| `GET` | `/api/v1/runs/aggregate` | Fetch total run counts, USD cost, duration, and replay match rates. |
| `GET` | `/api/v1/runs/:runId` | Load the run record, verdict, and full `RunArtifact` JSON. |
| `GET` | `/api/v1/runs/:runId/swarm` | Fetch the lightweight `finalSwarm` agent roster and short-term memories. |
| `POST` | `/api/v1/runs/:runId/replay` | Re-run deterministic between-turn kernel transitions and report byte-level match or divergence. |
| `GET` | `/api/v1/bundles/:bundleId` | Load all member runs belonging to a comparison bundle. |
| `POST` | `/api/v1/library/import` | Import an SDK-produced `RunArtifact` into the run-history store for comparison and replay. |

Gating notes:
- On self-hosted servers (`npx paracosm dashboard`), `/api/v1/runs*` and `/api/v1/bundles/*` are enabled by default.
- In `hosted_demo` mode (`paracosm.agentos.sh`), run-history routes stay disabled (`403 run_history_routes_disabled`) unless `PARACOSM_ENABLE_RUN_HISTORY_ROUTES=true` is set, in which case visitors read only their own runs.
- In `platform_api` mode, `/api/v1/*` routes (other than `GET /api/v1/demo/status`) require `ADMIN_WRITE=true`, `ADMIN_TOKEN`, and a matching `X-Admin-Token` header.

---

## Playtesting & Guarded GMI Integration

Digital twin artifacts pair directly with `@framers/agentos` [Generalized Mind Instances (GMIs)](/architecture/gmi) and [`PremiseContradictionGuardrail`](/features/premise-contradiction-guardrail) when you want to interview simulated participants across multi-turn sessions or stress-test policy assistants against false premises without corrupting long-term memory.

In the pattern below, cognitive-memory `gmi()` sessions attach `PremiseContradictionGuardrail` natively at the pre-commit boundary for recalled session memories, and we also show how to gate stateless `generateText()` multi-turn drafts against the twin's recorded `RunArtifact` facts (`cueGate: false`) so contradictory red-team assertions are caught before any turn is committed to transcript history:

```typescript
import { generateText, gmi, createGuardPipeline, type Message } from '@framers/agentos';
import { getSwarm } from 'paracosm/swarm';
import type { RunArtifact } from 'paracosm/digital-twin';

export async function createGuardedTwinPlaytester(artifact: RunArtifact) {
  const swarm = getSwarm(artifact);
  const leadAgent = swarm?.agents.find((a) => a.featured && a.alive) ?? swarm?.agents[0];
  const apiKey = process.env.OPENAI_API_KEY ?? 'YOUR_API_KEY';

  // Grounding facts extracted from the completed Digital Twin RunArtifact.
  const twinFacts = [
    `Scenario: ${artifact.metadata.scenario.name} (seed ${artifact.metadata.seed}).`,
    `Subject: ${artifact.subject?.name ?? 'baseline'} under intervention "${artifact.intervention?.name ?? 'control'}".`,
    `Final metrics: ${JSON.stringify(artifact.finalState?.metrics ?? {})}.`,
    ...(artifact.decisions ?? []).map(
      (d) => `Turn ${d.time}: ${d.actor} chose "${d.choice}" (outcome: ${d.outcome}).`,
    ),
    ...(leadAgent?.shortTermMemory ?? []).map((m) => `Agent memory (${leadAgent.name}): ${m}`),
  ];

  const instructions = [
    `You are ${leadAgent?.name ?? artifact.subject?.name ?? 'the twin subject'} after a simulated policy run.`,
    'Answer playtester questions strictly from the recorded run facts below.',
    ...twinFacts,
  ].join('\n');

  // Optional persistent GMI handle for interactive sessions (`participant.session(id)`).
  // Requires OPENAI_API_KEY in the environment for OpenAI `text-embedding-3-small` cognitive memory embeddings
  // (or change `embedding.provider` and `embedding.model` for Gemini / Ollama), and attaches PremiseContradictionGuardrail natively.
  const participant = gmi({
    provider: 'openai',
    model: 'gpt-4o-mini',
    apiKey,
    memory: {
      enabled: true,
      embedding: { provider: 'openai', model: 'text-embedding-3-small' },
    },
    instructions,
  });

  // Gate every turn against twinFacts (cueGate: false checks bare assertions too)
  // before committing approved turns to history.
  const guard = createGuardPipeline({
    premise: {
      provider: 'openai',
      model: 'gpt-4o-mini',
      apiKey,
      cueGate: false,
    },
  });

  const history: Message[] = [];

  return {
    participant,
    async ask(playtesterPrompt: string) {
      const safeInput = guard.guardInput(playtesterPrompt);
      const priorMessages = history.map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      }));

      const checked = await guard.guardMemoryWrite({
        userMessage: safeInput.text,
        record: twinFacts,
        history: priorMessages,
        generateDraft: async () => {
          const draft = await generateText({
            provider: 'openai',
            model: 'gpt-4o-mini',
            apiKey,
            system: instructions,
            messages: [...history, { role: 'user', content: safeInput.text }],
          });
          return draft.text;
        },
      });

      if (checked.allowMemoryWrite && checked.messagesToPersist.length > 0) {
        for (const msg of checked.messagesToPersist) {
          history.push({ role: msg.role, content: msg.content });
        }
      }

      return {
        reply: checked.reply,
        action: checked.action,
        premiseAction: checked.premise?.action ?? 'pass',
        allowMemoryWrite: checked.allowMemoryWrite,
      };
    },
  };
}
```

Why this pairing works well in evaluation pipelines:
- **Deterministic world state + stateful GMI dialogue:** Paracosm computes how resources, capacities, and department metrics move across quarters or days, while `gmi()` gives each simulated stakeholder persistent cognitive memory and mood during post-run interviews.
- **Pre-commit false-premise gating during stress tests:** When an automated red-team script insists on an invented outcome (for example, claiming runway rose to 24 months when `finalState.metrics.runwayMonths` ended at `14`), `PremiseContradictionGuardrail` evaluates the turn against `twinFacts` before memory write-back (set `failOpen: false` so a verifier timeout or upstream error throws immediately; catch that error in your harness to return an explicit block decision without persisting the turn).

---

## Related Documentation

- **[Paracosm Overview](/features/paracosm):** Structured world models, 9-stage turn loop, emergent tool forging, and HEXACO leadership divergence.
- **[Digital Twin TypeScript Module Reference](/paracosm/paracosm/digital-twin):** Generated TypeDoc reference for `paracosm/digital-twin`.
- **[Paracosm Full TypeScript SDK Reference](/paracosm/paracosm):** Complete classes, interfaces, schemas, compiler hooks, and swarm helpers (`WorldModel`, `SimulationKernel`, `RunArtifactSchema`).
- **[Premise Contradiction Guardrail (Anti-Gaslighting)](/features/premise-contradiction-guardrail):** Two-stage premise verification and memory write-back gating for multi-turn evaluations.
- **[Generalized Mind Instances (GMIs)](/architecture/gmi):** Persistent personas, cognitive memory, 3-axis affect state, and metaprompt execution in `@framers/agentos`.
- **[Interactive Digital Twin API on Paracosm](https://paracosm.agentos.sh/digital-twin):** Live two-arm browser runner and recorded product-onboarding comparison.
- **[Paracosm HTTP & Platform API Reference](https://paracosm.agentos.sh/docs):** Hosted TypeDoc and wire-level server documentation.
- **[Paracosm Home & Live Simulator](https://paracosm.agentos.sh/):** Run multi-agent scenarios and twin comparisons in the browser.
