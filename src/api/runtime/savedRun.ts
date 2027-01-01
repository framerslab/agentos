import type { Checkpoint, ICheckpointStore } from '../../orchestration/checkpoint/ICheckpointStore.js';
import { AGENCY_RUN, agencyRunOf } from '../../orchestration/checkpoint/agencyRun.js';
import { AgencyConfigError, type AgentCallRecord, type ApprovalRequest } from '../types.js';
import type { ApprovalSlot } from './approval-gate.js';

type Mode = 'generate' | 'stream';
type PassRecord = { mode: Mode; seats: AgentCallRecord[]; next: string | null; answer?: string };
type AgencyRunRecord = { v: 1 } & (PassRecord | { ended: true });

/** A private copy of the newest open checkpoint. @internal */
export type LoadedRun = Pick<Checkpoint, 'runId' | 'graphId' | 'timestamp'> & PassRecord & { prompt: string };

/** One pass over the roster. A validation retry starts a fresh pass of the same run. @internal */
export interface SavedPass {
  /** A stopped call must not start another seat or wait on its stream. */
  readonly signal?: AbortSignal;
  /** Where to continue, absent on the first call. */
  readonly restored?: { readonly runId: string; readonly seats: readonly AgentCallRecord[]; readonly next: string | null; readonly answer?: string };
  /** Save a completed seat, or return false to settle a failed tool approval with its usage. */
  save(call: AgentCallRecord, next: string | null, answer: string): Promise<boolean>;
  /** Advance past trailing seats that gave no answer. */
  passed(): Promise<void>;
}

/** Read an open run by run id or latest checkpoint id, before firing any callbacks. @internal */
export async function loadRun(store: ICheckpointStore, id: string): Promise<LoadedRun> {
  const latest = await store.latest(id);
  const checkpoint = latest ?? await store.get(id);
  if (!checkpoint) {
    throw new AgencyConfigError(`agency(): no saved run or checkpoint "${id}"; a run is saved when its first seat completes`);
  }
  const { runId, graphId, timestamp, state: { input } } = checkpoint;
  const record = agencyRunOf(checkpoint) as AgencyRunRecord | undefined;
  const unreadable = new AgencyConfigError(`agency(): checkpoint "${id}" holds no agency() run that this version can read`);
  // Every later save is stamped after this one, so it has to be a time.
  if (record?.v !== 1 || !Number.isSafeInteger(timestamp)) throw unreadable;
  if (!latest && (await store.latest(runId))?.id !== checkpoint.id) {
    throw new AgencyConfigError(`agency(): checkpoint "${id}" is not the newest of run "${runId}"; resume the run by its id, or fork the checkpoint to run its later seats again`);
  }
  if ('ended' in record) {
    if (record.ended !== true) throw unreadable;
    throw new AgencyConfigError(`agency(): run "${runId}" has ended: its text was returned or refused. To ask again, fork the checkpoint before its last one and resume the fork`);
  }
  const { mode, seats, next, answer } = record;
  if (typeof input !== 'string' || (mode !== 'generate' && mode !== 'stream') ||
      ('answer' in record && typeof answer !== 'string') ||
      (next !== null && typeof next !== 'string') || !Array.isArray(seats) || !seats.length) {
    throw unreadable;
  }
  const names = new Set<string>();
  for (const seat of seats) {
    if (typeof seat?.agent !== 'string' || names.has(seat.agent) || typeof seat.output !== 'string' ||
        !Array.isArray(seat.toolCalls) || !Number.isFinite(seat.usage?.promptTokens) ||
        !Number.isFinite(seat.usage?.completionTokens) || !Number.isFinite(seat.usage?.totalTokens) ||
        !Object.values(seat.usage).every(Number.isFinite)) throw unreadable;
    names.add(seat.agent);
  }
  return { runId, graphId, timestamp, prompt: input, mode, seats: seats.map(savedCall), next, answer };
}

/** Keep independently writable fields even when a sibling is cyclic or holds a BigInt. */
function jsonFields<T extends object>(fields: T): T {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined).map(([key, value]) => {
    try {
      return [key, JSON.parse(JSON.stringify(value))];
    } catch {
      return [key, '[not saved: JSON cannot write this value]'];
    }
  })) as T;
}

