/**
 * @file gmiSession.ts
 * One agent session served by one GMI (`agent({ runtime: 'gmi' })`).
 *
 * The session store is the source of truth: before every turn the GMI's history
 * is replaced with the store's messages, and as the turn runs each finished
 * model step is written to the store through a turn writer; a turn that fails
 * after some steps keeps them, marked partial. A schema rejection discards
 * the turn. One turn runs at a time per session. Each model call is metered with the provider and model
 * that served it: a usage ledger row and a usage event for the process-wide
 * observer, as `generateText` and `streamText` meter a call.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { streamStop } from '../../utils/interruptibleStream.js';
import type { ZodType } from 'zod';
import type { ChatMessage } from '../../core/llm/providers/IProvider.js';
import {
  GMIInteractionType,
  GMIOutputChunkType,
  type GMIOutputChunk,
  type GMITurnInput,
  type IGMI,
  type StepFinishedChunkPayload,
  type ToolCallRequest,
  type ToolResultChunkPayload,
} from '../../cognition/substrate/IGMI.js';
import { addModelUsage, extractTextFromContent, type GenerateTextOptions, type GenerateTextResult, type MessageContent, type TokenUsage } from '../generateText.js';
import type { StreamTextResult } from '../streamText.js';
import { ObjectGenerationError } from '../generateObject.js';
import { GuardrailStopError } from '../errors.js';
import { lowerZodToJsonSchema } from '../../orchestration/compiler/SchemaLowering.js';
import { buildSchemaInstructionText, dropNullsForOptionalFields, parseJsonWithDistinctKeys } from './structuredReply.js';
import { validateAgentReply, validationRepairPrompt } from './agentResponseValidation.js';
import { fireLlmUsageObserver, type LlmUsageAccountResolver, type LlmUsageAccountSource, type LlmUsageEvent } from '../observers.js';
import type { SessionHistoryBuffer, SessionTurnWriter } from '../sessionHistory.js';
import type { SessionTranscriptMessage } from '../sessionTranscript.js';
import type { AgentMemoryProvider, AgentOptions, MemoryHookContext } from '../agent.js';
import { observationContext, recallBlockOf, recallForTurn } from './memoryProviderHooks.js';
import { shownMemoryRecallItems, type MemoryRecallItem } from './memoryDataBlock.js';
import type { AgentOSUsageLedgerOptions } from './usageLedger.js';
import type { LateAttemptUsage } from './completionGateway.js';
import { costOfUsageUSD, type SpendBudget } from './spendBudget.js';
import type { ApprovalGateFn } from './approval-gate.js';
import type { AgencyLaunchFrame, ToolCallHook } from './agencyLaunch/types.js';
import { gmiStepFinishReason, GmiTurnFolder, streamFromGmiTurn } from './gmiResults.js';
import { stepToTranscript, transcriptToConversation } from './gmiTranscript.js';
import { observeWithoutWaiting } from './memoryObserveFailures.js';
import { emptyMemoryWriteRecord, memoryWriteRecordOf, type MemoryShownItem, type MemoryWriteEntry, type MemoryWriteRecord } from './memoryWriteRecord.js';
import { beginTurnGuards, contentWithTurnText, type TurnGuards, type TurnPreflightSession } from './textGuardrails.js';
import { withPremiseTurnContext, type PremiseTurnContext } from './premiseTurnContext.js';
import type { GuardrailMemoryLookup, IGuardrailService } from '../../safety/guardrails/IGuardrailService.js';
import {
  computePreflightEvidenceDigest,
  isJsonResponseFormatOption,
} from '../../safety/guardrails/guardrailDispatcher.js';
import {
  mergePremiseGuardOutcome,
  type TurnPremiseGuardOutcome,
} from '../../safety/guardrails/builtin/PremiseContradictionGuardrail.js';
import type { RagRetrievedChunk } from '../../cognition/rag/IRetrievalAugmentor.js';
import { hostApplicationNote } from './applicationNote.js';
import type { SoulTurnMemory } from '../../cognition/substrate/soulTurnMemory.js';
import { createContentSafeConsole } from '../../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('gmi');

const MAX_GUARDRAIL_RECENT_HISTORY = 16;

/** Bounded tail of prior user/assistant transcript turns for output guardrail evidence. */
function recentHistoryOf(messages: readonly SessionTranscriptMessage[]): ReadonlyArray<{ role: string; content: string }> {
  const out: Array<{ role: string; content: string }> = [];
  for (const msg of messages) {
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    const text = typeof msg.content === 'string'
      ? msg.content
      : Array.isArray(msg.content)
        ? extractTextFromContent(msg.content as MessageContent)
        : '';
    if (text) out.push({ role: msg.role, content: text });
  }
  return out.length > MAX_GUARDRAIL_RECENT_HISTORY ? out.slice(-MAX_GUARDRAIL_RECENT_HISTORY) : out;
}

/** A signal's reason as an error, as streamText reports a stop: the reason itself when it is an Error. */
function abortReasonError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error(String(reason));
}

/**
 * `work`'s value, or a rejection with the signal's reason once `signal` aborts first: a turn that its session's
 * `close()` or its caller's signal stops while its memory provider recalls, or while a host's hook runs, ends then, and
 * the recall or the hook finishes on its own, its answer unread.
 */
