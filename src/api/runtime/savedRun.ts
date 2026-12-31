import type { Checkpoint, ICheckpointStore } from '../../orchestration/checkpoint/ICheckpointStore.js';
import { AGENCY_RUN, agencyRunOf } from '../../orchestration/checkpoint/agencyRun.js';
import { AgencyConfigError, type AgentCallRecord } from '../types.js';
import type { ApprovalSlot } from './approval-gate.js';

type Mode = 'generate' | 'stream';
type PassRecord = { mode: Mode; seats: AgentCallRecord[]; next: string | null };
type AgencyRunRecord = { v: 1 } & (PassRecord | { ended: true });

/** A private copy of the newest open checkpoint. @internal */
export type LoadedRun = Pick<Checkpoint, 'runId' | 'graphId' | 'timestamp'> & PassRecord & { prompt: string };

/** One pass over the roster. A validation retry starts a fresh pass of the same run. @internal */
export interface SavedPass {
  /** Where to continue, absent on the first call. */
  readonly restored?: { readonly runId: string; readonly seats: readonly AgentCallRecord[]; readonly next: string | null };
  /** Save a completed seat, or return false to settle a failed tool approval with its usage. */
  save(call: AgentCallRecord, next: string | null): Promise<boolean>;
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
  if (record?.v !== 1) throw unreadable;
  if (!latest && (await store.latest(runId))?.id !== checkpoint.id) {
    throw new AgencyConfigError(`agency(): checkpoint "${id}" is not the newest of run "${runId}"; resume the run by its id, or fork the checkpoint to run its later seats again`);
  }
  if ('ended' in record) {
    if (record.ended !== true) throw unreadable;
    throw new AgencyConfigError(`agency(): run "${runId}" has ended: its text was returned or refused. To ask again, fork the checkpoint before its last one and resume the fork`);
  }
  const { mode, seats, next } = record;
  if (typeof input !== 'string' || (mode !== 'generate' && mode !== 'stream') ||
      (next !== null && typeof next !== 'string') || !Array.isArray(seats) || !seats.length ||
      seats.some(s => typeof s?.agent !== 'string' || typeof s.output !== 'string' || !Array.isArray(s.toolCalls) ||
        s.toolCalls.some(tool => typeof tool?.name !== 'string'))) {
    throw unreadable;
  }
  return { runId, graphId, timestamp, prompt: input, mode, seats: seats.map(savedCall), next };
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
  return {
    ...jsonFields({ agent, input, output, durationMs, usage, provider, model, finishReason, fallback, guardrailResults, emergent }),
    toolCalls: call.toolCalls.map(({ name, args, result, error }) => jsonFields({ name, args, result, error })),
  };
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
    signal?.throwIfAborted();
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
    runId, restored, unbilled,
    /** Snapshot the pass separately from the strategy's mutable approval context. */
    pass(prompt: string): SavedPass {
      const seats = restored ? structuredClone(restored.seats) : [];
      let next = restored?.next ?? null;
      /** A pooled call masks the prompt and records, preserving the names used to find seats. */
      async function writePass(nextSeat: string | null) {
        const snapshot = { text: prompt, agentCalls: mask ? [...seats] : structuredClone(seats) };
        if (mask) {
          mask(snapshot);
          snapshot.agentCalls.forEach((call, i) => { call.agent = seats[i].agent; });
        }
        await write(seats[seats.length - 1].agent, snapshot.text, {
          v: 1, mode, seats: snapshot.agentCalls, next: nextSeat,
        });
        next = nextSeat;
      }
      return {
        restored,
        /** Keep a failed tool approval out of the snapshot while the caller bills the seat. */
        async save(call, nextSeat) {
          signal?.throwIfAborted();
          if (slot.error !== undefined) return false;
          if (call.finishReason === 'error') {
            throw new Error(`agency(): seat "${call.agent}" failed: its call ended with the finish reason "error"`);
          }
          const saved = savedCall(call);
          seats.push(saved);
          await writePass(nextSeat);
          unbilled.push(saved.usage);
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
