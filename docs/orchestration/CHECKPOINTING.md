# Checkpointing and Time-Travel

A sequential [`agency()`](./AGENCY_API.md#saved-runs-and-resume) can use the same checkpoint store as a workflow, mission or graph. Give the agency a `checkpointStore` to enable saving after each completed seat.

The AgentOS Unified Orchestration Layer saves checkpoints, resumes a run after an interruption or a failure, and forks a run from a past checkpoint through the [`ICheckpointStore`](https://github.com/framerslab/agentos/blob/master/src/orchestration/checkpoint/ICheckpointStore.ts) interface. [`InMemoryCheckpointStore`](https://github.com/framerslab/agentos/blob/master/src/orchestration/checkpoint/InMemoryCheckpointStore.ts) is the default implementation. [`SqlCheckpointStore`](https://github.com/framerslab/agentos/blob/master/src/orchestration/checkpoint/SqlCheckpointStore.ts) keeps checkpoints in SQLite or Postgres through [`@framers/sql-storage-adapter`](https://www.npmjs.com/package/@framers/sql-storage-adapter), so a run resumes after the process that saved it has stopped. Pass either, or an implementation of your own, to `compile({ checkpointStore })`.

## ICheckpointStore

All checkpoint persistence is done through this interface. Swap implementations without changing any graph code.

```typescript
import type { ICheckpointStore, Checkpoint, CheckpointMetadata } from '@framers/agentos/orchestration/checkpoint';

interface ICheckpointStore {
  save(checkpoint: Checkpoint): Promise<void>;
  get(checkpointId: string): Promise<Checkpoint | null>;
  load(runId: string, nodeId?: string): Promise<Checkpoint | null>;
  latest(runId: string): Promise<Checkpoint | null>;
  list(graphId: string, options?: { limit?: number; runId?: string }): Promise<CheckpointMetadata[]>;
  delete(checkpointId: string): Promise<void>;

  // Time-travel
  fork(checkpointId: string, patchState?: Partial<GraphState>): Promise<string>;
}
```

## Implementations

| Store | Import path | Use case |
|---|---|---|
| [`InMemoryCheckpointStore`](https://github.com/framerslab/agentos/blob/master/src/orchestration/checkpoint/InMemoryCheckpointStore.ts) | `@framers/agentos/orchestration/checkpoint` | Development, testing, ephemeral runs |
| [`SqlCheckpointStore`](https://github.com/framerslab/agentos/blob/master/src/orchestration/checkpoint/SqlCheckpointStore.ts) | `@framers/agentos/orchestration/checkpoint` | Runs that resume after a restart: SQLite (better-sqlite3, or sql.js) for one process, Postgres for several |
| Custom | Implement [`ICheckpointStore`](https://github.com/framerslab/agentos/blob/master/src/orchestration/checkpoint/ICheckpointStore.ts) | Redis, object storage, or any other durable backend |

```typescript
import { InMemoryCheckpointStore } from '@framers/agentos/orchestration/checkpoint';

// In-memory (the default when no store is passed)
const graph = new AgentGraph(...).compile();

// The same store passed explicitly, so the caller can read it
const store = new InMemoryCheckpointStore();
const graphWithStore = new AgentGraph(...).compile({ checkpointStore: store });
```

## SqlCheckpointStore

[`SqlCheckpointStore`](https://github.com/framerslab/agentos/blob/master/src/orchestration/checkpoint/SqlCheckpointStore.ts) takes any `@framers/sql-storage-adapter` store: better-sqlite3 or sql.js for one process, Postgres for several. It imports only the adapter's types, so it runs the statements of the adapter you give it.

```typescript
import { resolveStorageAdapter } from '@framers/sql-storage-adapter';
import { SqlCheckpointStore } from '@framers/agentos/orchestration/checkpoint';

// A process runs the graph until a human node asks, and may stop there.
const db = await resolveStorageAdapter({ filePath: './checkpoints.sqlite' });
const graph = new AgentGraph(...).compile({ checkpointStore: new SqlCheckpointStore({ db }) });

let runId: string | undefined;
for await (const event of graph.stream(input)) {
  if (event.type === 'run_start') runId = event.runId;
  if (event.type === 'interrupt') break;
}

// A later process, after a restart, opens the same file and resumes the run by its id.
const later = new AgentGraph(...).compile({
  checkpointStore: new SqlCheckpointStore({ db: await resolveStorageAdapter({ filePath: './checkpoints.sqlite' }) }),
});
const result = await later.resume(runId!);
```

| Option | Default | Meaning |
|---|---|---|
| `db` | (required) | The adapter the table lives in. Give the store an adapter of its own or the product's own, never AgentOS's provenance-wrapped storage adapter, whose write hooks can turn a `run()` into a no-op. |
| `tablePrefix` | `agentos_checkpoints` | The table's name, and the start of its indexes' names. A lower-case letter and at most 52 more lower-case letters, digits or underscores; the constructor throws on any other value. Stores under different prefixes keep their checkpoints apart in one database. The store quotes the name in every statement, so a prefix that is an SQL keyword, such as `order`, names a table. |
| `ensureSchema` | `true` | Make the table and its indexes on first use when the table is missing. With `false` the store runs no DDL. |

Stores in several processes can start on one empty database at once. On Postgres the `CREATE TABLE IF NOT EXISTS` or `CREATE INDEX IF NOT EXISTS` of the store that loses that race fails once the other commits, on the catalogue's unique index or as a duplicate table ([the PostgreSQL list on the race](https://www.postgresql.org/message-id/CA+TgmoZAdYVtwBfp1FL2sMZbiHCWT4UPrzRLNnX1Nb30Ku3-gg@mail.gmail.com)). The store runs its DDL again on such a failure, as the memory and learning stores run their schema steps, and finds what the other made, so the table and every index exist when it completes. Any other failure rejects the call, and the next call tries again.

Each checkpoint is one row of one table:

```sql
CREATE TABLE IF NOT EXISTS "agentos_checkpoints" (
  id TEXT PRIMARY KEY,
  graph_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  parent_id TEXT,              -- the checkpoint a fork() was made from
  created_at BIGINT NOT NULL,  -- the checkpoint's timestamp, epoch milliseconds
  save_seq BIGINT NOT NULL,    -- the order of the saves
  state_json TEXT NOT NULL,    -- state, memorySnapshot, nodeResults, visitedNodes, skippedNodes, pendingEdges
  metadata_json TEXT NOT NULL  -- the stateSize and hasMemorySnapshot list() returns
);
CREATE INDEX IF NOT EXISTS "idx_agentos_checkpoints_run" ON "agentos_checkpoints" (run_id, created_at, save_seq, id);
CREATE INDEX IF NOT EXISTS "idx_agentos_checkpoints_graph" ON "agentos_checkpoints" (graph_id, created_at, save_seq, id);
CREATE INDEX IF NOT EXISTS "idx_agentos_checkpoints_seq" ON "agentos_checkpoints" (save_seq);
```

A product that runs its own migrations copies `checkpointDdl(prefix)`, which gives this text for a prefix, into one of them and passes `ensureSchema: false`:

```typescript
import { checkpointDdl, SqlCheckpointStore } from '@framers/agentos/orchestration/checkpoint';

await db.exec(checkpointDdl('acme_checkpoints')); // in the product's migration
const store = new SqlCheckpointStore({ db, tablePrefix: 'acme_checkpoints', ensureSchema: false });
```

The store orders checkpoints as `InMemoryCheckpointStore` does. Each save takes the next `save_seq`, one more than the largest in the table, in the statement that writes the row, and a save again under an id takes a new one, so it counts as the last. A save that starts after another has finished takes the larger number, which keeps the order of the saves that do not overlap (see [Custom Backend](#custom-backend)). A store runs its own saves one after another in the order they were called, so the saves of a parallel batch's branches, which overlap, keep that order too: the save called last, which records every branch completed by then, is the most recent, and a run resumed from it runs none of the branches it records again. Saves of two stores, or of two processes, that overlap can take the same number on Postgres, and `id` orders them, so every read gives one order. A save the database fails rejects, and the saves queued behind it go on.

A save whose statement the database reports writing no row rejects, and so does one whose `timestamp` is not a whole number of milliseconds. The run then ends with that error (see [When a Save or an Edge Throws](#when-a-save-or-an-edge-throws)).

The snapshot is stored as JSON. What `JSON.stringify` cannot hold does not come back as it was saved: a key whose value is `undefined` or a function is dropped, a `Date` comes back as its ISO string, a `Map` or a `Set` as `{}`, and `NaN` or an infinity as `null`. A save of a cycle or of a `BigInt` rejects. A checkpoint read from the store is a copy, so changing it changes nothing stored.

## What Gets Saved

Each checkpoint is a full, serialisable snapshot taken at a node boundary:

```typescript
interface Checkpoint {
  id: string;       // UUIDv4 assigned by the runtime
  graphId: string;  // CompiledExecutionGraph id
  runId: string;    // Graph run id
  nodeId: string;   // The node at whose boundary this was captured
  timestamp: number;

  // GraphState partitions
  state: {
    input: unknown;      // Original user input (frozen)
    scratch: unknown;    // Node-to-node communication bag
    artifacts: unknown;  // Accumulated outputs
    diagnostics: DiagnosticsView;
  };

  // Optional: memory subsystem snapshot (the runtime does not set it)
  memorySnapshot?: {
    reads: Array<{ traceId: string; content: string; strength: number }>;
    pendingWrites: Array<{ type: string; content: string; scope: string }>;
  };

  // Node results for non-idempotent replay
  nodeResults: Record<string, {
    effectClass: EffectClass;
    output: unknown;
    durationMs: number;
    routeTarget?: string; // The target the node picked itself, when it did
  }>;

  visitedNodes: string[]; // Nodes completed at checkpoint time
  skippedNodes?: string[]; // Branches bypassed by routing decisions
  pendingEdges: string[]; // Edges emitted but not yet executed
}
```

`state` holds the `input`, `scratch`, `artifacts` and `diagnostics` partitions. The runtime never sets `memorySnapshot`, so a resumed run starts with an empty memory view. Diagnostics start fresh unless you pass a patch, which starts from the saved diagnostics. `pendingEdges` lists the edges a node chose when its checkpoint was taken after it ran, and is empty otherwise.

`nodeResults` holds the results recorded when the checkpoint was saved: those of the nodes in `visitedNodes` and, in the checkpoint of a run that a node interrupted, that node's, as in the checkpoint saved before an expansion that came after a `write`, `external` or `human` node (see [The Checkpoint Before an Expansion](#the-checkpoint-before-an-expansion)). A result recorded later reaches only the checkpoints saved after it, so a resume or a fork from an earlier checkpoint runs the nodes after it again, and a human node among them asks again.

## Runs `agency()` Saved

Each save includes every completed seat in the current pass. A resume accepts the run id
or its newest checkpoint id. Fork an older checkpoint to repeat later seats
under a new run id. Graphs refuse agency records, and an agency refuses a
graph's checkpoints, even when their names match.

| Field | What the store holds |
|---|---|
| `id` | A new UUID for each checkpoint |
| `graphId` | The first agency's name, or `__agency__` |
| `runId` | The run's UUID |
| `nodeId` | The last completed seat's name, or `__END__` when the run has ended |
| `timestamp` | Epoch milliseconds, always later than the run's previous save |
| `state.input` | The prepared prompt for this pass, including any schema hint, or `null` at the end |
| `state.scratch['@framers/agentos/agency-run']` | `{ v: 1, mode, seats, next }`, or `{ v: 1, ended: true }` at the end |
| `state.artifacts`, `state.diagnostics`, `nodeResults`, `visitedNodes`, `pendingEdges` | Empty collections and zero counts |

`mode` is `generate` or `stream`. The ordered `seats` array holds the call
records, including each seat's input, output, tool calls and usage. `next`
names the seat where work continues or is `null` when only the final steps
remain. Keep the reserved scratch key intact when patching a fork.
The [agency guide](./AGENCY_API.md#saved-runs-and-resume) explains what a
stop can repeat and how to request a new final approval.

## Checkpoint Policies

The graph-wide `checkpointPolicy` and each node's `checkpoint` setting decide when checkpoints are saved:

| Policy | Description |
|---|---|
| `every_node` | Save after every node completes. The policy of `workflow()` and `mission()`. |
| `explicit` | Save only around nodes with `checkpoint: 'before'`, `'after'`, or `'both'`. |
| `none` | The same as `explicit`: the runtime saves around nodes that set `checkpoint`, and no others. The default of [`AgentGraph`](https://github.com/framerslab/agentos/blob/master/src/orchestration/builders/AgentGraph.ts). |

A resumed run (`resume()` and `streamResume()`) saves by the same rules as `stream()`: before a node it runs that is set to `'before'` or `'both'`, and after a node it runs that is set to `'after'` or `'both'`, or after every node it runs under `every_node`. A resumed run that stops between nodes, because the host stops reading or the process exits, resumes again by the run id from the last checkpoint the store saved, and does not run again a node that checkpoint lists as completed, `write` and `external` nodes included; a node that finished after it, such as one with no checkpoint after it under `explicit`, runs again. As in `stream()`, the checkpoint after a node is saved after the node's `node_end` and `edge_transition` events, so a host that stops reading at one of those events resumes from the last checkpoint saved before them: the checkpoint before the node or, after a node that asked for an expansion, the one saved before the expansion (see [The Checkpoint Before an Expansion](#the-checkpoint-before-an-expansion)). A node the resume marks complete from its recorded result (see [Resume Semantics](#resume-semantics)) saves none: a resume from the checkpoint before it marks it complete again and repeats nothing.

Whatever the policy, the runtime also saves a checkpoint when a node fails (after its retries) and when a node interrupts the run for human approval, so a failed or interrupted run can always be resumed. It saves that checkpoint before it yields any event that reports the node's result, so a host that leaves its `for await` loop over `stream()` or `streamResume()` at `interrupt` or `error` can still resume the run. The `checkpoint_saved` event for that checkpoint comes after `interrupt` or `error`, so such a host resumes by the run id from `run_start` (see [Resuming a Run](#resuming-a-run)).

```typescript
// Graph-wide policy
const graph = new AgentGraph(state, { checkpointPolicy: 'every_node' }).compile();

// Per-node override
gmiNode(
  { instructions: '...' },
  { checkpoint: 'after' }  // 'before' | 'after' | 'both' | 'none'
)
```

## Resume Semantics

A resumed run restores `input`, `scratch`, `artifacts` and the list of completed nodes from the checkpoint, then schedules the nodes that have not completed:

- A node in `visitedNodes` does not run again, whatever its `effectClass`.
- A node with a recorded result in `nodeResults` that is not in `visitedNodes` (the node that interrupted the run, or a `write`, `external` or `human` node an expansion came after) is handled by its `effectClass`:

| effectClass | Resume behavior | Rationale |
|---|---|---|
| `pure` | Re-execute | Deterministic; safe to run again |
| `read` | Re-execute | Idempotent; may return fresher data |
| `write` | Mark complete with the recorded output | Not idempotent — would duplicate DB writes |
| `external` | Mark complete with the recorded output | Not idempotent — would duplicate API calls |
| `human` | Mark complete with the recorded output | Cannot ask a human the same question again |

- Every other node runs as in a fresh run.

A node marked complete with its recorded output does not run again, but its edges still decide where the run goes. They are evaluated on the state the run resumes with, which records the node's visit as the state after a node runs does: `currentNodeId` names the node and `visitedNodes` lists it. The run follows the targets they pick and skips the others, and the resumed stream yields their `edge_transition` events after the node's `node_end`. A condition on such an edge can read a decision the host writes into the checkpoint it forks (see [Time-Travel with fork()](#time-travel-with-fork)). Such a node that picked its target itself, as the exit of a voice node (an `external` node) does, goes to the target its recorded result names in `routeTarget`, and the run skips the other targets of its edges. A router and a guardrail that reroutes pick their target too, but `routerNode()` and `guardrailNode()` build them `pure`, so a resume never marks them complete from a recorded result: one the checkpoint does not list as completed runs again and picks its target anew.

A node that fails records no result and writes nothing to `scratch` or `artifacts`, as an attempt its `retryPolicy` runs again does. The checkpoint of a failed run therefore holds the state the node ran on, and a resume executes the node again, whatever its `effectClass`. What a failed attempt did outside the graph, such as a call a tool made before it failed, is not undone, so a `write` or `external` node that runs again, by its `retryPolicy` or on resume, repeats it: such a node should be safe to repeat. Declare `effectClass` on tool nodes to match what the node does; `toolNode()` defaults to `'external'` and `gmiNode()` to `'read'`:

```typescript
// web_search makes external calls (the toolNode default)
toolNode('web_search', {}, { effectClass: 'external' })

// A pure transform — safe to re-run
toolNode('json_formatter', {}, { effectClass: 'pure' })

// A database insert — mark it as a write
toolNode('create_record', {}, { effectClass: 'write' })
```

Nodes that become ready together run as one parallel batch (see [Scheduling](./ORCHESTRATION.md#scheduling)). A node of the batch that saves a checkpoint after it runs, as every node does under `every_node`, lists in `visitedNodes` every node completed by then, which can include nodes of the batch that finished before it, and its `scratch` and `artifacts` hold what each of those nodes wrote, merged in the order the nodes are declared, with their results alone in `nodeResults`: a resume from it does not run them again and loses none of their outputs, and runs the nodes of the batch that had not completed, so one that waits for a person asks. Once the batch has merged, the runtime saves one more checkpoint, of the merged state and named for the batch's last node in the order the nodes are declared, so the last checkpoint of the batch holds what every node wrote. It saves that checkpoint before it yields any of the batch's events, so a host that stops reading during them, or a process that stops there, resumes by the run id from what every node wrote.

The checkpoint each node of the batch saves after it runs merges again what every node completed by then wrote, and holds all of it, so under `every_node` the work of saving a batch's checkpoints grows with the square of the number of its nodes, and faster with a reducer that copies the value it extends, such as `concat`. A graph built with `AgentGraph` that has a wide batch saves less under `explicit`, with `checkpoint: 'before'` on the node after the batch: that node saves one checkpoint, of what every node of the batch wrote, before it runs.

When a node of the batch interrupts or fails, the others in the batch have run too, and the ones that completed are in the checkpoint's `visitedNodes`, so a resume does not run them again. The checkpoint's `scratch` and `artifacts` hold what each of them wrote, merged with what the halting node wrote in the order the nodes are declared, so the nodes after the batch read their outputs when the run resumes. The run reports every node of the batch that completed, in the order the nodes are declared, then the halting node, the first in that order that interrupted or failed, and the stop. Another node of the batch that interrupted has not been asked, so the checkpoint holds neither its writes nor its result: a resume executes it again, and it interrupts the resumed run with its own `interrupt`. Another node that failed, like the halting one when it fails, wrote nothing and left no result, so a resume executes it again too.

## Resuming a Run

```typescript
// With AgentGraph
const graph = new AgentGraph(...).compile({
  checkpointStore: new InMemoryCheckpointStore(),
});

// Capture the latest checkpoint id during streaming
let lastCheckpointId: string | undefined;
for await (const event of graph.stream(input)) {
  if (event.type === 'checkpoint_saved') {
    lastCheckpointId = event.checkpointId;
  }
}

// Resume after a failure, a human approval or a timeout.
// Pass either the run id (its latest checkpoint) or an exact checkpoint id.
const result = await graph.resume(lastCheckpointId!);
```

A host that stops reading at `interrupt` or `error` has not seen the `checkpoint_saved` that follows it, and resumes by the run id from `run_start`:

```typescript
let runId: string | undefined;
for await (const event of graph.stream(input)) {
  if (event.type === 'run_start') runId = event.runId;
  if (event.type === 'interrupt' || event.type === 'error') break;
}

const result = await graph.resume(runId!);
```

On a compiled `AgentGraph` or `mission()`, pass a patch to continue the same run with a reviewer's answer. The runtime marks the suspended human step complete. A refusal holds a step back only where [a router reads the answer](../architecture/AGENT_GRAPH.md#humannode). A mission is a plain chain of steps and has none: leave it suspended when the answer is no.

```typescript
await graph.resume(runId!, { artifacts: { review: { approved: false } } });
```

`resume(id, patch)` merges the top-level fields of `input`, `scratch`, `artifacts` and `diagnostics` into a copy of the saved state before routing. As in `fork()`, a non-object value such as a text input replaces the partition. Other state fields are ignored. The original checkpoint stays intact, and the run keeps a copy of the patch, so changing your object afterwards changes nothing. The next checkpoint saves the change under the same run id. If the process stops before then, pass the patch again. A run that ends first, as one does when a refusal skips its last step, saves nothing more, and its latest checkpoint still holds the open question: keep the answer yourself.

The patch applies to the checkpoint the id names. A run id names the run's latest one: where several people answer, or the run may have gone on, pass the exact checkpoint id the answer was given for (`checkpointId` on `checkpoint_saved`). A step that is complete does not run again, so an answer that comes once the router has run changes nothing: a refusal does not take `publish` back, and an approval after a refusal does not bring it back. To decide again, resume the checkpoint of the interrupt itself.

 To keep the original run separate, use [`fork(checkpointId, patch)`](#time-travel-with-fork) and resume the new run id.

A compiled `workflow()` takes only the id. A mission refuses a run that visited a step it does not have. One with `style: 'llm'` takes only the runs it started itself, so after a restart give the mission the saved plan with `.planner({ plan })` ([Resuming a run](./MISSION_API.md#resuming-a-run)).

```typescript
const workflowResult = await workflow.resume(checkpointId);
const missionResult = await missionCompiled.resume(checkpointId);
```

## When a Save or an Edge Throws

A store backed by a database or a network can refuse a save, and its `save()` rejects. A function on a conditional edge is the host's code, and it can throw. Either ends the run with that error: the runtime does not retry the save or pass over the edge, `stream()` and `streamResume()` throw the error where the runtime asked for the checkpoint or evaluated the edge, and `invoke()` and `resume()` reject with it.

- The checkpoint of a node that interrupts or fails is saved before the node's events, so that a host that stops reading at `interrupt` or `error` can resume. When the store refuses that save, the error comes before those events, and the host reads the store's error instead of `interrupt` or `error`.
- In a parallel batch, the other nodes of the batch run to the end, and save the checkpoints they save, before the error reaches the host, so no node of the run still runs once `stream()` has thrown. The error is the first in the order the nodes are declared, and none of the batch's events is yielded.
- A node of a batch counts as completed once its edges are decided. A checkpoint another node of the batch saves before then leaves it out, so a node whose edges threw is in no checkpoint's `visitedNodes`, and a resume runs it again and follows the edge it picks then. The checkpoint saved before an expansion leaves out the node the expansion came after in the same way (see [The Checkpoint Before an Expansion](#the-checkpoint-before-an-expansion)).

A resume by the run id from `run_start` continues from the last checkpoint the store saved, and runs again every node that completed after it.

## The Checkpoint Before an Expansion

A `GraphRuntime` built with an `expansionHandler` saves a checkpoint after a node that asks for an expansion, or after which the planner reevaluates under `reevalInterval`, before it hands the requests to the handler, and passes the checkpoint's id to the handler as `checkpointIdBefore`. The node's edges are decided after the expansion, on the graph the expansion leaves, so the checkpoint does not list the node in `visitedNodes`. When the run stops there, as when the handler throws, a function on one of the node's edges throws or the process stops, a resume by the run id continues from that checkpoint and routes the node once by its edges, as [Resume Semantics](#resume-semantics) describes:

- A `write`, `external` or `human` node is marked complete with its recorded output: the checkpoint holds its result and what it wrote, as the checkpoint of a node that interrupts does. The expansion requests that came after it are not handed to the handler again, and the run goes on as after an expansion the handler did not apply.
- A `pure` or `read` node runs again, on the state it ran on: the checkpoint holds neither its result nor what it wrote, so a reducer does not count its writes twice. When it runs again, the expansion requests it makes, and a planner reevaluation that falls after it, go to the handler again.

After a parallel batch the runtime decides the edges of every node of the batch before it hands the batch's expansion requests to the handler, so that checkpoint lists every node of the batch. A resume runs on the graph passed to it, so an expansion the stopped run applied is not part of the resumed run.

## Time-Travel with fork()

`fork()` creates a new run branching from any past checkpoint, with optional state overrides. The original run is untouched.

```typescript
// `store` is the store the graph was compiled with
const graphId = graph.toIR().id;

// List checkpoints for a graph to find the right branch point
const checkpoints = await store.list(graphId, { runId: 'run-abc' });
// checkpoints: CheckpointMetadata[], sorted by timestamp descending

// Fork from checkpoint with patched state
const newRunId = await store.fork(checkpoints[2].id, {
  scratch: { confidence: 0.95 },  // override confidence so the loop exits
});

// Resume the forked run
const result = await graph.resume(newRunId);
```

The `fork()` operation of `InMemoryCheckpointStore` and `SqlCheckpointStore`:
1. Deep-clones the source checkpoint
2. Assigns a fresh `runId` and checkpoint `id`, and the time of the fork as its `timestamp`
3. Merges each `patchState` partition (`input`, `scratch`, `artifacts`, `diagnostics`) into the clone's partition; a partition that is no object, such as a text `input`, is replaced
4. Persists the new checkpoint (`SqlCheckpointStore` records the source's id in its `parent_id`)
5. Returns the new `runId`

Common uses:
- Debug a failed run by patching the state that caused the failure
- Test alternative routing decisions from a shared starting point
- Replay a human-gated step with a different human response

## Memory Consistency and Checkpointing

A graph declares a [`MemoryConsistencyMode`](https://github.com/framerslab/agentos/blob/master/src/orchestration/ir/types.ts) (`live`, `snapshot` or `journaled`) graph-wide or per node:

```typescript
// Graph-wide (AgentGraph's default is 'snapshot')
new AgentGraph(state, { memoryConsistency: 'snapshot' })

// Per-node via MemoryPolicy
gmiNode({ instructions: '...' }, {
  memory: { consistency: 'journaled' },
})
```

The mode is recorded in the compiled graph, and `GraphRuntime` does not read it: in every mode the runtime saves no memory snapshot and replays no memory journal on resume.

## Custom Backend

[`SqlCheckpointStore`](#sqlcheckpointstore) covers SQLite and Postgres. To use Redis, object storage or any other store, implement [`ICheckpointStore`](https://github.com/framerslab/agentos/blob/master/src/orchestration/checkpoint/ICheckpointStore.ts). The example shows the contract over a `pg` pool:

```typescript
import type { Pool } from 'pg';
import type { ICheckpointStore, Checkpoint, CheckpointMetadata } from '@framers/agentos/orchestration/checkpoint';
import type { GraphState } from '@framers/agentos/orchestration';

class PostgresCheckpointStore implements ICheckpointStore {
  constructor(private readonly pool: Pool) {}

  async save(checkpoint: Checkpoint): Promise<void> {
    await this.pool.query(
      'INSERT INTO checkpoints (id, run_id, graph_id, node_id, timestamp, payload) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO UPDATE SET run_id = EXCLUDED.run_id, graph_id = EXCLUDED.graph_id, node_id = EXCLUDED.node_id, timestamp = EXCLUDED.timestamp, payload = EXCLUDED.payload, seq = DEFAULT',
      [checkpoint.id, checkpoint.runId, checkpoint.graphId, checkpoint.nodeId, checkpoint.timestamp, JSON.stringify(checkpoint)]
    );
  }

  async get(checkpointId: string): Promise<Checkpoint | null> {
    const { rows } = await this.pool.query('SELECT payload FROM checkpoints WHERE id = $1', [checkpointId]);
    return rows[0] ? JSON.parse(rows[0].payload) : null;
  }

  async load(runId: string, nodeId?: string): Promise<Checkpoint | null> {
    const query = nodeId
      ? 'SELECT payload FROM checkpoints WHERE run_id = $1 AND node_id = $2 ORDER BY timestamp DESC, seq DESC LIMIT 1'
      : 'SELECT payload FROM checkpoints WHERE run_id = $1 ORDER BY timestamp DESC, seq DESC LIMIT 1';
    const { rows } = await this.pool.query(query, nodeId ? [runId, nodeId] : [runId]);
    return rows[0] ? JSON.parse(rows[0].payload) : null;
  }

  async latest(runId: string): Promise<Checkpoint | null> {
    return this.load(runId);
  }

  async list(graphId: string, options?: { limit?: number; runId?: string }): Promise<CheckpointMetadata[]> {
    // Return lightweight metadata, not full payloads
    const { rows } = await this.pool.query(
      'SELECT id, run_id, graph_id, node_id, timestamp, length(payload) as state_size FROM checkpoints WHERE graph_id = $1 AND ($2::text IS NULL OR run_id = $2) ORDER BY timestamp DESC, seq DESC LIMIT $3',
      [graphId, options?.runId ?? null, options?.limit ?? 100]
    );
    return rows.map(r => ({ id: r.id, runId: r.run_id, graphId: r.graph_id, nodeId: r.node_id, timestamp: r.timestamp, stateSize: r.state_size, hasMemorySnapshot: false }));
  }

  async delete(checkpointId: string): Promise<void> {
    await this.pool.query('DELETE FROM checkpoints WHERE id = $1', [checkpointId]);
  }

  async fork(checkpointId: string, patchState?: Partial<GraphState>): Promise<string> {
    const checkpoint = await this.get(checkpointId);
    if (!checkpoint) throw new Error(`Checkpoint ${checkpointId} not found`);
    const state = structuredClone(checkpoint.state);
    if (patchState?.scratch) Object.assign(state.scratch as object, patchState.scratch);
    if (patchState?.artifacts) Object.assign(state.artifacts as object, patchState.artifacts);
    const newCheckpoint: Checkpoint = {
      ...structuredClone(checkpoint),
      id: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      timestamp: Date.now(),
      state,
    };
    await this.save(newCheckpoint);
    return newCheckpoint.runId;
  }
}
```

The runtime can save several checkpoints of one run in the same millisecond, such as the checkpoints of a parallel batch's nodes and the one it saves after the batch, so `load()` and `latest()` return the checkpoint saved last of those with the latest `timestamp`, and `list()` puts it first. The example's `checkpoints` table has a `seq bigserial` column to order them: it takes the next value at each insert, and `save()` sets it again (`seq = DEFAULT`) when it saves a checkpoint again under its id, so that save counts as the last. `InMemoryCheckpointStore` orders them by each checkpoint's last save.

A `save()` that rejects ends the run with its error (see [When a Save or an Edge Throws](#when-a-save-or-an-edge-throws)).

The order a store has to keep is that of saves that do not overlap. The runtime starts each save once the one before it has finished, except the saves of a parallel batch's nodes, which run together; a checkpoint it saves after them, such as the one after the batch or the one of a batch that halts, starts once they have all finished. In the example, a save that starts after another has finished takes the larger `seq`, since a sequence with the default `CACHE 1` hands out its values in the order they are asked for.

Then pass it to any graph:

```typescript
const graph = new AgentGraph(...).compile({
  checkpointStore: new PostgresCheckpointStore(pool),
});
```

## See Also

- [AgentGraph](../architecture/AGENT_GRAPH.md) — per-node checkpoint config, compile options
- [workflow() DSL](./WORKFLOW_DSL.md) — `every_node` default policy
- [Unified Orchestration](./UNIFIED_ORCHESTRATION.md) — architecture overview