export function untilStopped<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    // The work is still observed: a hook that stopped its own turn and then failed is not the turn's error, and its
    // rejection must not go unhandled.
    work.catch(() => undefined);
    return Promise.reject(abortReasonError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortReasonError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * `source`'s chunks, then `keep` called with its return value once it ends. A consumer that stops early stops
 * `source` too (`yield*` hands `return()` and `throw()` on), and `keep` is not called.
 */
async function* withReturn<T, R>(source: AsyncGenerator<T, R, undefined>, keep: (value: R) => void): AsyncGenerator<T, void, undefined> {
  keep(yield* source);
}

/** One turn driven in an async context: its lock, whether it holds the lock now, and the turn it runs inside. */
interface TurnScope {
  lock: TurnLock;
  holding: boolean;
  outer: TurnScope | undefined;
}

/** The turns whose code runs in the current async context: a hook or a tool of a turn reads its own. */
const turnScopes = new AsyncLocalStorage<TurnScope>();

/** Serialises turns: `acquire()` resolves with a release function once every earlier holder released. */
export class TurnLock {
  private tail: Promise<void> = Promise.resolve();

  acquire(): Promise<() => void> {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.tail;
    this.tail = previous.then(() => held);
    return previous.then(() => release);
  }

  /**
   * Whether the code calling it runs inside a turn that holds this lock now (a hook or a tool of that turn, or a turn
   * that turn started): a wait for the lock from there waits for a turn that is waiting for the caller.
   */
  heldByCaller(): boolean {
    for (let scope = turnScopes.getStore(); scope; scope = scope.outer) {
      if (scope.lock === this && scope.holding) return true;
    }
    return false;
  }
}

/** Runs `drive`, the code that drives one turn on `lock`, so the turn's own code can tell that it holds the lock. */
function drivingTurnOn<T>(lock: TurnLock, drive: () => T): T {
  return turnScopes.run({ lock, holding: false, outer: turnScopes.getStore() }, drive);
}

/** Checks the completed answer before the turn commits. A returned error can be repaired. */
interface GmiReplyValidation {
  maxRetries: number;
  check(folder: GmiTurnFolder): ObjectGenerationError | undefined;
}

/** What one turn asks for beyond its input. */
export interface GmiTurnOptions {
  /** Completion options for this turn (`metadata.options`): temperature, maxTokens, toolChoice, cacheDiagnostics, … */
  options?: Record<string, unknown>;
  /** Structured output: the gateway lowers it for each hop and suppresses tools. */
  responseSchema?: ZodType;
  schemaName?: string;
  /** How many repairs a structured send can request. Defaults to zero. */
  maxValidationRetries?: number;
  /** The prompt instruction for an agent-level schema, whose JSON is extracted after generation. */
  schemaInstruction?: string;
  /** The schema check and retry count for this turn. */
  validation?: GmiReplyValidation;
  /** Label of the turn's block in the session store. */
  blockLabel?: string;
  /** Stops the turn: the model call in progress is aborted, and the turn ends with the abort error. */
  abortSignal?: AbortSignal;
  /**
   * The caller's own signal among the turn's stops (`abortSignal` also carries a session's close()): a stream whose
   * caller's signal has already aborted starts no turn and ends at once with an error part that carries the signal's
   * reason, a send the signal stops rejects with that reason and a stream ends with it in its error part (on both, a
   * failure that came before the stop keeps its own error). The turn can be stopped until the GMI commits to its
   * after-turn work, including while the final generation hook runs.
   */
  callerSignal?: AbortSignal;
  /**
   * The turn's spend budget: the completion gateway checks it before each model call of the turn (a refusal ends the
   * turn), the GMI's provider manager before each metaprompt and self-reflection call, and the turn records each
   * finished step, each billed failed attempt and each late usage report into it.
   */
  budget?: SpendBudget;
  /** Names the account of the turn's usage events when its budget names none, in place of the agent's `accountIdOf`. */
  accountIdOf?: LlmUsageAccountResolver;
  /** The approval gate the turn's tool calls are asked (agency()'s, or the one a launch carries). */
  approvalGate?: ApprovalGateFn;
  /** A seat's tool names: the only tools the turn lists and runs. */
  toolNames?: ReadonlySet<string>;
  /** The launching turn's onBeforeToolExecution hooks, run before the agent's own. */
  toolHooks?: readonly ToolCallHook[];
  /**
   * A launched team's seat: the launch its team comes from, put in the turn's `metadata.agencyLaunch`. The GMI hands
   * each tool call of the turn a frozen copy, and a launch from that call nests under it.
   */
  launchFrame?: AgencyLaunchFrame;
  /**
   * The call's own guards, run after the agent's ({@link GmiSessionDeps.guardServices}), each set a run of its own.
   * - Input: judged once the turn holds the session's lock, before its GMI is built or any model call is made. A stop
   *   rejects the turn with the `GuardrailStopError` and nothing is sent, kept or filed; a replacement is the turn's
   *   reply, with no model call and no history; a rewritten text is what the model, the history, the memory
   *   provider's recall and `observe` get.
   * - Tool calls: each call is judged before any hook; a refused call is not run and the model is told so.
   * - Output: each step's text is judged when the step ends, before the turn commits: a stop rejects the turn and
   *   nothing of it is kept or filed; a rewritten text is what the caller, the history and memory get. With an
   *   enforced output stage the step's text is held until then.
   *
   * The caller has checked the option with `assertTurnGuards`. The report goes on the result as `guardReport`.
   */
  guards?: GenerateTextOptions['guards'];
  /**
   * The host's note for this turn (`SessionSendOptions.applicationNote`), put in the turn's `metadata.applicationNote`
   * trimmed: the GMI sends it in the application note of each request of the turn, each step of its tool loop and each
   * fallback hop, and keeps it nowhere. A blank note is not put there, so the turn sends what a turn without one sends.
   */
  applicationNote?: string;
  /**
   * The time the turn's words were said (`SessionSendOptions.at`), checked by the session, put in the turn's
   * `metadata.turnTime`: the GMI's cognitive memory files the turn's two sides and recalls at it. Unset, the turn runs
   * now, and the metadata holds no `turnTime`.
   */
  at?: number;
}

/** What the GMI's hooks need to know about the turn about to run. */
export interface GmiTurnContext {
  /** The turn's text input, for `onBeforeGeneration`'s `prompt` (undefined for multimodal input). */
  prompt: string | undefined;
  /**
   * The `memoryProvider.getContext` recall for this turn, rendered as a data block: inserted as a user-role message
   * before the turn's user message on every model call.
   */
  memoryContext: string | undefined;
  /** The messages of each model attempt after the host's hook, for the provider recall receipt. */
  onRecallPrompt?: (messages: readonly ChatMessage[]) => void;
  /** Called before every model call of the turn with the provider and model its hop was routed to. */
  onModelCall?: (route: { providerId: string; modelId: string }) => void;
  /** True for a structured send: its model calls go without tools. */
  structured?: boolean;
  /** The prompt instruction for the agent's response schema. */
  schemaInstruction?: string;
  /**
   * Receives the usage a provider reports for one of the turn's model calls
   * after the turn stopped it (the completion gateway's `onLateUsage`); it
   * arrives once the turn has ended.
   */
  onLateUsage?: (report: LateAttemptUsage) => void;
  /** The turn's spend budget ({@link GmiTurnOptions.budget}), for the GMI's gateway and provider manager. */
  budget?: SpendBudget;
  /** The turn's approval gate ({@link GmiTurnOptions.approvalGate}). */
  approvalGate?: ApprovalGateFn;
  /** A seat's tool names ({@link GmiTurnOptions.toolNames}). */
  toolNames?: ReadonlySet<string>;
  /** The carried hooks ({@link GmiTurnOptions.toolHooks}). */
  toolHooks?: readonly ToolCallHook[];
  /** The explicit user id the session named; undefined when it named none. */
  providerUserId?: string;
  /** The turn sends no end-user id to its provider ({@link GmiSessionDeps.withholdUserId}). */
  withholdUserId?: boolean;
  /** The turn's stop ({@link GmiTurnOptions.abortSignal}): every tool call of the turn carries it. */
  abortSignal?: AbortSignal;
  /** The tool-call stage of the turn's guards: asked about each call before any hook; a refusal is the call's result. */
  judgeToolCall?: TurnGuards['judgeToolCall'];
}

/** The GMI that serves one turn. */
export interface GmiForTurn {
  gmi: IGMI;
  /** Hands the turn's prompt and memory context to the GMI's hooks; called after the turn holds the lock, before it runs. */
  prepare?(context: GmiTurnContext): void;
  /** Releases a GMI made for this turn alone; called once the turn has ended. */
  release?(): Promise<void>;
  /**
   * The ids the turn's cognitive memory files and recalls under, when the session learns them only as it serves the
   * turn (a gmi() session id's generation, which `memory.store` holds); in place of {@link GmiSessionDeps.memoryScope}.
   */
  memoryScope?: { userId?: string; sessionId: string };
}

/** What a session hands the turn runner. */
export interface GmiSessionDeps {
  sessionId: string;
  opts: AgentOptions;
  /**
   * The agent's own guards (the guardrails its extension packs registered), resolved before the turn's input stage:
   * they judge every turn at each stage they implement, before the call's own `guards`. A load that fails rejects the
   * turn, so no turn runs without the agent's guards. Unset or empty: the agent has none.
   */
  guardServices?(): Promise<readonly IGuardrailService[]>;
  /** The GMI that serves the next turn: the session's own, or one made for the turn when the session keeps no history. */
  gmiFor(): Promise<GmiForTurn>;
  /**
   * Runs once the turn holds the session's lock and before it reads the session's messages: a souled agent's check of
   * the session's person, which empties the session first when that person was forgotten in another process. A stop of
   * the turn ends the wait for it (`signal`), and a failure ends the turn before any model call.
   */
  beforeTurn?(signal?: AbortSignal): Promise<void>;
  /** The user the GMI runs the turn as: tools and the user context see it, and it scopes cognitive memory unless `memoryScope` names another. */
  userId: string;
  /**
   * The ids the turn's cognitive memory files and recalls under, in place of
   * `userId` and `sessionId` (`GMITurnInput.metadata.memoryScope`): a session
   * id opened again after close() keeps its id for tools, and its memory gets
   * a scope of its own. Unset, memory uses `userId` and `sessionId`.
   */
  memoryScope?: { userId?: string; sessionId: string };
  /**
   * The end-user id the turn's model calls send to the provider (OpenAI's `user`
   * / `safety_identifier`): a user id the caller passed, never a session or call
   * id. Unset, they send none, as agent() sends none; with {@link withholdUserId}
   * they send none either, and tools still learn it.
   */
  providerUserId?: string;
  /**
   * True when no request of the turn carries {@link providerUserId}: neither the provider's end-user field nor the name
   * a user message is sent under (`GMITurnInput.metadata.withholdUserId`). Tools still learn the user, with the rule. A
   * souled agent sets it unless its host opts in, and so does the seat of a team such an agent's turn launched.
   */
  withholdUserId?: boolean;
  /**
   * A souled agent's view of its memory rules for this turn (`GMITurnInput.metadata.soulMemory`): the key the
   * person's memory is kept under and the turn's answer, which the GMI asks for once before it reads the person.
   * Unset on every other agent and on a seat's turn.
   */
  soulMemory?: SoulTurnMemory;
  /** False when cognitive memory supplies the memory context, and on a seat session: `memoryProvider.getContext` is then skipped. */
  useMemoryProviderContext: boolean;
  /**
   * The `tokenBudget` handed to `memoryProvider.getContext`: `memory.recall.budget.totalTokens` on an agent whose
   * cognitive memory is off, when `memoryProviderOptions.tokenBudget` is unset. Undefined keeps
   * `memoryProviderOptions.tokenBudget`, else `DEFAULT_MEMORY_TOKEN_BUDGET`.
   */
  providerTokenBudget?: number;
  /** `memory.recall.maxTraces`: handed to `memoryProvider.getContext` and the cap on the records its block carries. */
  providerMaxTraces?: number;
  /** True for a GMI session with the host's `'metadata+text'` capture level. */
  captureMemoryText?: boolean;
  /** False on a seat session: the turn calls no `memoryProvider.observe`, which would file a team turn's text in the agent's long-term store. Default true. */
  observeMemoryProvider?: boolean;
  /**
   * True on a session turn of a souled agent whose cognitive memory is the soul's mind: the GMI files the turn, once,
   * through the turn's view of the soul ({@link soulMemory}), so the turn calls no `memoryProvider.observe`; the
   * turn's write record is the one the GMI's output carries, or `no_subject` for each side with text when the turn has
   * no view. The filings wait until the session keeps the turn, so a turn it does not keep (a reply it refuses, a stop
   * before the commit point, a failure) files neither side, as such a turn is not observed, and the reply is filed
   * as the session keeps it (an `onAfterGeneration` hook's replacement), as an observed reply is. The turn's tools are
   * still told its memory subject, which {@link observeMemoryProvider} `false` would take from them.
   */
  mindFilesTurn?: boolean;
  /** Who the turn's memory hooks are told it serves. */
  memoryHook: MemoryHookContext;
  /** The session store, or null when the turn keeps no history. */
  history: SessionHistoryBuffer | null;
  /** Usage ledger options for this turn's events (session id and source included). */
  ledger?: AgentOSUsageLedgerOptions;
  /**
   * Receives the turn's usage once it ends, failed or not, and again any usage
   * a provider reports for a call of the turn after the turn stopped it.
   */
  onUsage(usage: TokenUsage): void;
  lock: TurnLock;
}

/**
 * `memoryProvider.observe` for one side of a finished turn. It is called on the
 * provider, as `agent()` calls it, because a provider built from a class reads
 * `this`; and it is never the turn's error: the turn has been answered and
 * stored, and a memory store that fails to record it does not undo that. The
 * failure is logged sparsely (`observeWithoutWaiting`).
 *
 * @returns What became of the side's write, once the provider answers; the promise never rejects.
 */
function observeTurn(provider: AgentMemoryProvider, role: 'user' | 'assistant', text: string, context: MemoryHookContext): Promise<MemoryWriteEntry | undefined> {
  return observeWithoutWaiting(provider, role, text, context);
}

/**
 * Whether a turn's result carries `memoryWrite`: a session turn (not a one-shot call, not a seat's) of an agent whose
 * memory provider observes its turns.
 */
function carriesWriteRecord(deps: GmiSessionDeps): boolean {
  if (deps.memoryHook.call !== 'session') return false;
  return deps.mindFilesTurn === true || (deps.observeMemoryProvider !== false && Boolean(deps.opts.memoryProvider?.observe));
}

/** The record of a turn the soul's mind could file under no key: `no_subject` for each side that had text. */
function noSubjectRecord(userText: string, reply: string): Promise<MemoryWriteRecord> {
  const sides: MemoryWriteEntry[] = [];
  if (userText) sides.push({ role: 'user', outcome: 'skipped', reason: 'no_subject' });
  if (reply) sides.push({ role: 'assistant', outcome: 'skipped', reason: 'no_subject' });
  return Promise.resolve({ entries: sides });
}

/**
 * The entry of a side of a turn its session did not keep: its filing was stopped before it reached the soul's gate,
 * so it is `failed` under the name of an abort. No result carries it: such a turn has no write record.
 */
const notKeptEntry = (role: 'user' | 'assistant'): MemoryWriteEntry => ({ role, outcome: 'failed', errorName: 'AbortError' });

/**
 * The entry of a reply the session keeps empty (an `onAfterGeneration` hook replaced it with ''): nothing of it is
 * filed. The turn's record leaves it out ({@link withoutReplyEntry}), as it has no entry for an empty reply.
 */
const emptiedReplyEntry: MemoryWriteEntry = { role: 'assistant', outcome: 'skipped', reason: 'screened' };

/** The session's verdict on a turn the soul's mind files: not kept, or kept with its reply as the GMI wrote it and as the session keeps it. */
type FilingVerdict = { kept: false } | { kept: true; gmiReply: string; reply: string };

/**
 * A souled turn's view as its GMI gets it on a turn the soul's mind files ({@link GmiSessionDeps.mindFilesTurn}):
 * `view`, with its filings held until the session says whether it keeps the turn. The GMI starts the turn's filings
 * as it ends the turn, which is before the session has checked the reply (a structured send whose answer does not
 * parse is refused then). A turn the session keeps
 * files through `view`, the filings reaching it in the order the GMI started them; a turn it does not keep files
 * neither side, and `view` is never asked ({@link notKeptEntry}). The turn's reply is filed as the session keeps it:
 * the GMI hands its memory the reply as it wrote it, and an `onAfterGeneration` hook may have replaced it since; a
 * reply the session keeps empty files nothing ({@link emptiedReplyEntry}).
 *
 * @param view - The turn's view of the soul, as the souled agent built it.
 * @returns The view to hand the GMI, and `keep`, which the turn calls once with the session's verdict; later calls
 *   change nothing.
 */
function filingOnceKept(view: SoulTurnMemory): { view: SoulTurnMemory; keep: (verdict: FilingVerdict) => void } {
  let keep!: (verdict: FilingVerdict) => void;
  const verdict = new Promise<FilingVerdict>((resolve) => {
    keep = resolve;
  });
  // The turn's reply is the first side the GMI files as the agent's with the text it wrote: an imprint is another.
  let replyFiled = false;
  return {
    view: {
      ...(view.scope ? { scope: view.scope } : {}),
      keptReply: true,
      begin: (manager, stop) => view.begin(manager, stop),
      file: async (role, content, write, undo, prepare) => {
        const said = await verdict;
        if (!said.kept) return notKeptEntry(role);
        if (role === 'assistant' && !replyFiled && content === said.gmiReply) {
          replyFiled = true;
          return said.reply ? view.file(role, said.reply, write, undo, prepare) : emptiedReplyEntry;
        }
        return view.file(role, content, write, undo, prepare);
      },
    },
    keep,
  };
}

/** The write record of a kept turn whose reply the session keeps empty: no entry for the reply, as an empty reply has none. */
async function withoutReplyEntry(record: Promise<MemoryWriteRecord>): Promise<MemoryWriteRecord> {
  const written = await record;
  return { ...written, entries: written.entries.filter((entry) => entry.role !== 'assistant') };
}

/**
 * Charges one model call of the turn to the turn's budget: the provider's reported cost, or its token counts at the
 * model's price (`costOfUsageUSD`), and its tokens. Nothing without a budget or a usage report.
 */
function chargeBudget(budget: SpendBudget | undefined, providerId: string | undefined, modelId: string | undefined, report: unknown, what: string): void {
  if (!budget || !report) return;
  const usage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  addModelUsage(usage, report);
  const tokens = usage.totalTokens > 0 ? usage.totalTokens : usage.promptTokens + usage.completionTokens;
  const cost = providerId && modelId ? costOfUsageUSD(providerId, modelId, usage) : usage.costUSD;
  budget.record(cost, tokens, what);
}

/**
 * The usage event surface a turn reports under: `generateText` for a turn
 * folded into a result (`send`, `generate`), `streamText` for a streamed one,
 * the surfaces the same calls report under through `agent()`.
 */
export type GmiTurnSurface = Extract<LlmUsageEvent['surface'], 'generateText' | 'streamText'>;

/** One model call of a turn that was billed or finished. */
interface MeteredCall {
  providerId: string | undefined;
  modelId: string | undefined;
  /** The provider's usage report for the call, if it gave one. */
  usage: unknown;
  /** The gateway hop that served the call; 0 or undefined for the primary. */
  hop: number | undefined;
  finishReason: GenerateTextResult['finishReason'];
  /** The model declined the request with a refusal message. */
  refused?: true;
  /** When the call started, in epoch milliseconds. */
  startedAt: number;
}

/**
 * Meters one model call of a turn where `generateText` and `streamText` meter
 * theirs: a usage event for the process-wide observer (`setGlobalLlmObserver`),
 * fired at once, and a usage ledger row. A turn's calls are metered one by
 * one, each with the provider and model that served it, so a turn that moved
 * to a fallback hop or ran a tool loop reports every request it was billed for.
 *
 * @param account - Where the usage event reads its account.
 * @returns A promise that settles once the ledger row is written, or was not:
 *   a ledger failure is never the caller's error, so it never rejects.
 */
function meterCall(ledger: AgentOSUsageLedgerOptions | undefined, surface: GmiTurnSurface, call: MeteredCall, account: LlmUsageAccountSource): Promise<void> {
  const usage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  addModelUsage(usage, call.usage);
  fireLlmUsageObserver({
    provider: call.providerId ?? '',
    model: call.modelId ?? '',
    usage: { ...usage },
    ...(call.hop ? { fallbackDepth: call.hop } : {}),
    finishReason: call.finishReason,
    ...(call.refused ? { refused: true as const } : {}),
    surface,
    durationMs: Date.now() - call.startedAt,
  }, account);
  // Imported on use, as agent() imports it: the ledger reads and writes files.
  return import('./usageLedger.js')
    .then(({ recordAgentOSUsage }) => recordAgentOSUsage({ providerId: call.providerId, modelId: call.modelId, usage, options: ledger }))
    .then(
      () => undefined,
      () => undefined,
    );
}

/**
 * `onAfterGeneration` for one finished step: a returned text replaces the step's text in the result and in the store.
 * A stop of the turn (`stop`: the caller's signal or the session's `close()`) ends the wait for the hook, so a hook that
 * never answers does not hold the session; the turn then ends with the stop's reason, after its loop.
 */
async function afterGeneration(
  opts: AgentOptions,
  folder: GmiTurnFolder,
  step: StepFinishedChunkPayload,
  calls: ToolCallRequest[],
  stop: AbortSignal | undefined,
): Promise<void> {
  if (!opts.onAfterGeneration) return;
  const usage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  addModelUsage(usage, step.usage);
  try {
    const modified = await untilStopped(
      Promise.resolve(
        opts.onAfterGeneration({
          text: folder.stepText(step),
          toolCalls: calls.map((call) => ({ name: call.name, args: call.arguments })),
          usage,
          step: step.stepIndex,
          ...(step.cacheDiagnostics !== undefined ? { cacheDiagnostics: step.cacheDiagnostics as GenerateTextResult['cacheDiagnostics'] } : {}),
        }),
      ),
      stop,
    );
    // A schema answer stays the JSON the schema validated.
    if (modified && typeof modified.text === 'string' && step.structuredOutput === undefined) {
      folder.overrideStepText(step.stepIndex, modified.text);
    }
  } catch (hookError) {
    // A stop is not the hook's error: the turn ends with it after its loop.
    if (stop?.aborted) return;
    console.warn('[agentos] onAfterGeneration hook error:', hookError);
  }
}

/**
 * Runs one GMI turn and yields its chunks, pushing each into `folder`, writing
 * each finished step to the session store and metering each model call (a
 * usage ledger row and a usage observer event). The caller folds the chunks
 * (send) or streams them (stream).
 *
 * The turn reads the store's epoch and messages the moment it holds the lock,
 * before it waits for its GMI or its memory context, so a clear or reseed during
 * those waits makes the turn's writes no-ops, as an in-flight legacy send's are.
 *
 * @param surface - The surface the turn's usage events name: `generateText`
 *   for a folded turn (the default), `streamText` for a streamed one.
 * @returns The messages the turn added to the store (or would have, with no history).
 */
export async function* runGmiTurn(
  deps: GmiSessionDeps,
  given: MessageContent,
  turn: GmiTurnOptions,
  folder: GmiTurnFolder,
  surface: GmiTurnSurface = 'generateText',
): AsyncGenerator<GMIOutputChunk, SessionTranscriptMessage[], undefined> {
  const release = await deps.lock.acquire();
  // The turn's driver marked its context (drivingTurnOn): from here to the release, the turn holds the lock.
  const scope = turnScopes.getStore();
  const holds = scope?.lock === deps.lock ? scope : undefined;
  if (holds) holds.holding = true;
  const recorded: SessionTranscriptMessage[] = [];
  let writer: SessionTurnWriter | undefined;
  let ended = false;
  let releaseGmi: (() => Promise<void>) | undefined;
  // On a turn the soul's mind files: tells the filings its GMI started whether the session kept the turn, and its reply.
  let keepFilings: ((verdict: FilingVerdict) => void) | undefined;
  // The turn's usage ledger writes, awaited before the turn ends.
  const ledgerWrites: Array<Promise<void>> = [];
  // Hoisted so `finally` can abort/drain detached Stage-A/Stage-B verifier work before releasing `TurnLock`.
  let guards: TurnGuards | undefined;
  const validation = turn.validation;
  let repairsLeft = validation?.maxRetries ?? 0;
  let validationFailure: { error: unknown } | undefined;
  // True once an output guard stopped the turn: nothing of the turn is kept.
  let guardStopped = false;
  // The input as the turn sends it: the caller's, or the text an input guard rewrote it to.
  let input = given;
  let userMessage: SessionTranscriptMessage = { role: 'user', content: input };
  // False until a step is kept with the turn's user message in front of it.
  let userMessageKept = false;
  let pending: { step: StepFinishedChunkPayload; calls: ToolCallRequest[]; results: ToolResultChunkPayload[] } | undefined;
  // Writes the last finished step once its tool results are in. The turn's user
  // message goes with the first step the store keeps: when the store refuses a
  // step (a tool call left unanswered, two calls under one id), the message
  // waits for the next one, so no later step is stored without the message it
  // answers.
  const flush = (): void => {
    if (!pending) return;
    const messages = stepToTranscript({
      step: pending.step,
      calls: pending.calls,
      results: pending.results,
      userMessage: userMessageKept ? undefined : userMessage,
      textOverride: folder.stepText(pending.step),
    });
    if (!writer || writer.appendStep(messages)) {
      recorded.push(...messages);
      userMessageKept = true;
    }
    pending = undefined;
  };

  try {
    // A souled agent's check of the session's person, before anything the session holds is read.
    await deps.beforeTurn?.(turn.abortSignal);
    // What the turn starts from, read together before any wait.
    const epochAtStart = deps.history?.epoch();
    const priorMessages = deps.history?.messages() ?? [];
    const recentHistory = recentHistoryOf(priorMessages);

    // The turn's guards: the agent's own, from its extension packs, then the call's. Each set is a run of its own.
    if (deps.guardServices || turn.guards) {
      // A turn stopped while it waited for the lock ends here: its input reaches no guard.
      turn.abortSignal?.throwIfAborted();
      const agentServices = deps.guardServices ? await untilStopped(deps.guardServices(), turn.abortSignal) : [];
      const sets: Array<NonNullable<GenerateTextOptions['guards']>> = [];
      if (agentServices.length > 0) sets.push({ services: [...agentServices], context: { userId: deps.userId, sessionId: deps.sessionId } });
      if (turn.guards) sets.push(turn.guards);
      if (sets.length > 0) guards = beginTurnGuards(sets);
    }
    if (guards) {
      turn.abortSignal?.throwIfAborted();
      // The input stage, before the GMI is built and before any model call. A stop of the turn meanwhile ends it there,
      // so a guard that never answers holds neither the session's lock nor its close().
      const judged = await untilStopped(guards.judgeInput(input), turn.abortSignal);
      folder.guarded(judged.report);
      // A stop while the guards judged (the caller's signal, a session's close()) ends the turn before anything else.
      turn.abortSignal?.throwIfAborted();
      if (judged.kind === 'stopped') throw judged.error;
      if (judged.kind === 'replaced') {
        // No model call and no history: the replacement is the reply, and nothing of the turn is kept or observed.
        folder.guarded(judged.report, judged.text);
        ended = true;
        const invalid = validation?.check(folder);
        if (invalid) throw invalid;
        yield { type: GMIOutputChunkType.TEXT_DELTA, content: judged.text, interactionId: `turn-${randomUUID()}`, timestamp: new Date() };
        return recorded;
      }
      if (judged.text !== undefined) {
        input = contentWithTurnText(input, judged.text);
        userMessage = { role: 'user', content: input };
      }
    }
    const userText = typeof input === 'string' ? input : extractTextFromContent(input);
    const turnJudgesOutput = guards ? (guards.judgesOutputFor ? guards.judgesOutputFor(userText) : guards.judgesOutput) : false;
    const turnHoldsOutput = guards ? (guards.holdsOutputFor ? guards.holdsOutputFor(userText) : guards.holdsOutput) : false;

    const served = await deps.gmiFor();
    releaseGmi = served.release;
    const gmi = served.gmi;
    const memoryScope = served.memoryScope ?? deps.memoryScope;
    gmi.replaceHistory?.(transcriptToConversation(priorMessages));
    // One recall for the turn, within its timeout; a failure or a timeout is a memory.hook_failed line. A stop of the
    // turn meanwhile ends it there.
    const recallProvider = deps.opts.memoryProvider;
    let recalled: Awaited<ReturnType<typeof recallForTurn>> = null;
    const recallOptions = {
      ...deps.opts.memoryProviderOptions,
      ...(deps.providerTokenBudget !== undefined ? { tokenBudget: deps.providerTokenBudget } : {}),
      ...(deps.providerMaxTraces !== undefined ? { maxTraces: deps.providerMaxTraces } : {}),
    };
    if (deps.useMemoryProviderContext && recallProvider) {
      recalled = await untilStopped(recallForTurn(recallProvider, { userText, context: deps.memoryHook }, recallOptions), turn.abortSignal);
    }
    // The block held to the budget, counted on the block as sent; `items` are the ones it carries.
    const fittedRecall = recallBlockOf(recalled, recallOptions);
    const items = fittedRecall.items;
    const memoryContext = fittedRecall.block;
    // A fallback hop replaces the failed hop's items. Each finished step keeps the items its serving hop was sent.
    let providerShownInStep: MemoryRecallItem[] = [];
    const providerShownInTurn = new Set<MemoryRecallItem>();
    // When the model call in progress started: the turn's start, the end of the
    // tool round before it, or the failure of the attempt it replaces.
    let callStartedAt = Date.now();
    // Where the turn's usage events read their account.
    const usageAccount: LlmUsageAccountSource = { budget: turn.budget, accountIdOf: turn.accountIdOf ?? deps.opts.accountIdOf };
    served.prepare?.({
      prompt: typeof input === 'string' ? input : undefined,
      memoryContext,
      ...(deps.captureMemoryText && memoryContext
        ? { onRecallPrompt: (messages: readonly ChatMessage[]) => { providerShownInStep = shownMemoryRecallItems(items, messages); } }
        : {}),
      onModelCall: ({ providerId, modelId }) => folder.route(providerId, modelId),
      structured: turn.responseSchema !== undefined,
      schemaInstruction: turn.schemaInstruction,
      budget: turn.budget,
      approvalGate: turn.approvalGate,
      toolNames: turn.toolNames,
      toolHooks: turn.toolHooks,
      providerUserId: deps.providerUserId,
      ...(deps.withholdUserId ? { withholdUserId: true } : {}),
      abortSignal: turn.abortSignal,
      ...(guards?.judgesToolCalls ? { judgeToolCall: guards.judgeToolCall } : {}),
      // The bill a provider reports for a call this turn stopped (close() during
      // the call) arrives after the turn has ended: it is metered, counted and
      // charged to the turn's budget as a failed attempt's, as a billed failure
      // during the turn is.
      onLateUsage: (report) => {
        void meterCall(deps.ledger, surface, {
          providerId: report.providerId,
          modelId: report.modelId,
          usage: report.usage,
          hop: report.hop,
          finishReason: 'error',
          startedAt: callStartedAt,
        }, usageAccount);
        const usage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
        addModelUsage(usage, report.usage);
        deps.onUsage(usage);
        chargeBudget(turn.budget, report.providerId, report.modelId, report.usage, 'gmi.step');
      },
    });
    writer = deps.history?.beginTurn(turn.blockLabel, epochAtStart);

    // The mind's filings of the turn wait for the session to keep it, so a reply the session refuses files neither side.
    const heldSoul = deps.mindFilesTurn && deps.soulMemory ? filingOnceKept(deps.soulMemory) : undefined;
    keepFilings = heldSoul?.keep;
    const turnSoul = heldSoul?.view ?? deps.soulMemory;
    // The host's note as the GMI sends it: trimmed, and none when blank.
    const applicationNote = hostApplicationNote(turn.applicationNote);
    const personaDefaultOptions = gmi.getPersona?.()?.defaultModelCompletionOptions as
      | { responseFormat?: unknown; customModelParams?: Record<string, unknown> }
      | undefined;
    const turnCustomParams =
      turn.options?.customModelParams && typeof turn.options.customModelParams === 'object'
        ? (turn.options.customModelParams as Record<string, unknown>)
        : undefined;
    const personaCustomParams =
      personaDefaultOptions?.customModelParams && typeof personaDefaultOptions.customModelParams === 'object'
        ? personaDefaultOptions.customModelParams
        : undefined;
    const initialCustomResponseFormat =
      turnCustomParams && 'response_format' in turnCustomParams
        ? turnCustomParams.response_format
        : personaCustomParams && 'response_format' in personaCustomParams
          ? personaCustomParams.response_format
          : undefined;
    const initialResponseFormat =
      initialCustomResponseFormat !== undefined
        ? initialCustomResponseFormat
        : turn.options && 'responseFormat' in turn.options
          ? turn.options.responseFormat
          : personaDefaultOptions?.responseFormat;
    const hasJsonResponseFormat = isJsonResponseFormatOption(initialResponseFormat);
    const hasTurnSchema = turn.responseSchema !== undefined || turn.schemaInstruction !== undefined;
    let stepJsonResponseFormat = hasJsonResponseFormat;
    const isCurrentStepStructured = (): boolean => hasTurnSchema || stepJsonResponseFormat;

    type StepMicroBufferState =
      | 'PreflightPending'
      | 'MicroBuffering'
      | 'Passthrough'
      | 'OverflowFlushed'
      | 'HoldingForFinal';
    let stepBufferState: StepMicroBufferState = 'PreflightPending';
    let stepFirstDeltaAt: number | undefined;
    let stepAlreadyStreamed = false;
    let stepMicroBufferExceeded = false;

    const resetStepBufferState = (): void => {
      stepBufferState = 'PreflightPending';
      stepFirstDeltaAt = undefined;
      stepAlreadyStreamed = false;
      stepMicroBufferExceeded = false;
      stepJsonResponseFormat = hasJsonResponseFormat;
    };

    let activePreflight:
      | {
          memoryDigest: string;
          structured: boolean;
          session: TurnPreflightSession;
          ragSources?: RagRetrievedChunk[];
          lookupMemory?: GuardrailMemoryLookup;
        }
      | undefined;
    let turnPremiseGuardOutcome: TurnPremiseGuardOutcome | undefined;

    const startOrReuseTurnPreflight = (info: {
      memoryContext?: string;
      ragSources?: RagRetrievedChunk[];
      responseFormat?: unknown;
      providerId?: string;
      modelId?: string;
      lookupMemory?: GuardrailMemoryLookup;
    }): void => {
      if (!turnJudgesOutput || !guards?.startPreflight) return;
      const combinedMemory =
        [info.memoryContext, memoryContext]
          .filter((part): part is string => typeof part === 'string' && part.length > 0)
          .join('\n\n') || undefined;
      const digest = computePreflightEvidenceDigest(combinedMemory, info.ragSources, recentHistory);
      const stepStructured = isCurrentStepStructured();
      if (
        activePreflight &&
        activePreflight.memoryDigest === digest &&
        activePreflight.structured === stepStructured
      ) {
        if (info.lookupMemory && !activePreflight.lookupMemory) {
          activePreflight.lookupMemory = info.lookupMemory;
        }
        return;
      }
      const earlyTurnCtx: PremiseTurnContext = {
        ...(turn.budget ? { budget: turn.budget } : {}),
        ...(deps.ledger ? { usageLedger: deps.ledger } : {}),
        ...(usageAccount.accountIdOf ? { accountIdOf: usageAccount.accountIdOf } : {}),
        onUsage: deps.onUsage,
        ...(info.providerId ? { providerId: info.providerId } : {}),
        ...(info.modelId ? { modelId: info.modelId } : {}),
      };
      const session = withPremiseTurnContext(earlyTurnCtx, () =>
        guards!.startPreflight!({
          userMessage: userText,
          ...(combinedMemory ? { memoryContext: combinedMemory } : {}),
          ...(info.ragSources && info.ragSources.length > 0 ? { ragSources: info.ragSources } : {}),
          ...(recentHistory.length > 0 ? { recentHistory } : {}),
          ...(stepStructured ? { structured: true } : {}),
          ...(info.lookupMemory ? { lookupMemory: info.lookupMemory } : {}),
          ...(turn.abortSignal ? { abortSignal: turn.abortSignal } : {}),
        }),
      );
      activePreflight = {
        memoryDigest: digest,
        structured: stepStructured,
        session,
        ...(info.ragSources && info.ragSources.length > 0 ? { ragSources: info.ragSources } : {}),
        ...(info.lookupMemory ? { lookupMemory: info.lookupMemory } : {}),
      };
    };

    const turnInput: GMITurnInput = {
      interactionId: `turn-${randomUUID()}`,
      userId: deps.userId,
      sessionId: deps.sessionId,
      // The turn's tools are told the subject its memory is keyed by; a seat session is told none.
      ...(deps.observeMemoryProvider === false ? {} : { userContextOverride: { memorySubject: deps.memoryHook.subject } }),
      type: typeof input === 'string' ? GMIInteractionType.TEXT : GMIInteractionType.MULTIMODAL_CONTENT,
      content: input as GMITurnInput['content'],
      metadata: {
        onTurnCommitted: () => folder.markCommitted(),
        ...(turnJudgesOutput
          ? {
              onMemoryContextReady: (info) => {
                if ('responseFormat' in info) {
                  stepJsonResponseFormat = isJsonResponseFormatOption(info.responseFormat);
                  if (
                    stepJsonResponseFormat &&
                    (stepBufferState === 'PreflightPending' || stepBufferState === 'MicroBuffering')
                  ) {
                    stepBufferState = 'HoldingForFinal';
                  }
                }
                if (guards?.startPreflight) {
                  startOrReuseTurnPreflight(info);
                }
              },
            }
          : {}),
        onTurnReply: validation || guards?.judgesOutput || Boolean(deps.opts.onAfterGeneration) ? (canRepair) => {
          // With no validation, the reply is accepted as the session keeps the last step's text: an output guard's
          // rewrite of it (or the host hook's replacement the guards judged) is what the GMI's own history and memory get.
          if (!validation) {
            const last = folder.steps.at(-1);
            return {
              kind: 'accepted',
              text: last ? folder.stepText(last) : '',
              ...(turnPremiseGuardOutcome ? { premiseGuardOutcome: turnPremiseGuardOutcome } : {}),
            };
          }
          try {
            const invalid = validation.check(folder);
            if (!invalid) {
              return {
                kind: 'accepted',
                text: folder.replyText(),
                ...(turnPremiseGuardOutcome ? { premiseGuardOutcome: turnPremiseGuardOutcome } : {}),
              };
            }
            if (!canRepair || repairsLeft === 0) throw invalid;
            repairsLeft -= 1;
            const last = folder.steps.at(-1);
            const text = last ? folder.stepText(last) : folder.text();
            if (pending?.calls.length) flush();
            pending = undefined;
            folder.startRepair();
            // Reset assistant quarantine for the fresh schema repair attempt while preserving `quarantineUser`.
            if (turnPremiseGuardOutcome) {
              turnPremiseGuardOutcome = { ...turnPremiseGuardOutcome, quarantineAssistant: false };
            }
            return { kind: 'repair', text, prompt: validationRepairPrompt(invalid) };
          } catch (error) {
            validationFailure = { error };
            folder.fail(error);
            return { kind: 'rejected' };
          }
        } : undefined,
        providerUserId: deps.withholdUserId ? null : (deps.providerUserId ?? null),
        ...(deps.withholdUserId ? { withholdUserId: true } : {}),
        ...(deps.providerUserId === undefined ? { noTurnUser: true } : {}),
        ...(memoryScope ? { memoryScope } : {}),
        ...(turnSoul ? { soulMemory: turnSoul } : {}),
        ...(deps.memoryHook ? { turnMemoryContext: deps.memoryHook } : {}),
        ...(turn.launchFrame ? { agencyLaunch: turn.launchFrame } : {}),
        ...(applicationNote ? { applicationNote } : {}),
        // The turn's own time, which the GMI's cognitive memory files and recalls at.
        ...(turn.at !== undefined ? { turnTime: turn.at } : {}),
        options: {
          ...(turn.options ?? {}),
          ...(turn.responseSchema ? { responseSchema: turn.responseSchema, schemaName: turn.schemaName ?? 'response' } : {}),
          ...(turn.abortSignal ? { abortSignal: turn.abortSignal } : {}),
        },
      },
    };

    let stepCalls: ToolCallRequest[] = [];
    // With an enforced output stage active for this turn, a step's text deltas wait here until the step's text has been judged
    // (or flush early via the ~500 ms micro-buffer when every active enforcing output guard implements `preflightOutput()`).
    const holdText = turnHoldsOutput;
    let heldText: GMIOutputChunk[] = [];
    const preflightSupport =
      surface === 'streamText' && holdText ? guards?.supportsStreamingPreflightFor?.(userText) : undefined;
    const canEarlyReleaseBase =
      Boolean(preflightSupport?.supported) &&
      !validation &&
      !hasTurnSchema &&
      !deps.opts.onAfterGeneration;
    const canEarlyReleaseStep = (): boolean => canEarlyReleaseBase && !stepJsonResponseFormat;

    // The GMI's output, the generator's return value, carries the turn's recall capture to the result.
    const gmiStream = withReturn(gmi.processTurnStream(turnInput), (output) => {
      if (!output || (providerShownInTurn.size === 0 && providerShownInStep.length === 0)) {
        folder.finish(output);
        return;
      }
      for (const item of providerShownInStep) providerShownInTurn.add(item);
      const providerItems = items.filter((item) => providerShownInTurn.has(item)).map<MemoryShownItem>(({ id, text, speaker, page, when }) => ({
        source: 'provider',
        text,
        ...(id ? { id } : {}),
        ...(speaker ? { speaker } : {}),
        ...(page ? { page } : {}),
        ...(when ? { at: when } : {}),
      }));
      folder.finish({ ...output, memoryShown: [...(output.memoryShown ?? []), ...providerItems] });
    });

    const gmiIterator = gmiStream[Symbol.asyncIterator]();
    let pendingGmiNext: Promise<IteratorResult<GMIOutputChunk, void>> | undefined;
    let pendingGmiNextSettled = false;
    let gmiStreamDone = false;

    const takeGmiNext = (): Promise<IteratorResult<GMIOutputChunk, void>> => {
      if (!pendingGmiNext) {
        pendingGmiNextSettled = false;
        pendingGmiNext = gmiIterator.next().then(
          (res) => {
            pendingGmiNextSettled = true;
            return res;
          },
          (err) => {
            pendingGmiNextSettled = true;
            throw err;
          },
        );
      }
      return pendingGmiNext;
    };

    try {
      while (true) {
        let chunk: GMIOutputChunk;
        if (
          canEarlyReleaseStep() &&
          stepBufferState === 'MicroBuffering' &&
          heldText.length > 0 &&
          activePreflight !== undefined
        ) {
          const preDecision = activePreflight.session.settledDecision();
          if (preDecision === 'hold') {
            stepBufferState = 'HoldingForFinal';
            continue;
          }
          if (preDecision === 'release') {
            stepBufferState = 'Passthrough';
            stepAlreadyStreamed = true;
            for (const h of heldText) yield h;
            heldText = [];
            continue;
          }
          if (
            preflightSupport!.microBufferOverflow === 'flush_and_flag' &&
            Date.now() >= (stepFirstDeltaAt ?? Date.now()) + preflightSupport!.microBufferMs
          ) {
            stepBufferState = 'OverflowFlushed';
            stepAlreadyStreamed = true;
            stepMicroBufferExceeded = true;
            for (const h of heldText) yield h;
            heldText = [];
            continue;
          }

          const activeNext = takeGmiNext();
          type GmiRace =
            | { kind: 'next'; res: IteratorResult<GMIOutputChunk, void> }
            | { kind: 'preflight'; decision: 'release' | 'hold' }
            | { kind: 'overflow' };

          let overflowTimer: ReturnType<typeof setTimeout> | undefined;
          const competitors: Array<Promise<GmiRace>> = [
            activeNext.then((res) => ({ kind: 'next' as const, res })),
            activePreflight.session.decisionPromise.then((decision) => ({ kind: 'preflight' as const, decision })),
          ];
          if (preflightSupport!.microBufferOverflow === 'flush_and_flag') {
            const remainingMs = Math.max(
              0,
              (stepFirstDeltaAt ?? Date.now()) + preflightSupport!.microBufferMs - Date.now(),
            );
            competitors.push(
              new Promise<GmiRace>((resolve) => {
                overflowTimer = setTimeout(() => resolve({ kind: 'overflow' }), remainingMs);
              }),
            );
          }

          let winner: GmiRace;
          try {
            winner = await Promise.race(competitors);
          } finally {
            if (overflowTimer !== undefined) clearTimeout(overflowTimer);
          }

          if (winner.kind === 'preflight') {
            if (winner.decision === 'release') {
              stepBufferState = 'Passthrough';
              stepAlreadyStreamed = true;
              for (const h of heldText) yield h;
              heldText = [];
            } else {
              stepBufferState = 'HoldingForFinal';
            }
            continue;
          }

          if (winner.kind === 'overflow') {
            stepBufferState = 'OverflowFlushed';
            stepAlreadyStreamed = true;
            stepMicroBufferExceeded = true;
            for (const h of heldText) yield h;
            heldText = [];
            continue;
          }

          pendingGmiNext = undefined;
          pendingGmiNextSettled = false;
          if (winner.res.done) {
            gmiStreamDone = true;
            break;
          }
          chunk = winner.res.value;
        } else {
          const nextRes = await takeGmiNext();
          pendingGmiNext = undefined;
          pendingGmiNextSettled = false;
          if (nextRes.done) {
            gmiStreamDone = true;
            break;
          }
          chunk = nextRes.value;
        }

        folder.push(chunk);
        // The text a judged step delivers, yielded before the step's own chunk.
        let released: GMIOutputChunk[] = [];
        if (holdText && chunk.type === GMIOutputChunkType.TEXT_DELTA) {
          if (!canEarlyReleaseStep()) {
            heldText.push(chunk);
            continue;
          }
          if (!activePreflight || activePreflight.structured !== isCurrentStepStructured()) {
            startOrReuseTurnPreflight({
              ...(activePreflight?.ragSources ? { ragSources: activePreflight.ragSources } : {}),
              ...(activePreflight?.lookupMemory ? { lookupMemory: activePreflight.lookupMemory } : {}),
            });
          }
          const settledDecision = activePreflight?.session.settledDecision();
          if (stepBufferState === 'PreflightPending' || stepBufferState === 'MicroBuffering') {
            if (settledDecision === 'release') {
              stepBufferState = 'Passthrough';
            } else if (settledDecision === 'hold') {
              stepBufferState = 'HoldingForFinal';
            }
          }
          if (stepBufferState === 'Passthrough' || stepBufferState === 'OverflowFlushed') {
            stepAlreadyStreamed = true;
            if (heldText.length > 0) {
              for (const h of heldText) yield h;
              heldText = [];
            }
            yield chunk;
            continue;
          }
          if (stepBufferState === 'PreflightPending') {
            stepFirstDeltaAt = Date.now();
            stepBufferState = 'MicroBuffering';
          }
          heldText.push(chunk);
          continue;
        }
        switch (chunk.type) {
          case GMIOutputChunkType.TOOL_CALL_REQUEST:
            if (stepBufferState === 'MicroBuffering' || stepBufferState === 'PreflightPending') {
              stepBufferState = 'HoldingForFinal';
            }
            stepCalls.push(...((chunk.content as ToolCallRequest[]) ?? []));
            break;
          case GMIOutputChunkType.STEP_FINISHED: {
            for (const item of providerShownInStep) providerShownInTurn.add(item);
            providerShownInStep = [];
            flush();
            const step = chunk.content as StepFinishedChunkPayload;
            const completedStepCalls = stepCalls;
            stepCalls = [];
            // A wait that ends the turn before the guards have judged the step (a stop, a hook that throws) keeps its
            // text out of every result, as a guard's own stop does.
            const beforeJudged = <T>(wait: Promise<T>): Promise<T> => wait.catch((error: unknown) => {
              if (turnJudgesOutput && guards) folder.withholdStep(step.stepIndex);
              throw error;
            });
            await beforeJudged(afterGeneration(deps.opts, folder, step, completedStepCalls, turn.abortSignal));
            ledgerWrites.push(
              meterCall(deps.ledger, surface, {
                providerId: step.providerId,
                modelId: step.modelId,
                usage: step.usage,
                hop: step.hop,
                finishReason: gmiStepFinishReason(step, completedStepCalls.length > 0),
                refused: step.refused,
                startedAt: callStartedAt,
              }, usageAccount),
            );
            chargeBudget(turn.budget, step.providerId, step.modelId, step.usage, 'gmi.step');

            // ShortReplyRace: fast/short reply reached STEP_FINISHED while MicroBuffering is still waiting on Stage A.
            if (
              canEarlyReleaseStep() &&
              stepBufferState === 'MicroBuffering' &&
              heldText.length > 0 &&
              activePreflight !== undefined
            ) {
              const preShortDecision = activePreflight.session.settledDecision();
              if (preShortDecision === 'hold') {
                stepBufferState = 'HoldingForFinal';
              } else if (preShortDecision === 'release') {
                stepBufferState = 'Passthrough';
                stepAlreadyStreamed = true;
                for (const h of heldText) yield h;
                heldText = [];
              } else if (preflightSupport!.microBufferOverflow === 'flush_and_flag') {
                const remainingMs = Math.max(
                  0,
                  (stepFirstDeltaAt ?? Date.now()) + preflightSupport!.microBufferMs - Date.now(),
                );
                let shortTimer: ReturnType<typeof setTimeout> | undefined;
                type ShortGmiRace =
                  | { kind: 'preflight'; decision: 'release' | 'hold' }
                  | { kind: 'overflow' };
                let shortWinner: ShortGmiRace;
                try {
                  shortWinner = await beforeJudged(untilStopped(
                    Promise.race([
                      activePreflight.session.decisionPromise.then((decision) => ({
                        kind: 'preflight' as const,
                        decision,
                      })),
                      new Promise<ShortGmiRace>((resolve) => {
                        shortTimer = setTimeout(() => resolve({ kind: 'overflow' }), remainingMs);
                      }),
                    ]),
                    turn.abortSignal,
                  ));
                } finally {
                  if (shortTimer !== undefined) clearTimeout(shortTimer);
                }

                if (shortWinner.kind === 'preflight') {
                  if (shortWinner.decision === 'release') {
                    stepBufferState = 'Passthrough';
                    stepAlreadyStreamed = true;
                    for (const h of heldText) yield h;
                    heldText = [];
                  } else {
                    stepBufferState = 'HoldingForFinal';
                  }
                } else {
                  stepBufferState = 'OverflowFlushed';
                  stepAlreadyStreamed = true;
                  stepMicroBufferExceeded = true;
                  for (const h of heldText) yield h;
                  heldText = [];
                }
              } else {
                stepBufferState = 'HoldingForFinal';
              }
            }
            if (turnJudgesOutput && guards) {
              // The output stage, over the step's text as the result reports it (after the host's hook), while the GMI
              // waits before its commit point: a stop ends the turn here, and nothing of it is kept or filed.
              const text = folder.stepText(step);
              const spent = folder.totalUsage();
              const combinedMemoryContext = [step.memoryContext, memoryContext]
                .filter((part): part is string => typeof part === 'string' && part.length > 0)
                .join('\n\n') || undefined;
              const stepHasJsonFormat =
                'responseFormat' in step ? isJsonResponseFormatOption(step.responseFormat) : stepJsonResponseFormat;
              const schemaTurn = step.structuredOutput !== undefined || hasTurnSchema;
              const isStructuredReply = schemaTurn || stepHasJsonFormat;
              const stepDigest = computePreflightEvidenceDigest(
                combinedMemoryContext,
                activePreflight?.ragSources,
                recentHistory,
              );
              const matchingPreflight =
                activePreflight &&
                activePreflight.memoryDigest === stepDigest &&
                activePreflight.structured === isStructuredReply
                  ? activePreflight.session
                  : undefined;
              const replyEvidence = {
                userMessage: userText,
                ...(combinedMemoryContext ? { memoryContext: combinedMemoryContext } : {}),
                ...(activePreflight?.ragSources ? { ragSources: activePreflight.ragSources } : {}),
                ...(recentHistory.length > 0 ? { recentHistory } : {}),
                ...(isStructuredReply ? { structured: true } : {}),
                ...(activePreflight?.lookupMemory ? { lookupMemory: activePreflight.lookupMemory } : {}),
                ...(stepAlreadyStreamed ? { alreadyStreamed: true } : {}),
                ...(stepMicroBufferExceeded ? { microBufferExceeded: true } : {}),
                ...(matchingPreflight ? { preflightSession: matchingPreflight } : {}),
                ...(turn.abortSignal ? { abortSignal: turn.abortSignal } : {}),
              };
              const premiseTurnCtx: PremiseTurnContext = {
                ...(turn.budget ? { budget: turn.budget } : {}),
                ...(deps.ledger ? { usageLedger: deps.ledger } : {}),
                ...(usageAccount.accountIdOf ? { accountIdOf: usageAccount.accountIdOf } : {}),
                onUsage: deps.onUsage,
                ...(step.providerId ? { providerId: step.providerId } : {}),
                ...(step.modelId ? { modelId: step.modelId } : {}),
              };
              let delivered = text;
              try {
                if (text) {
                  // A schema or JSON-format answer (the step's structured output, or the JSON a schema / responseFormat turn asks for)
                  // is checked as written: a guard's rewrite of it stops the turn.
                  const judged = await untilStopped(
                    withPremiseTurnContext(premiseTurnCtx, () => guards!.judgeReply(text, !isStructuredReply, spent, replyEvidence)),
                    turn.abortSignal,
                  );
                  if (judged.kind === 'stopped') throw judged.error;
                  turnPremiseGuardOutcome = mergePremiseGuardOutcome(
                    turnPremiseGuardOutcome,
                    judged.premiseGuardOutcome,
                  );
                  if (judged.text !== undefined) {
                    folder.overrideStepText(step.stepIndex, judged.text);
                    delivered = judged.text;
                  }
                }
                // The model's refusal message is text the model wrote: judged as the reply is, and never rewritten.
                if (step.refused === true && step.refusal) {
                  const judged = await untilStopped(
                    withPremiseTurnContext(premiseTurnCtx, () => guards!.judgeReply(step.refusal!, false, spent, { ...replyEvidence, structured: true })),
                    turn.abortSignal,
                  );
                  if (judged.kind === 'stopped') throw judged.error;
                  turnPremiseGuardOutcome = mergePremiseGuardOutcome(
                    turnPremiseGuardOutcome,
                    judged.premiseGuardOutcome,
                  );
                }
              } catch (error) {
                guardStopped = error instanceof GuardrailStopError;
                // A step whose judgment did not finish (a guard's stop, the turn's abort, a guard that failed) reaches no
                // result and no history: its text is withheld (a stream's text resolves after the stop), and no pending
                // step of it is left for the turn's end to write.
                folder.withholdStep(step.stepIndex);
                pending = undefined;
                throw error;
              }
              if (holdText) {
                if (stepAlreadyStreamed) {
                  heldText = [];
                } else {
                  // The held deltas go out as they came when they are the judged text; else the judged text, as one piece.
                  const streamed = heldText.map((held) => String(held.content ?? '')).join('');
                  released = streamed === delivered
                    ? heldText
                    : delivered ? [{ type: GMIOutputChunkType.TEXT_DELTA, content: delivered, interactionId: chunk.interactionId, timestamp: new Date() }] : [];
                  heldText = [];
                }
              }
            }
            pending = { step, calls: completedStepCalls, results: [] };
            resetStepBufferState();
            callStartedAt = Date.now();
            break;
          }
          case GMIOutputChunkType.TOOL_RESULT:
            pending?.results.push(chunk.content as ToolResultChunkPayload);
            callStartedAt = Date.now();
            break;
          case GMIOutputChunkType.USAGE_UPDATE: {
            // A failed attempt that was billed (before any output, or a step that failed after it): no step carries it.
            const meta = chunk.metadata as { attemptFailed?: boolean; providerId?: string; modelId?: string; hop?: number } | undefined;
            if (meta?.attemptFailed) {
              ledgerWrites.push(
                meterCall(deps.ledger, surface, {
                  providerId: meta.providerId,
                  modelId: meta.modelId,
                  usage: chunk.content,
                  hop: meta.hop,
                  finishReason: 'error',
                  startedAt: callStartedAt,
                }, usageAccount),
              );
              chargeBudget(turn.budget, meta.providerId, meta.modelId, chunk.content, 'gmi.step');
              callStartedAt = Date.now();
            }
            break;
          }
          default:
            break;
        }
        for (const held of released) yield held;
        yield chunk;
      }
    } finally {
      if (!gmiStreamDone) {
        if (pendingGmiNext && !pendingGmiNextSettled) {
          await Promise.race([pendingGmiNext.catch(() => undefined), Promise.resolve()]);
        }
        if (pendingGmiNext && !pendingGmiNextSettled) {
          pendingGmiNext.catch(() => undefined);
          void Promise.resolve(gmiIterator.return?.()).catch(() => undefined);
        } else {
          if (pendingGmiNext) {
            pendingGmiNext.catch(() => undefined);
          }
          await gmiIterator.return?.();
        }
      } else if (pendingGmiNext) {
        pendingGmiNext.catch(() => undefined);
      }
    }
    if (validationFailure) throw validationFailure.error;
    flush();
    ended = true;
    // The GMI already decided whether the turn stopped before it committed to after-turn work.
    if (folder.error()) {
      writer?.abort({ partial: true });
    } else {
      writer?.commit();
      const memoryProvider = deps.observeMemoryProvider === false || deps.mindFilesTurn ? undefined : deps.opts.memoryProvider;
      if (deps.mindFilesTurn) {
        // The session keeps the turn: the filings the soul's mind started as its GMI ended it go on from here, with the
        // reply as the session keeps it, and the turn does not wait for them either.
        const reply = folder.text();
        keepFilings?.({ kept: true, gmiReply: folder.gmiReply(), reply });
        const mindWrite = folder.mindWrite();
        if (mindWrite) folder.wrote(reply ? mindWrite : withoutReplyEntry(mindWrite));
        else folder.wrote(deps.soulMemory ? Promise.resolve(emptyMemoryWriteRecord()) : noSubjectRecord(userText, reply));
      } else if (memoryProvider?.observe) {
        // The turn does not wait for its writes: their record is a promise the turn's result carries.
        const outcome = turnPremiseGuardOutcome;
        const hookFor = (role: 'user' | 'assistant'): MemoryHookContext => outcome ? observationContext(deps.memoryHook, {
          premiseGuardVerdict: outcome.verdict,
          quarantinedFromSemanticPromotion: role === 'user' ? outcome.quarantineUser : outcome.quarantineAssistant,
        }) : deps.memoryHook;
        const user = observeTurn(memoryProvider, 'user', userText, hookFor('user'));
        // A message with no text (an image alone) is observed as before and has no entry of its own.
        const sides = userText ? [user] : [];
        const reply = folder.text();
        if (reply) sides.push(observeTurn(memoryProvider, 'assistant', reply, hookFor('assistant')));
        folder.wrote(memoryWriteRecordOf(sides));
      }
    }
    return recorded;
  } catch (error) {
    folder.fail(error);
    // A turn an output guard stopped keeps none of its steps: the step it judged is not written.
    if (!validationFailure && !guardStopped) flush();
    ended = true;
    writer?.abort({ partial: validationFailure === undefined && !guardStopped });
    throw error;
  } finally {
    // A turn that did not reach the line that keeps it files nothing of itself.
    keepFilings?.({ kept: false });
    try {
      // A turn its consumer stopped reading keeps the steps that finished, marked partial.
      if (!ended) {
        flush();
        writer?.abort({ partial: true });
      }
      const usage = folder.totalUsage();
      if (usage.totalTokens > 0 || usage.promptTokens > 0 || usage.completionTokens > 0) deps.onUsage(usage);
      // Cancel any still-in-flight detached preflight tasks (e.g. when a stream consumer broke early)
      // and drain all pending Stage-A/Stage-B verifier promises & ledger writes before releasing TurnLock.
      guards?.abortPending?.();
      if (guards?.drainPending) {
        await guards.drainPending();
      }
      // The ledger holds the turn before the turn ends, as it holds a call before
      // generateText returns: with the ledger enabled, usage() reads it alone, and
      // a process that exits once the call returns keeps the turn's rows.
      await Promise.all(ledgerWrites);
    } finally {
      // Whatever the lines above threw, the next turn gets the lock.
      if (releaseGmi) void releaseGmi().catch(() => undefined);
      if (holds) holds.holding = false;
      release();
    }
  }
}

/**
 * Parses a structured send's answer: the schema tool's arguments when a step carried them, else the reply text. A
 * turn whose last step stopped at the output limit (finish reason `length`) was cut off and rejects whatever its JSON,
 * with an error that says so and the raw text attached, since the session path does not escalate the budget as
 * generateObject does: JSON that does not parse, and JSON that parses, which a cut can leave too (an answer the limit
 * stops just after its closing brace parses whole). JSON in which an object repeats a key is refused as JSON that does
 * not parse, its raw text attached. When the JSON parses and does not match the schema, the error carries the issues.
 * A turn the model refused (a step marked `refused`) rejects before any parse, whatever JSON its text or a lifted
 * value holds: a refusal is the model's answer, not an object. Any refused step counts, and the error's `refusal` is
 * the latest refused step's message (possibly the empty string).
 *
 * @param cutOff - Whether the last step reached its output limit. The folder can report a lifted answer as stopped.
 * @param maxTokens - The turn's `maxTokens`, named in the cut-off's message when the turn set one.
 */
function parseStructured(folder: GmiTurnFolder, schema: ZodType, cutOff: boolean, maxTokens?: number): unknown {
  // Any refused step, not the last only: a provider may send whole tool calls before the chunk that refuses.
  const refused = [...folder.steps].reverse().find((step) => step.refused === true);
  if (refused) {
    throw new ObjectGenerationError('session.send: the model refused the request instead of writing the object', folder.text(), undefined, refused.refusal);
  }
  const limit = typeof maxTokens === 'number' ? `maxTokens (${maxTokens})` : 'maxTokens';
  const structured = folder.structuredOutput();
  let raw: unknown = structured;
  if (structured === undefined || typeof structured === 'string') {
    const source = typeof structured === 'string' ? structured : folder.text();
    try {
      // A key the model wrote twice would keep only its last value in a plain parse: refused as JSON that does not parse.
      raw = parseJsonWithDistinctKeys(source);
    } catch (err) {
      if (cutOff) {
        throw new ObjectGenerationError(
          `session.send: the answer was cut off at ${limit} before the JSON was complete; raise maxTokens for this schema`,
          source,
        );
      }
      throw new ObjectGenerationError(
        `session.send: provider response is not valid JSON despite enforcement (${err instanceof Error ? err.message : String(err)})`,
        source,
      );
    }
  }
  // A strict json_schema payload makes every optional property nullable: a `null` there means absent.
  const safe = schema.safeParse(dropNullsForOptionalFields(raw, schema));
  if (cutOff) {
    throw new ObjectGenerationError(
      safe.success
        ? `session.send: the answer was cut off at ${limit}; JSON that stopped at the limit is not taken as complete, though it parsed; raise maxTokens for this schema`
        : `session.send: the answer was cut off at ${limit} and its JSON does not match the schema; raise maxTokens for this schema`,
      folder.text(),
      safe.success ? undefined : safe.error,
    );
  }
  if (!safe.success) {
    throw new ObjectGenerationError('session.send: provider-enforced JSON failed Zod validation', folder.text(), safe.error);
  }
  return safe.data;
}

/**
 * `send()`: the whole turn, folded into a `GenerateTextResult` (with `object`
 * when a schema was given). Rejects with the GMI's error, its code kept, when
 * the turn failed; an error thrown before the turn ran (no provider or model
 * resolves, the memory cannot be built) is rethrown as it was thrown. A turn
 * the caller's signal stopped (`turn.callerSignal` had aborted when the turn's
 * failure was recorded) rejects with the signal's reason; a failure that came
 * first keeps its own error, whatever the signal does after it. A structured
 * answer is parsed and repaired before the turn commits. Exhausted validation
 * rejects with `ObjectGenerationError` and discards the turn.
 */
export async function sendGmiTurn(
  deps: GmiSessionDeps,
  input: MessageContent,
  turn: GmiTurnOptions,
): Promise<GenerateTextResult & { object?: unknown }> {
  // Whether the caller's signal had aborted when the turn's failure was recorded, as streamGmiTurn decides it: the turn
  // ends after its failure (it awaits its ledger writes), so a signal read once it has ended can name a later stop.
  const callerSignal = turn.callerSignal;
  let stopped = false;
  const folder = new GmiTurnFolder({
    cacheDiagnostics: Boolean(turn.options?.cacheDiagnostics),
    onFailure: (committed) => {
      if (!committed && callerSignal?.aborted) stopped = true;
    },
  });
  const schema = turn.responseSchema;
  const maxRetries = schema ? turn.maxValidationRetries ?? 0 : turn.validation?.maxRetries;
  if (maxRetries !== undefined && (!Number.isInteger(maxRetries) || maxRetries < 0)) {
    throw new RangeError('maxValidationRetries must be a non-negative integer');
  }
  let object: unknown;
  const checked: GmiTurnOptions = schema
    ? {
        ...turn,
        validation: {
          maxRetries: maxRetries ?? 0,
          check: (reply) => {
            const maxTokens = turn.options?.maxTokens;
            const cutOff = gmiStepFinishReason(reply.steps.at(-1)) === 'length';
            try {
              object = parseStructured(reply, schema, cutOff, typeof maxTokens === 'number' ? maxTokens : undefined);
              return undefined;
            } catch (error) {
              if (!(error instanceof ObjectGenerationError) || cutOff || error.refusal !== undefined) throw error;
              return error;
            }
          },
        },
      }
    : turn;
  const run = runGmiTurn(deps, input, checked, folder);
  let recorded: SessionTranscriptMessage[] = [];
  try {
    recorded = await drivingTurnOn(deps.lock, async () => {
      for (;;) {
        const next = await run.next();
        if (next.done) return next.value;
      }
    });
  } catch (error) {
    if (stopped && callerSignal) throw callerSignal.reason;
    throw error;
  }
  const error = folder.toError();
  if (error) throw stopped && callerSignal ? callerSignal.reason : error;
  const result = folder.toGenerateTextResult(recorded);
  // A session turn's write record, which settles when its memory writes do.
  if (carriesWriteRecord(deps)) result.memoryWrite = folder.written();
  if (!schema) return result;
  return { ...result, object };
}

/** Run a one-shot GMI generation, validating and repairing its reply within that turn. */
export async function generateGmiTurn(
  deps: GmiSessionDeps,
  input: MessageContent,
  turn: GmiTurnOptions,
  schema: ZodType | undefined,
  maxRetries: number,
): Promise<GenerateTextResult> {
  if (!schema) return sendGmiTurn(deps, input, turn);
  // Every request of the call states the schema in its system prompt, as agent().generate() does on the legacy
  // runtime. A payload format the call passes (`responseFormat`) is the caller's own: its schema need not be the agent's.
  const schemaInstruction = buildSchemaInstructionText(lowerZodToJsonSchema(schema), 'response');
  let parsed: unknown;
  const result = await sendGmiTurn(deps, input, {
    ...turn,
    schemaInstruction,
    validation: {
      maxRetries,
      check: (folder) => {
        const refusal = folder.refusal();
        const checked = validateAgentReply({ text: folder.replyText(), refusal }, schema, true);
        if (!checked.ok) {
          if (refusal !== undefined) throw checked.error;
          return checked.error;
        }
        parsed = checked.value;
        return undefined;
      },
    },
  });
  result.parsed = parsed;
  return result;
}

/**
 * `stream()`: the turn's chunks as a `StreamTextResult`. The promises settle
 * after the turn is written to the session store, so a caller that awaits
 * `text` and sends again finds the turn in the history. A consumer that stops
 * reading `textStream` or `fullStream` stops the turn, as streamText's
 * consumer stops its generator: the model call in progress is aborted.
 */
export function streamGmiTurn(deps: GmiSessionDeps, input: MessageContent, turn: GmiTurnOptions): StreamTextResult {
  // A stream whose caller's signal has already aborted starts no turn, as streamText ends before anything is set up:
  // no lock, GMI, memory context, hook or budget check, and one error part that carries the signal's reason.
  const callerSignal = turn.callerSignal;
  const guarded = turn.guards !== undefined || deps.guardServices !== undefined;
  const observed = carriesWriteRecord(deps);
  const captureMemoryText = deps.captureMemoryText;
  if (callerSignal?.aborted) {
    const reason = abortReasonError(callerSignal);
    const refused: AsyncIterable<GMIOutputChunk> = { [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(reason) }) };
    return streamFromGmiTurn(refused, { guarded, observed, captureMemoryText, stop: () => false });
  }
  const stop = streamStop(turn.abortSignal);
  // Whether the caller's signal had aborted when the turn's failure was recorded: then the stop ended the turn, and its
  // error part carries the signal's reason. A failure that came first (a provider's error, a budget's refusal) keeps
  // its own error, whatever the signal does after it.
  let stoppedBy: Error | undefined;
  const folder = new GmiTurnFolder({
    cacheDiagnostics: Boolean(turn.options?.cacheDiagnostics),
    onFailure: (committed) => {
      if (!committed && !stop.left && callerSignal?.aborted) stoppedBy = abortReasonError(callerSignal);
    },
  });
  const run = runGmiTurn(deps, input, { ...turn, abortSignal: stop.signal }, folder, 'streamText');
  // The caller's signal outlives the turn: it is followed only until the turn has ended.
  const chunks = (async function* () {
    try {
      return yield* run;
    } finally {
      stop.release();
    }
  })();
  // runGmiTurn pushes every chunk into `folder` (with the onAfterGeneration replacements); the stream reads that folder.
  // A turn the caller's signal stopped ends with the signal's reason in its error part, as streamText reports it,
  // whatever error the GMI made of the abort.
  // The stream reads the turn from here on, so the turn's own code runs in this context.
  return drivingTurnOn(deps.lock, () => streamFromGmiTurn(chunks, {
    folder, guarded, observed, captureMemoryText,
    stop: stop.interrupt,
    stoppedBy: () => stoppedBy,
  }));
}