/** Project only the call record and its tool fields, leaving the live result untouched. */
function savedCall(call: AgentCallRecord): AgentCallRecord {
  const { agent, input, output, durationMs, usage, provider, model, finishReason, fallback, guardrailResults, emergent } = call;
  // A custom seat can build a hop from a whole provider entry, including its credentials.
  const trail = fallback && {
    fired: fallback.fired, finalProvider: fallback.finalProvider, finalModel: fallback.finalModel,
    hops: Array.isArray(fallback.hops)
      ? fallback.hops.filter(hop => hop && typeof hop === 'object').map(({ provider, model, ok }) => ({ provider, model, ok }))
      : [],
  };
  return {
    ...jsonFields({ agent, input, output, durationMs, provider, model, finishReason, fallback: trail, guardrailResults, emergent }),
    // Match the agency's totals. JSON would turn a non-finite count into null.
    usage: {
      promptTokens: 0, completionTokens: 0, totalTokens: 0,
      ...Object.fromEntries(Object.entries(usage).filter(([, value]) => Number.isFinite(value))),
    },
    toolCalls: Array.isArray(call.toolCalls) ? call.toolCalls
      .filter(tool => tool !== null && typeof tool === 'object')
      .map(({ name, args, result, error }) => jsonFields({ name, args, result, error })) : [],
  };
}

/** Isolate each reader from the live ledger, even when a tool returned an uncloneable value. @internal */
export function copyApprovalRequest(request: ApprovalRequest): ApprovalRequest {
  try {
    return structuredClone(request);
  } catch {
    return {
      ...request, details: { ...request.details },
      context: { ...request.context, agentCalls: request.context.agentCalls.map(savedCall) },
    };
  }
}

/** Own the saves and unbilled usage of one call. No runtime option enters a checkpoint. @internal */
export function openRun(
  store: ICheckpointStore,
  name: string,
  mode: Mode,
  slot: ApprovalSlot,
  signal: AbortSignal | undefined,
  mask: ((result: Record<string, unknown>) => void) | undefined,
  restored?: LoadedRun,
) {
  const runId = restored?.runId ?? crypto.randomUUID();
  const graphId = restored?.graphId ?? name;
  let timestamp = restored?.timestamp;
  const unbilled: AgentCallRecord['usage'][] = [];

  /** Keep saves ordered even when the clock went back between calls. */
  async function write(nodeId: string, input: string | null, record: AgencyRunRecord) {
    timestamp = Math.max(Date.now(), (timestamp ?? -1) + 1);
    await store.save({
      id: crypto.randomUUID(), runId, graphId, nodeId, timestamp,
      state: {
        input, scratch: { [AGENCY_RUN]: record }, artifacts: {},
        diagnostics: {
          totalTokensUsed: 0, totalDurationMs: 0, nodeTimings: {}, discoveryResults: {},
          guardrailResults: {}, checkpointsSaved: 0, memoryReads: 0, memoryWrites: 0,
        },
      },
      nodeResults: {}, visitedNodes: [], pendingEdges: [],
    });
  }

  return {
    runId, restored, unbilled, signal,
    /** Keep the writer's records independent of the live result and the store. */
    pass(prompt: string): SavedPass {
      /** The pool is seated now. Keep the original names for matching the roster on any later resume. */
      function snapshot(seats: AgentCallRecord[], answer?: string) {
        const copy = { text: prompt, agentCalls: structuredClone(seats), answer };
        if (mask) {
          mask(copy);
          copy.agentCalls.forEach((call, i) => { call.agent = seats[i].agent; });
        }
        return copy;
      }
      if (restored && mask) {
        const copy = snapshot(restored.seats, restored.answer);
        restored.seats = copy.agentCalls;
        restored.answer = copy.answer;
      }
      const seats = restored ? structuredClone(restored.seats) : [];
      let answer = restored?.answer;
      let next = restored?.next ?? null;
      /** A stop prevents another seat save. A final decision always gets its end. */
      async function writePass(nextSeat: string | null) {
        signal?.throwIfAborted();
        const copy = snapshot(seats, answer);
        await write(seats[seats.length - 1].agent, copy.text, {
          v: 1, mode, seats: copy.agentCalls, next: nextSeat,
          ...(copy.answer !== undefined && copy.answer !== copy.agentCalls[seats.length - 1].output && { answer: copy.answer }),
        });
        next = nextSeat;
      }
      return {
        restored, signal,
        /** Keep a failed tool approval out of the snapshot while the caller bills the seat. */
        async save(call, nextSeat, finalAnswer) {
          signal?.throwIfAborted();
          if (slot.error !== undefined) return false;
          if (call.finishReason === 'error') {
            throw new Error(`agency(): seat "${call.agent}" failed: its call ended with the finish reason "error"`);
          }
          if (typeof call.output !== 'string') {
            throw new Error(`agency(): seat "${call.agent}" returned a non-text answer`);
          }
          const saved = savedCall(call);
          seats.push(saved);
          answer = finalAnswer;
          // Counted before the write: a store that refuses the save still leaves a seat that was paid for.
          unbilled.push(saved.usage);
          await writePass(nextSeat);
          return true;
        },
        /** A run ending with skips must resume at finalization even if the handler then throws. */
        async passed() {
          if (next !== null) await writePass(null);
        },
      };
    },
    /** A run that never saved a seat has no end to persist. */
    async end() {
      if (timestamp !== undefined) await write('__END__', null, { v: 1, ended: true });
    },
  };
}
