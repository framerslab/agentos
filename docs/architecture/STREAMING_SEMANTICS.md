# Streaming Semantics

`agency().stream(...)` exposes multiple streaming surfaces because "what is
happening right now" and "what is finally approved" are not always the same
thing.

Use the right one for the job:

- `textStream`
  - Raw text chunks from the strategy, as it produces them.
  - Lowest latency.
  - May differ from the final approved answer if output guardrails or HITL
    rewrite the result.
- `fullStream`
  - Structured event stream.
  - Includes raw text/tool/lifecycle events as they happen.
  - Also includes late post-processing events such as:
    - `approval-requested`
    - `approval-decided`
    - `final-output`
    - final agency-level `agent-end`
- `text`
  - Finalized scalar text after output guardrails, usage normalization, and
    `beforeReturn` HITL approval. See [Human-in-the-Loop](/features/human-in-the-loop) for the full HITL surface.
- `finalTextStream`
  - Finalized-text iterable.
  - Yields the post-processing-approved text as one chunk once the run is
    finalized, and nothing when that text is empty.
- `usage`
  - Finalized aggregate usage for the streamed run.
- `agentCalls`
  - Finalized per-agent ledger for the streamed run.
- `parsed`
  - When `output` is configured, `sequential` and `graph` parse the last
    seat's answer, including the final answer of a nested team. With output
    guardrails or `beforeReturn` approval, they parse the checked text instead
    if it does not contain that answer in full. Other strategies parse the
    finalized `text`. An approval that changes the text always takes precedence.
    A mismatch leaves `parsed` undefined. A stream runs no validation retry.

## Recommended Usage

### Fast chat UI

Use `textStream` when you want the lowest-latency token display:

```ts
const stream = team.stream('Draft the answer');

for await (const chunk of stream.textStream) {
  process.stdout.write(chunk);
}
```

This is the right default for conversational UX, but remember it is raw output.

### Approved-only UI

Use `finalTextStream` when the client should only ever see the approved final
answer:

```ts
const stream = team.stream('Draft the answer');

for await (const chunk of stream.finalTextStream) {
  process.stdout.write(chunk);
}
```

It yields once, after post-processing finishes, so it waits for the whole
run and never shows text that a guardrail or reviewer later changes.

### Audits, orchestration visualizers, and runtime tooling

Use `fullStream` when you need the lifecycle:

```ts
const stream = team.stream('Draft the answer');

for await (const part of stream.fullStream) {
  switch (part.type) {
    case 'text':
      console.log('raw text', part.text);
      break;
    case 'approval-requested':
      console.log('approval requested', part.request.id);
      break;
    case 'approval-decided':
      console.log('approval decided', part.approved);
      break;
    case 'final-output':
      console.log('final text', part.text);
      console.log('usage', part.usage.totalTokens);
      console.log('agentCalls', part.agentCalls.length);
      break;
  }
}
```

## Important Distinction

If you enable output guardrails or `hitl.approvals.beforeReturn`, the final
approved answer can differ from the raw streamed text.

That means:

- `textStream` can show content that is later rewritten.
- `text` and `finalTextStream` are the truthful finalized answer.
- `fullStream` is the only stream that shows both the raw path and the final
  approval/finalization events in one place.

## Which Strategies Stream Token by Token

- `sequential` and `graph` stream each agent's tokens as they arrive.
  `fullStream` brackets every agent with `agent-start` and `agent-end` parts
  and tags each `text` part with its `agent`. `graph` runs the agents of a tier
  one after another while it streams, where `generate()` runs them in
  parallel.
- `parallel`, `debate`, `review-loop` and `hierarchical` run to completion
  first. `textStream` then yields the whole text as one chunk, and
  `fullStream` carries that one `text` part before the post-processing parts.
  An agency created with `adaptive: true` runs any other strategy under a
  hierarchical manager, so it streams this way too.

In `sequential` and `graph`, `textStream` carries each seat's text in turn.
Before final approval, `stream()` joins that text in order and `generate()`
uses the last answer (in tier order for `graph`). A seat can write a draft
alongside a tool call and give its answer in a later step. Both appear in
the stream and the seat's record.

## Guarantees

Without a checkpoint store, a failed provider call from a built-in seat in a
`sequential` or `graph` stream emits an `error` naming the seat, then its `agent-end`.
The call record keeps `finishReason: 'error'`. The run continues with the
text the seat streamed before it failed. The outer stream does not repeat
error parts from calls inside a nested team. If the seat throws, it emits the
same two parts without a call record. A sequential stream continues and a
graph stream throws. If the seat cannot be built, both streams emit those
parts and throw. A failed build or a thrown `generate()` call rejects the run.

With a [checkpoint store](../orchestration/AGENCY_API.md#saved-runs-and-resume),
a sequential agency waits for each completed seat's save before emitting
its `agent-end` and starting the next seat. A failed seat emits `error`
and `agent-end` and the stream throws. That seat has no save. A failed
tool approval also ends the stream after the seat's `agent-end`. A nested
agency delivers its final text in one part after it finishes. Leaving the
loop lets the run continue. Use `abortSignal` to stop it.

- `final-output` is emitted into `fullStream` after post-processing completes.
- On success, `sequential` and `graph` end their raw stream with an `agent-end` part for
  `__agency__` (`sequential` with the last agent's text as `output`, `graph`
  with an empty `output`), so that part comes before `final-output`.
- After `final-output`, `fullStream` adds an `agent-end` for the agency (its
  `name`, or `__agency__`) with the final text as `output`, unless an earlier
  part already carried that agent and that output.
- `text`, `usage`, `agentCalls` and `parsed` resolve once the run is
  finalized.
- `textStream` carries the text before output guardrails and before
  `beforeReturn` approval. Output guardrails act on the finalized text only,
  so no stream carries guardrail-rewritten tokens while the run streams.

## Practical Rule

Use this rule unless you have a reason not to:

- `textStream` for speed
- `finalTextStream` for correctness
- `fullStream` for tooling, observability, and audits
- `text` for the simplest finalized scalar result
