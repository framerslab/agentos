/**
 * @file agency.ts
 * Multi-agent agency factory for the AgentOS high-level API.
 *
 * `agency()` accepts an {@link AgencyOptions} configuration, compiles the
 * requested orchestration strategy, wires resource controls, and returns a
 * single {@link Agent}-compatible interface that coordinates all sub-agents.
 *
 * The returned instance exposes `generate`, `stream`, `session`, `usage`, and
 * `close` — identical surface to a single `agent()` instance — so callers can
 * swap between them transparently.
 *
 * # Scope: single-request multi-agent coordination
 *
 * `agency()` is for the pattern where one external request produces one
 * coordinated multi-agent response. Examples that fit:
 *
 * - Research workflow: user asks a question, an agency of researcher +
 *   writer + reviewer collaborates to produce one answer.
 * - Customer support escalation: one user message, an agency of triage +
 *   specialist + supervisor handles it.
 * - Code review pipeline: one PR, an agency of style + security + tests
 *   reviewers produces one review.
 *
 * Examples that do NOT fit and should use their own orchestration:
 *
 * - Long-running world simulations where multiple agents run every turn
 *   in parallel against an evolving world state (e.g. paracosm). Each
 *   simulation turn is much closer to N independent
 *   `agent().session()` calls coordinated by a custom loop than to one
 *   `agency().generate()` call. Use `agent()` + `EmergentAgentForge` /
 *   `EmergentAgentJudge` directly if you need runtime agent synthesis
 *   inside a custom orchestrator.
 * - Multi-turn conversational simulations where a fixed roster all
 *   speak each turn. Each `generate()` or session `send()` answers one
 *   input, so a turn loop across calls is the caller's to write.
 *
 * `agency().session()` keeps per-session message history and usage totals
 * only. `agency()` keeps no shared memory (it does not use
 * `AgencyMemoryManager`), and each `.send()` starts from the configured
 * roster: a specialist `spawn_specialist` adds during one call is gone in
 * the next, whatever `emergent.tier` names. If you need multi-call agency
 * state to persist, build your own orchestration layer over agentos
 * primitives.
 *
 * @example
 * ```ts
 * import { agency, hitl } from '@framers/agentos';
 *
 * const myAgency = agency({
 *   provider: 'openai',
 *   model: 'gpt-6.2-sol',
 *   strategy: 'sequential',
 *   agents: {
 *     researcher: { instructions: 'Find relevant information.' },
 *     writer:     { instructions: 'Write a clear summary.' },
 *   },
 *   controls: { maxTotalTokens: 50_000, onLimitReached: 'warn' },
 *   hitl: { approvals: { beforeTool: ['delete'] }, handler: hitl.autoApprove() },
 * });
 *
 * const result = await myAgency.generate('Summarise recent AI research.');
 * console.log(result.text);
 * ```
 */

import { inlineFence } from '../safety/validation/jsonText.js';
import type { ICheckpointStore } from '../orchestration/checkpoint/ICheckpointStore.js';
import { asSpendBudget, callBudget, markBudgetRefusal, RunLimit, runBudgetOf, runLimitOf, type SpendBudget, type SpendBudgetOptions } from './runtime/spendBudget.js';
import { copyApprovalRequest, loadRun, openRun, type LoadedRun } from './runtime/savedRun.js';
import { compileSequential, compileStrategy, isAgent } from './runtime/strategies/index.js';
import { setOwn } from '../core/utils/propertyPath.js';
import { noSeatAnswered, seatMetadataOf } from './runtime/strategies/shared.js';
import { callAgencyCallback } from './runtime/agencyLog.js';
import { isMeaningfullyConfigured, setsPermissions } from './runtime/lightweightAgentDiagnostics.js';
import { validatePoolOptions, hasPoolSurface } from './runtime/pool/validate.js';
import { createSeatingState, seatRoster, type SeatingState, type SeatedRoster } from './runtime/pool/seating.js';
import { guardPerCallOptions } from './runtime/pool/guard.js';
import { collectCallSecrets, createErrorMask, maskedCopyOf, redactStrings, redactText } from './runtime/pool/redact.js';
import { lazyLogger } from './runtime/lazyLogger.js';
import type {
  AgencyOptions,
  Agent,
  AgencyCallbacks,
  BaseAgentConfig,
  CompiledStrategy,
  ResourceControls,
  AgentCallRecord,
  GuardrailEvent,
  ApprovalDecision,
  RagConfig,
  AgencyStreamPart,
  AgencyStreamResult,
  AgencyResult,
  AgencyInstance,
  PanelResult,
  PanelSeatRecord,
  PanelQuorumRecord,
  SeatingRecord,
  CompiledStrategyStreamResult,
} from './types.js';
import { AgencyConfigError, AgencyPanelError, AgencyQuorumError } from './types.js';
import {
  exportAgentConfig,
  exportAgentConfigJSON,
  type AgentExportConfig,
  type ExportAgentConfigOptions,
} from './agentExport.js';
import {
  createApprovalGate,
  createApprovalSlot,
  composeReceivedGate,
  copyDecision,
  resolveApprovalDecision,
  type ApprovalSlot,
} from './runtime/approval-gate.js';
import { agencyStreams, createBufferedAsyncReplay, markStream } from './runtime/streamBuffer';
import { parseJsonWithDistinctKeys } from './runtime/structuredReply.js';
import {
  createAgencyProvenanceRecorder,
  type AgencyProvenanceRecorder,
  type AgencyProvenanceTrail,
} from './agency-provenance.js';
import type { RawData, WebSocket } from 'ws';
import { createContentSafeConsole } from '../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('agency');

/** The agency's own lines, to the host's logger factory whenever the host set it. */
const agencyLogger = lazyLogger('agency');

/**
 * The finalized results whose text a `beforeReturn` approval replaced with a
 * different one. The validation retry in `generate()` reads it: a
 * replacement that does not match the output schema is the approver's
 * answer, returned as it is and never run again. A replacement equal to the
 * strategy's text replaced nothing and is not kept here: the retry treats it
 * as an approval without modifications. Kept here so a result gains no field.
 */
const replacedByApproval = new WeakSet<object>();

/** Every callback an agency fires, by name: a callback added to {@link AgencyCallbacks} must be listed here. */
const CALLBACK_NAMES: Record<keyof AgencyCallbacks, true> = {
  agentStart: true,
  agentEnd: true,
  handoff: true,
  toolCall: true,
  error: true,
  emergentForge: true,
  guardrailResult: true,
  limitReached: true,
  approvalRequested: true,
  approvalDecided: true,
  guardrailHitlOverride: true,
};

/**
 * A callback for every name the agency fires, each run through `fire`, which
 * catches what it throws and what the promise of an async one rejects with.
 * Each reads `on` by name when the run fires it, and nothing of `on` is read
 * when the agency is built: a callback the host sets, replaces or deletes on
 * its `on` object after `agency()` returns is the one that runs, or none
 * runs, a getter there is read only when its event fires, and a method an
 * instance inherits runs as an own one does, with `on` as `this`. The read
 * runs inside `fire`, so a getter that throws is caught as a callback that
 * throws is.
 *
 * @param on - The callbacks object as the host gave it, read at each event.
 * @param fire - Runs one callback and writes what it throws or rejects with to the host's logger.
 * @returns A callback for every name, none of which throws.
 */
function guardedCallbacks(on: AgencyCallbacks, fire: (name: string, call: () => unknown) => void): AgencyCallbacks {
  // Not a copy of `on`: a spread would read every getter there now, outside `fire`.
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(CALLBACK_NAMES) as Array<keyof AgencyCallbacks>) {
    out[name] = (event: unknown) =>
      fire(name, () => {
        const fn: unknown = on[name];
        return typeof fn === 'function' ? (fn as (event: unknown) => unknown).call(on, event) : undefined;
      });
  }
  return out as AgencyCallbacks;
}

// ---------------------------------------------------------------------------
// Public factory
// ---------------------------------------------------------------------------

/**
 * Creates a multi-agent agency that coordinates a named roster of sub-agents
 * using the specified orchestration strategy.
 *
 * The agency validates configuration immediately and throws an
 * {@link AgencyConfigError} on any structural problem so issues surface at
 * wiring time rather than the first call.
 *
 * With a `modelPool` or `strategy: 'panel'`, every call is guarded, seated
 * and masked: a per-call option that would move every seat off its seating is
 * refused, the roster is seated from the pool, and no credential the call can
 * send reaches a record, a thrown error or a callback.
 *
 * @param opts - Full agency configuration including the `agents` roster, optional
 *   `strategy`, `controls`, `hitl`, and `observability` settings.
 * @returns An {@link AgencyInstance} whose `generate` / `stream` / `session` methods
 *   invoke the compiled strategy over the configured sub-agents; `generate()`
 *   resolves to a {@link PanelResult} for a `panel` agency.
 * @throws {AgencyConfigError} When the configuration is structurally invalid
 *   (e.g. no agents defined, emergent enabled without hierarchical strategy,
 *   HITL approvals configured without a handler, parallel/debate without a
 *   synthesis model).
 * @throws {AgencyPanelError} For a `panel` whose roster names a seat `'chair'`.
 *
 * @category Core
 */
export function agency(opts: AgencyOptions & { strategy: 'panel' }): AgencyInstance<PanelResult>;
/** Creates a sequential agency whose saved runs can be resumed. */
export function agency(
  opts: AgencyOptions & { checkpointStore: ICheckpointStore },
): AgencyInstance & Required<Pick<AgencyInstance, 'resume'>>;
/**
 * Creates a multi-agent agency: the same factory, for any strategy. See the
 * overload above for what it validates and returns.
 *
 * @param opts - Full agency configuration.
 * @returns An {@link AgencyInstance} whose `generate()` resolves to an {@link AgencyResult}.
 * @throws {AgencyConfigError} When the configuration is structurally invalid.
 * @throws {AgencyPanelError} For a `panel` whose roster names a seat `'chair'`.
 */
export function agency(opts: AgencyOptions): AgencyInstance;
export function agency(opts: AgencyOptions): AgencyInstance {
  // 1. Validate options — throw early on bad configuration.
  validateAgencyOptions(opts);

  /*
   * The cognitive mechanisms run inside a CognitiveMemoryManager, which the
   * lightweight agency() never constructs, and agency-level config is not
   * forwarded to roster members. Say so instead of accepting it silently.
   */
  if (opts.cognitiveMechanisms != null) {
    console.warn(
      '[AgentOS] agency() accepted a cognitiveMechanisms config, but the lightweight helper does not run ' +
      'the cognitive mechanisms. Initialize a CognitiveMemoryManager with `cognitiveMechanisms`, or supply ' +
      'one through gmiManagerConfig.cognitiveMemoryFactory on the full runtime, to use them.',
    );
  }

  /*
   * `agencies` is a gmi() option, which AgencyOptions does not declare: an agency is not a GMI, launches no team
   * itself and passes the option to none of its seats. It still arrives from JavaScript, or in an agent's options
   * object spread into an agency's, so say so instead of dropping it silently. A seat that may launch teams sets it on
   * itself.
   */
  if ((opts as { agencies?: unknown }).agencies != null) {
    console.warn(
      '[AgentOS] agency() accepted an agencies config, but an agency launches no team itself and passes the config ' +
      "to none of its seats. Set agencies on a gmi() agent (gmi() or agent({ runtime: 'gmi' })) and seat that agent.",
    );
  }

  const unapplied = (['guardrails', 'security', 'permissions'] as const)
    .filter(key => key === 'permissions' ? setsPermissions(opts.permissions) : isMeaningfullyConfigured(opts[key]));
  if (unapplied.length) {
    console.warn(
      `[AgentOS] agency() does not apply ${unapplied.join(', ')}. ` +
      'Use hitl.approvals.beforeTool to gate tools and the full runtime for guardrails.',
    );
  }

  const unused = [
    ...(['maxStepsPerAgent', 'maxEmergentAgents'] as const).filter(key => opts.controls?.[key] !== undefined),
    ...(['effort', 'thinking', 'maxTokens'] as const).filter(key => opts[key] !== undefined),
  ];
  if (unused.length) {
    console.warn(
      `agency() ignores ${unused.join(', ')}. Set maxSteps and generation options on each seat. ` +
      'Use emergent.planner.maxSpecialists for the specialist limit.',
    );
  }

  // 2. Compile the orchestration strategy into an executable CompiledStrategy.
  //    When `adaptive` is true the hierarchical strategy is compiled in place
  //    of the declared one. compileStrategy()'s adaptive wrapper, which names
  //    the declared strategy to the manager, wraps only a non-hierarchical
  //    strategy, so it is not reached from here.
  //    Auto-detect 'graph' when any sub-agent declares `dependsOn`.
  //    `hitl.approvals.beforeTool` is not copied into the roster: it is
  //    enforced per call by the approval gate (see buildCallOptions below).
  const hasDependsOn = Object.values(opts.agents).some((a) => (seatMetadataOf(a).dependsOn?.length ?? 0) > 0);
  const chosenStrategy = opts.adaptive
    ? 'hierarchical'
    : (opts.strategy ?? (hasDependsOn ? 'graph' : 'sequential'));
  const isPanel = chosenStrategy === 'panel';
  const store = opts.checkpointStore;
  if (store && chosenStrategy !== 'sequential') {
    throw new AgencyConfigError(`agency(): checkpointStore saves the sequential strategy only, and this agency runs "${chosenStrategy}"`);
  }
  // A pool, a panel or a pool-only option: checked here, and every call is
  // guarded, seated and masked. After the check, such an agency has a pool or
  // is a panel.
  const pooled = hasPoolSurface(opts, chosenStrategy);
  if (pooled) validatePoolOptions(opts, chosenStrategy);

  const seatingState: SeatingState | undefined = pooled ? createSeatingState(opts, chosenStrategy) : undefined;

  // 3. Extract resource controls (may be undefined).
  const controls: ResourceControls | undefined = opts.controls;
  const agencyBudget = asSpendBudget(opts.budget);
  const agencyName = opts.name ?? '__agency__';
  const agencyUsage: UsageTotals = emptyUsageTotals();

  // 3a. No credential in any record. In an agency with a pool or a panel, an
  //     error that leaves a seat or this agency, and a string of a result
  //     that a seat's loops could not mask, passes through a mask built from
  //     every credential the agency's calls can send. Each seating adds that
  //     call's list to the lists before it, so overlapping calls never unmask
  //     each other's errors; the mask reads the list when it runs.
  const secretsHolder: { list: readonly string[] } = { list: [] };
  /** An error masked in place where its strings can be written (its class and shape stay), else a masked plain Error. */
  const mask = createErrorMask(secretsHolder);
  // The list holds what the config writes, the defaults and the provider
  // variables from construction, before any seating: the agency's own
  // `agentStart` fires before the first call is seated, and the mask holds
  // those values from then on.
  if (pooled) secretsHolder.list = collectCallSecrets(opts, []);
  /** A masked stand-in that never writes `error`: for an error someone else owns, a HITL handler's. */
  const maskedCopy = (error: unknown): unknown => (pooled ? maskedCopyOf(error, secretsHolder.list) : error);
  const toError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)));
  /**
   * Runs one of this agency's own callbacks: a callback that throws, or an
   * async one whose promise rejects, is written to the host's logger as
   * `agency.callback_failed`, with its name and the error's listed type and
   * code, never its message, and never fails the call or leaves a rejection
   * unhandled.
   */
  const fire = callAgencyCallback;
  // Every callback runs through `fire`, whichever part of a run fires it:
  // this agency, its strategy, a gate or a HITL check. One that throws is
  // written to the host's logger as `agency.callback_failed`, with its name
  // and the error's listed type and code, never its message, and never fails
  // the call or changes what it returns. The guard reads the
  // host's `on` object at each event and never at construction, so a callback
  // set, replaced or deleted there after construction is the one that runs,
  // and a getter there that throws fails no construction. Wrapped before the trail's
  // and the masks' wrappers below, which copy the guard's callbacks, every
  // name present: those wrappers run whatever the host's callback does.
  if (opts.on) opts = { ...opts, on: guardedCallbacks(opts.on, fire) };

  // 3b. Provenance recorder (in-memory event trail with optional hash chain).
  //     Hooks into opts.on so every callback the runtime fires is also written
  //     to the trail without invasive changes to strategy dispatchers. For
  //     stronger cryptographic provenance with anchored signed events, use
  //     `createProvenancePack` at the AgentOS runtime layer instead.
  const provenanceRecorder: AgencyProvenanceRecorder | undefined =
    opts.provenance?.enabled === true
      ? createAgencyProvenanceRecorder(opts.provenance)
      : undefined;
  if (provenanceRecorder) {
    opts = { ...opts, on: provenanceRecorder.wrapCallbacks(opts.on) };
  }
  // 3c. In an agency with a pool or a panel, an error event that a strategy,
  //     a gate or this agency fires carries a masked error before the trail
  //     and the caller's handler see it. The stand-in never writes the error
  //     it is given: a HITL handler's error stays as the handler made it.
  if (pooled && opts.on?.error) {
    const on = opts.on;
    opts = {
      ...opts,
      on: {
        ...on,
        error: (event: { agent: string; error: Error; timestamp: number }) =>
          on.error?.({ ...event, error: toError(maskedCopy(event.error)) }),
      },
    };
  }

  // 3d. A HITL handler's decision is text no seat's mask saw. In an agency
  //     with a pool or a panel, its reason and its modifications pass the
  //     call's list before the trail and the caller's handler read them, for
  //     the beforeAgent, beforeTool and beforeReturn approvals alike; the
  //     replacement a beforeReturn approval carries is masked where it is
  //     returned, in finalizeExecutionResult. A decision holds no count of
  //     the library's: its numbers are the approver's (`modifications.toolArgs`),
  //     so one whose digits hold a listed value is masked as in what a tool
  //     returns.
  if (pooled && opts.on?.approvalDecided) {
    const on = opts.on;
    opts = {
      ...opts,
      on: {
        ...on,
        approvalDecided: (decision: ApprovalDecision) => on.approvalDecided?.(mask.strings(decision, true)),
      },
    };
  }

  // The construction-time compile stays for every agency, over the roster as
  // written: it reports a graph cycle, a one-seat review-loop and a manager
  // without a model now, not at the first call. An agency with a pool or a
  // panel compiles again for every call, over that call's seating. Compiled
  // after the callbacks are wrapped, so a strategy compiled once, in an
  // agency without a pool or a panel, fires them guarded and recorded too.
  const strategy: CompiledStrategy = compileStrategy(
    chosenStrategy,
    opts.agents,
    opts,
  );

  // 4. In-memory session store keyed by session ID.
  const sessions = new Map<string, AgencySession>();
  const sessionUsage = new Map<string, UsageTotals>();

  // 5. Tool-approval gate. It exists only when `beforeTool` is listed (the
  //    handler's presence was checked by validateAgencyOptions); each call
  //    gets its own gate and slot. Under panel each seat and the chair get a
  //    gate and a slot of their own, built by the strategy, and the call
  //    forwards only a gate it received.
  const gateEnabled = (opts.hitl?.approvals?.beforeTool?.length ?? 0) > 0;
  const ownGate = gateEnabled && !isPanel;

  /**
   * The per-call options the strategy receives: the caller's, with
   * `__approvalGate` set after them when a gate exists (this agency's own,
   * composed with one received from a parent agency, or the received one
   * alone). Budget settings become one instance for the whole call,
   * including any validation retries.
   */
  const buildCallOptions = (
    execOpts: Record<string, unknown> | undefined,
    slot: ApprovalSlot,
  ): Record<string, unknown> | undefined => {
    const received = composeReceivedGate(execOpts?.__approvalGate);
    const budget = asSpendBudget(execOpts?.budget as SpendBudget | SpendBudgetOptions | undefined);
    if (!ownGate && received === execOpts?.__approvalGate && budget === execOpts?.budget) return execOpts;
    const callOpts: Record<string, unknown> = { ...execOpts };
    if (budget) callOpts.budget = budget;
    delete callOpts.__approvalGate;
    const gate = ownGate
      ? createApprovalGate({ hitl: opts.hitl!, agentName: agencyName, on: opts.on, slot, received })
      : received;
    if (gate) callOpts.__approvalGate = gate;
    return callOpts;
  };

  /** Each validation attempt starts a new count against the run controls. */
  const startStrategy = (callOpts?: Record<string, unknown>) => {
    const limits = controls?.onLimitReached === 'error' &&
      (controls.maxCostUSD !== undefined || controls.maxTotalTokens !== undefined)
      ? controls : undefined;
    const carried = callOpts?.budget as SpendBudget | undefined;
    const outer = runLimitOf(carried);
    if (!limits && !outer && (carried || !agencyBudget)) return { options: callOpts, limit: undefined };
    // A nested team reports its whole result to the outer run. Count its own seats separately.
    const limit = new RunLimit(limits ?? {}, outer);
    const budget = runBudgetOf(callBudget(carried, agencyBudget), limit);
    return { options: { ...callOpts, budget }, limit };
  };

  /**
   * How one call reports and rejects. Every error is masked once per call, so
   * `on.error`, the stream's members and every rejection carry the same
   * object; in an agency with a pool or a panel, the slot's error leaves as a
   * masked copy, and the handler's own object is left as it is.
   */
  const callErrors = (slot: ApprovalSlot) => {
    const maskedOnce = new WeakMap<object, unknown>();
    let slotCopy: { value: unknown } | undefined;
    /** The slot's error as the call rejects with it. */
    const slotRejection = (): unknown => {
      if (!slotCopy) slotCopy = { value: maskedCopy(slot.error) };
      return slotCopy.value;
    };
    /** An error other than the slot's, masked the first time it is seen. */
    const maskOnce = (error: unknown): unknown => {
      if (!pooled) return error;
      if (error === null || typeof error !== 'object') return mask(error);
      if (!maskedOnce.has(error)) maskedOnce.set(error, mask(error));
      return maskedOnce.get(error);
    };
    return {
      maskOnce,
      slotRejection,
      /** The error a call takes from its slot, raw or as its masked copy: the gate already reported it to `on.error`. */
      isSlotError: (error: unknown): boolean =>
        slot.error !== undefined && (error === slot.error || error === slotRejection()),
      /**
       * The error a failed call rejects with. Once a tool approval has failed,
       * a later failure (a seat's own error, a `beforeAgent` handler that
       * throws) does not replace it: the call rejects with the approval error,
       * which the gate reported, and the later one goes to `on.error` from the
       * catch that receives it.
       */
      rejectionOf: (error: unknown): unknown => (slot.error !== undefined ? slotRejection() : maskOnce(error)),
    };
  };

  /**
   * Seats the roster for one call and compiles the strategy over it. Throws
   * `AgencySeatingError` before any model is called; a failed seating commits
   * nothing. Without a pool or a panel, the construction-time strategy.
   */
  const seatForCall = (
    callOpts: Record<string, unknown> | undefined,
  ): { strategy: CompiledStrategy; seated?: SeatedRoster } => {
    if (!seatingState) return { strategy };
    const seated = seatRoster(opts, seatingState, chosenStrategy, callOpts, mask);
    secretsHolder.list = [...new Set([...secretsHolder.list, ...collectCallSecrets(opts, seated.secrets)])]
      .sort((a, b) => b.length - a.length);
    seated.commit();
    // The dispatcher reads adaptive again. Only sequential consumes the saved pass.
    if (store) return { strategy: compileSequential(seated.roster, opts), seated };
    return { strategy: compileStrategy(chosenStrategy, seated.roster, opts, seated), seated };
  };

  /** Adds usage to the agency's and the session's totals. */
  const billUsage = (usage: unknown, sessionId?: string, run?: ReturnType<typeof openRun>): void => {
    const totals = normalizeUsage(usage);
    addUsageTotals(agencyUsage, totals);
    if (run) run.unbilled.length = 0;
    if (sessionId) {
      addUsageTotals(getSessionUsage(sessionUsage, sessionId), totals);
    }
  };

  /** A run counter covers saved seats and panel calls too. Bill it only until the result has been billed. */
  const billFailure = (
    error: unknown, limit?: RunLimit, sessionId?: string, run?: ReturnType<typeof openRun>,
  ): unknown => {
    if (limit) {
      if (limit.billed) return error;
      const breach = limit.breach;
      limit.billTo(usage => billUsage(usage, sessionId, run));
      return breach ? spendLimitError(breach) : error;
    }
    run?.unbilled.forEach(usage => billUsage(usage, sessionId));
    if ((error instanceof AgencyQuorumError || error instanceof AgencyPanelError) && error.usage) {
      billUsage(error.usage, sessionId);
    }
    return error;
  };

  /** A last call can cross a limit even when the strategy returned an answer. */
  const checkStrategyResult = (
    result: Record<string, unknown>, slot: ApprovalSlot, limit?: RunLimit, sessionId?: string, run?: ReturnType<typeof openRun>,
  ): void => {
    if (limit?.breach) throw spendLimitError(limit.breach);
    if (slot.error !== undefined) {
      if (!limit) billUsage(result.usage, sessionId, run);
      throw slot.error;
    }
  };

  type FinalizedExecutionResult = Record<string, unknown> & {
    text?: string;
    usage?: unknown;
    parsed?: unknown;
  };

  /** Apply the same pool mask to a result and to the prompt and records about to be saved. */
  const maskResult = (finalized: Record<string, unknown>): void => {
    // Every string of the result through the call's list: the text, each
    // call record with its output and its tool calls' arguments and
    // results, and a panel's seat and chair records. The seats' answers
    // leave them masked; this covers what a strategy builds from them too.
    for (const key of Object.keys(finalized)) finalized[key] = mask.strings(finalized[key]);
    // What the seats' own loops cannot mask: a pre-built seat's or a nested
    // agency's tool errors, conversation delta and tool calls come back raw,
    // and are masked here with the URL patterns an error's text gets.
    const secrets = secretsHolder.list;
    if (Array.isArray(finalized.agentCalls)) {
      finalized.agentCalls = (finalized.agentCalls as AgentCallRecord[]).map((call) =>
        call && Array.isArray(call.toolCalls) && (store || call.toolCalls.some((t) => typeof t?.error === 'string'))
          ? {
              ...call,
              // A record restored from another pool has never passed this pool's tool mask.
              toolCalls: (store ? mask.strings(call.toolCalls, true) : call.toolCalls).map((t) => {
                const error = t?.error;
                return typeof error === 'string' ? { ...t, error: redactText(error, secrets) } : t;
              }),
            }
          : call,
      );
    }
    if (finalized.transcriptDelta !== undefined) {
      finalized.transcriptDelta = redactStrings(finalized.transcriptDelta, secrets);
    }
    if (Array.isArray(finalized.toolCalls)) {
      finalized.toolCalls = redactStrings(finalized.toolCalls, secrets, true);
    }
  };

  const prepareExecutionPrompt = async (prompt: string, restored?: LoadedRun): Promise<string> => {
    const guardConfig = normalizeGuardrails(opts.guardrails);
    const inputGuards = guardConfig?.input ?? [];

    let preparedPrompt = prompt;
    if (inputGuards.length) {
      preparedPrompt = await runGuardrails(preparedPrompt, inputGuards, 'input', opts.on);
    }

    if (!restored && opts.rag) {
      preparedPrompt = await injectRagContext(preparedPrompt, opts.rag);
    }

    if (!restored && opts.output) {
      preparedPrompt = appendSchemaHint(preparedPrompt, opts.output);
    }

    if (controls) {
      checkLimits(controls, { usage: agencyUsage }, 0, opts.on);
    }

    return preparedPrompt;
  };

  /**
   * Turns one run of the strategy into the result the caller receives, in
   * order: an empty text for a run that returned none (and the
   * `agency_no_seat_answered` line when no seat answered), this agency's own
   * ledger, the pool's mask, the output guardrails, the usage bill and the
   * limit check, the `beforeReturn` approval, the mask over a replacement it
   * carries, the output schema's parse of the approved answer, the
   * `final-output` part, `agentEnd` and the provenance record.
   * `generate()` and a session's `send()` call it once for each attempt of
   * the validation retry; `stream()` and a session's `stream()` call it once.
   *
   * @param result - The strategy's result for this run.
   * @param start - When the call started, for `durationMs`.
   * @param sessionId - The session whose usage totals the run adds to, on a session's call.
   * @param streamPartBuffer - Under `stream()`, where the approval and final-output parts go.
   * @param seated - This call's seating, in an agency with a pool or a panel.
   * @param run - The saved run, if this agency uses a store.
   * @param limit - Counts what this strategy spent, including any repairs.
   * @param answer - The last seat's answer when the stream carries every seat's text.
   * @returns The finalized result and the answer a parent team can parse.
   */
  const finalizeExecutionResult = async (
    result: Record<string, unknown>,
    start: number,
    sessionId?: string,
    streamPartBuffer?: AgencyStreamPart[],
    seated?: SeatedRoster,
    run?: ReturnType<typeof openRun>,
    limit?: RunLimit,
    answer?: string,
  ): Promise<{ result: FinalizedExecutionResult; answer: string }> => {
    const guardConfig = normalizeGuardrails(opts.guardrails);
    const outputGuards = guardConfig?.output ?? [];
    const finalized: FinalizedExecutionResult = { ...result };
    const elapsedMs = Date.now() - start;

    // A result always carries a text: sequential and graph return none when
    // every seat was rejected. A run no seat answered is written to the log.
    if (typeof finalized.text !== 'string') finalized.text = '';
    if (noSeatAnswered(result)) {
      agencyLogger.info('no seat answered; the result text is empty', {
        event: 'agency_no_seat_answered',
        agency: agencyName,
        strategy: chosenStrategy,
        seats: Object.keys(opts.agents).length,
      });
    }
    // The ledger describes the agency that returns it. sequential and graph
    // spread their last seat's result into their own, so a nested panel's
    // seats, chair, quorum and seating are removed from any result that is
    // not this agency's own panel run, and this agency's seating is attached.
    // A nested agency's provenance trail is that agency's own record, which
    // accumulates across its calls with raw strings: it is dropped, never
    // rewritten, and this agency attaches its own trail below.
    if (!isPanel) {
      delete finalized.seats;
      delete finalized.chair;
      delete finalized.quorum;
      delete finalized.seating;
    }
    delete finalized.provenanceTrail;
    if (seated) finalized.seating = seated.record;
    if (pooled) maskResult(finalized);

    if (outputGuards.length) {
      finalized.text = await runGuardrails(finalized.text as string, outputGuards, 'output', opts.on);
    }

    // A run's usage is counted before the limits are checked, so a run that
    // itself breaches a limit is billed and the next call's pre-check sees it.
    const resultUsage = normalizeUsage(finalized.usage);
    finalized.usage = resultUsage;
    billUsage(resultUsage, sessionId, run);
    if (limit) limit.billed = true;

    const restored = run?.restored?.seats;
    if (controls) {
      const current = restored
        ? { usage: resultUsage, agentCalls: (finalized.agentCalls as AgentCallRecord[]).slice(restored.length) }
        : finalized;
      checkLimits(controls, current, elapsedMs, opts.on);
    }
    if (run) finalized.runId = run.runId;
    for (const call of restored ?? []) addUsageTotals(resultUsage, normalizeUsage(call.usage));

    const approvedResult = await maybeApproveFinalResult(
      opts,
      agencyName,
      finalized,
      elapsedMs,
      streamPartBuffer
        ? (part) => {
            streamPartBuffer.push(part);
          }
        : undefined,
      run,
    );

    // A replacement the approval carried is the handler's text, which no
    // seat's mask saw: in a pooled agency it passes the call's list as the
    // strategy's text did, before the parse below, the final-output part,
    // agentEnd and the provenance record read it.
    if (pooled && approvedResult !== finalized && typeof approvedResult.text === 'string') {
      approvedResult.text = mask.text(approvedResult.text);
    }

    // An approval's replacement takes precedence over the last seat's answer
    // even when the stream carries every seat's text. A replacement is marked
    // for the validation retry in generate(), which returns it as it is. A
    // replacement equal to the strategy's text (an approver that sends the
    // text back unedited; in a pooled agency, read after the mask above) is
    // not marked: no text of the approver's would be thrown away, so a text
    // that fails the schema is retried as after an approval without
    // modifications.
    const replacedText = approvedResult !== finalized && approvedResult.text !== finalized.text;
    if (replacedText) replacedByApproval.add(approvedResult);
    const text = (approvedResult.text as string) ?? '';
    if (pooled && answer !== undefined) answer = mask.text(answer);
    // A parent team and this schema can use only an answer present in the text that passed the final checks.
    const checked = outputGuards.length > 0 || opts.hitl?.approvals?.beforeReturn;
    if (answer === undefined || replacedText || (checked && !text.includes(answer))) answer = text;
    if (opts.output) {
      approvedResult.parsed = parseStructuredOutput(answer, opts.output);
      // A replacement that does not match is returned with parsed undefined
      // and runs no validation retry; the line says why.
      if (replacedText && approvedResult.parsed === undefined) {
        agencyLogger.info('the approval replaced the final text with one the output schema does not match; parsed is undefined', {
          event: 'agency_replacement_unparsed',
          agency: agencyName,
          strategy: chosenStrategy,
        });
      }
    } else if (replacedText) {
      // Without a schema, a parsed value the strategy's result carried (an
      // agent's own, which sequential and graph pass on with their last
      // seat's result under generate()) was read from the text the
      // replacement changed, and nothing parsed the replacement.
      delete approvedResult.parsed;
    }

    streamPartBuffer?.push({
      type: 'final-output',
      text: (approvedResult.text as string) ?? '',
      usage: normalizeUsage(approvedResult.usage),
      agentCalls: ((approvedResult.agentCalls as AgentCallRecord[] | undefined) ?? []),
      parsed: approvedResult.parsed,
      durationMs: elapsedMs,
      ...(approvedResult.seating ? { seating: approvedResult.seating as SeatingRecord } : {}),
      ...(isPanel
        ? {
            seats: approvedResult.seats as PanelSeatRecord[] | undefined,
            chair: approvedResult.chair as PanelSeatRecord | undefined,
            quorum: approvedResult.quorum as PanelQuorumRecord | undefined,
          }
        : {}),
    });

    fire('agentEnd', () => opts.on?.agentEnd?.({
      agent: agencyName,
      output: (approvedResult.text as string) ?? '',
      durationMs: elapsedMs,
      timestamp: Date.now(),
    }));

    // Seal the provenance trail with the final output and attach to result.
    // The recorder has already observed every callback that fired during the
    // run; the final-output event closes the chain.
    if (provenanceRecorder) {
      provenanceRecorder.recordFinalOutput({
        agencyName,
        text: typeof approvedResult.text === 'string' ? approvedResult.text : '',
        durationMs: elapsedMs,
        agentCallCount:
          Array.isArray(approvedResult.agentCalls) ? approvedResult.agentCalls.length : 0,
        usage: approvedResult.usage,
      });
      (approvedResult as Record<string, unknown>).provenanceTrail =
        provenanceRecorder.getTrail();
    }

    return { result: approvedResult, answer };
  };

  // ---------------------------------------------------------------------------
  // Shared execute wrapper — applies resource limit checks and fires callbacks.
  // ---------------------------------------------------------------------------

  /**
   * Execute the compiled strategy for a given prompt, then check resource
   * limits and fire lifecycle callbacks.
   *
   * @param prompt - User-facing prompt text.
   * @param execOpts - Optional per-call overrides forwarded to the strategy.
   * @returns The raw strategy result object (includes `text`, `agentCalls`, `usage`).
   */
  const wrappedExecute = async (
    prompt: string,
    execOpts?: Record<string, unknown>,
    sessionId?: string,
    restored?: LoadedRun,
  ): Promise<Record<string, unknown>> => {
    // A pooled or panel agency refuses a per-call option that would move every
    // seat off its seating: generate() rejects before anything runs.
    if (pooled) guardPerCallOptions(execOpts, isPanel ? 'panel' : 'pool');
    const start = Date.now();
    const slot = createApprovalSlot();
    const callOpts = buildCallOptions(execOpts, slot);
    let limit: RunLimit | undefined;
    const errors = callErrors(slot);
    const run = store && openRun(
      store, agencyName, 'generate', slot, callOpts?.abortSignal as AbortSignal | undefined, pooled ? maskResult : undefined, restored,
    );
    fire('agentStart', () => opts.on?.agentStart?.({
      ...(run && { runId: run.runId }),
      agent: agencyName,
      input: prompt,
      timestamp: start,
    }));

    try {
      const preparedPrompt = await prepareExecutionPrompt(prompt, restored);
      // Seated once per call: a validation retry runs on the same seating.
      const { strategy: strategyForCall, seated } = seatForCall(callOpts);

      // Validation retry loop — when `opts.output` is a Zod schema and the
      // LLM returns unparseable/invalid text, retry with the previous error
      // appended to the prompt so the model can self-correct.
      const maxValidationRetries = controls?.maxValidationRetries ?? 1;
      const hasValidation = !!opts.output;

      let currentPrompt = preparedPrompt;
      let lastFinalized: FinalizedExecutionResult | null = null;

      const maxAttempts = hasValidation && !restored ? maxValidationRetries + 1 : 1;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const attemptOptions = startStrategy(callOpts);
        limit = attemptOptions.limit;
        const result = (run
          ? await strategyForCall.execute(currentPrompt, attemptOptions.options, run.pass(currentPrompt))
          : await strategyForCall.execute(currentPrompt, attemptOptions.options)) as Record<string, unknown>;
        checkStrategyResult(result, slot, limit, sessionId, run);
        const { result: finalized } = await finalizeExecutionResult(result, start, sessionId, undefined, seated, run, limit);
        lastFinalized = finalized;

        // Success path: no validation required, OR validation produced a
        // `parsed` value. A run no seat answered is returned as it is: its
        // empty text is no reply to correct, and a retry would ask every
        // approver again. A text a beforeReturn approval replaced with a
        // different one is returned as it is too, with `parsed` undefined
        // when it does not match: a retry would throw the approver's text
        // away and ask for the approval again.
        if (
          !hasValidation ||
          finalized.parsed !== undefined ||
          noSeatAnswered(result) ||
          replacedByApproval.has(finalized)
        ) {
          break;
        }

        // Validation failed. If more attempts remain, retry with error feedback.
        if (attempt < maxAttempts) {
          const textPreview = typeof finalized.text === 'string'
            ? finalized.text.slice(0, 200)
            : '(no text)';
          currentPrompt = `${preparedPrompt}\n\nPrevious attempt failed to return valid JSON matching the schema. Response was: ${textPreview}\n\nReturn ONLY a single valid JSON object matching the schema. No markdown code fences. No commentary before or after. Start with { and end with }.`;
          continue;
        }
      }

      if (run) await run.end();
      slot.settled = true;
      return lastFinalized!;
    } catch (cause) {
      slot.settled = true;
      const error = billFailure(cause, limit, sessionId, run);
      // The slot's error was reported by the gate that stored it; any other
      // error is reported here, masked, as the call rejects with it.
      if (!errors.isSlotError(error)) {
        fire('error', () => opts.on?.error?.({
          agent: agencyName,
          error: toError(errors.maskOnce(error)),
          timestamp: Date.now(),
        }));
      }
      throw errors.rejectionOf(error);
    }
  };

  const createStreamResult = (
    prompt: string,
    streamOpts?: Record<string, unknown>,
    sessionId?: string,
    restored?: LoadedRun,
  ): AgencyStreamResult & { result: Promise<AgencyResult> } => {
    const start = Date.now();
    const slot = createApprovalSlot();
    const callOpts = buildCallOptions(streamOpts, slot);
    const { options, limit } = startStrategy(callOpts);
    const errors = callErrors(slot);
    const run = store && openRun(
      store, agencyName, 'stream', slot, callOpts?.abortSignal as AbortSignal | undefined, pooled ? maskResult : undefined, restored,
    );
    let errorReported = false;
    const postStreamParts: AgencyStreamPart[] = [];
    // The call's seating, once the deferred stream has seated the roster.
    const seatedRef: { seated?: SeatedRoster } = {};

    /**
     * Reports a failure to `on.error` once per call, masked, and returns what
     * the caller rethrows. The slot's error was reported by the gate that
     * stored it, and leaves as its masked copy.
     */
    const reportError = (error: unknown): unknown => {
      if (errors.isSlotError(error)) return errors.slotRejection();
      const masked = errors.maskOnce(error);
      if (!errorReported) {
        errorReported = true;
        fire('error', () => opts.on?.error?.({
          agent: agencyName,
          error: toError(masked),
          timestamp: Date.now(),
        }));
      }
      return masked;
    };

    fire('agentStart', () => opts.on?.agentStart?.({
      ...(run && { runId: run.runId }),
      agent: agencyName,
      input: prompt,
      timestamp: start,
    }));

    const deferredStream = (async () => {
      const preparedPrompt = await prepareExecutionPrompt(prompt, restored);
      // Under stream() a seating error rejects the stream's promises, as a strategy error does.
      const { strategy: strategyForCall, seated } = seatForCall(callOpts);
      seatedRef.seated = seated;
      const streamResult: CompiledStrategyStreamResult = run
        ? strategyForCall.stream(preparedPrompt, options, run.pass(preparedPrompt))
        : strategyForCall.stream(preparedPrompt, options);
      // The text is read from the strategy's parts, and its own text promise
      // only when it streams none. That promise rejects when the strategy
      // fails (a beforeAgent handler that throws ends the sequential stream),
      // so it is marked handled here, and the failure is reported once,
      // through the parts. A strategy's whole result is read only by the
      // finalized result, after the parts.
      void Promise.resolve(streamResult.text).catch(() => undefined);
      void Promise.resolve(streamResult.answer).catch(() => undefined);
      void Promise.resolve(streamResult.result).catch(() => undefined);
      return streamResult;
    })();

    const rawPartReplay = createBufferedAsyncReplay<AgencyStreamPart>((async function* () {
      const streamResult = await deferredStream;

      if (streamResult.fullStream) {
        // In an agency with a pool or a panel, a strategy's error parts (a
        // pre-built seat's, a sequential seat's) leave masked, and every other
        // part with its strings masked. A seat's own stream already masks a
        // secret split between two of its pieces.
        for await (const part of streamResult.fullStream) {
          yield !pooled ? part : part.type === 'error' ? { ...part, error: toError(errors.maskOnce(part.error)) } : mask.strings(part);
        }
        return;
      }

      if (streamResult.textStream) {
        for await (const chunk of streamResult.textStream) {
          yield { type: 'text', text: pooled ? mask.text(chunk) : chunk };
        }
        return;
      }

      if (streamResult.text) {
        const fullText = await streamResult.text;
        if (fullText) {
          yield { type: 'text', text: pooled ? mask.text(fullText) : fullText };
        }
      }
    })());

    const ensureDraining = async (): Promise<void> => {
      try {
        await rawPartReplay.ensureDraining();
      } catch (error) {
        if (limit?.breach) throw error;
        throw reportError(error);
      }
    };

    const resolvedTextPromise: Promise<string> = (async () => {
      await ensureDraining();
      const bufferedText = rawPartReplay
        .getBuffered()
        .filter((part): part is { type: 'text'; text: string; agent?: string } => part.type === 'text')
        .map((part) => part.text)
        .join('');
      const prefix = restored?.seats.map(call => call.output).join('') ?? '';
      if (bufferedText) return prefix + bufferedText;

      const streamResult = await deferredStream;
      return prefix + (streamResult.text ? await streamResult.text : '');
    })();

    const resolvedUsagePromise: Promise<unknown> = (async () => {
      const streamResult = await deferredStream;
      if (streamResult.usage) {
        return await streamResult.usage;
      }

      await ensureDraining();
      return emptyUsageTotals();
    })();

    const resolvedAgentCallsPromise: Promise<unknown> = (async () => {
      const streamResult = await deferredStream;
      if (streamResult.agentCalls) {
        return await streamResult.agentCalls;
      }
      return [];
    })();

    const completion = (async () => {
      try {
        const [text, usage, agentCalls] = await Promise.all([
          resolvedTextPromise,
          resolvedUsagePromise,
          resolvedAgentCallsPromise,
        ]);

        // A strategy with more than text, usage and agent calls (a panel's
        // ledger) resolves its whole result, which finalization reads.
        const streamResult = await deferredStream;
        const result: Record<string, unknown> = streamResult.result
          ? { ...(await streamResult.result) }
          : {
              text,
              usage,
              agentCalls: Array.isArray(agentCalls) ? agentCalls : [],
            };

        checkStrategyResult(result, slot, limit, sessionId, run);
        const answer = streamResult.answer ? await streamResult.answer : undefined;
        const finalized = await finalizeExecutionResult(result, start, sessionId, postStreamParts, seatedRef.seated, run, limit, answer);
        if (run) await run.end();
        slot.settled = true;
        return finalized;
      } catch (cause) {
        slot.settled = true;
        const error = billFailure(cause, limit, sessionId, run);
        reportError(error);
        throw errors.rejectionOf(error);
      }
    })();

    const finalizedResultPromise = completion.then(({ result }) => result);

    /**
     * A promise built from the finalized result. It still rejects for whoever
     * awaits it, but it is marked handled when created, so a caller that
     * reads only the streams never leaves a rejection unhandled.
     */
    const derived = <T>(promise: Promise<T>): Promise<T> => {
      promise.catch(() => undefined);
      return promise;
    };

    return markStream<AgencyStreamResult & { result: Promise<AgencyResult> }>({
      ...(run && { runId: run.runId }),
      textStream: (async function* () {
        try {
          for await (const part of rawPartReplay.iterable) {
            if (part.type === 'text') {
              yield part.text;
            }
          }
        } catch (error) {
          if (options?.budget) await finalizedResultPromise;
          reportError(error);
          // After a tool approval error the stream ends as below: with that
          // error, once the run has settled.
          if (run || slot.error !== undefined) await finalizedResultPromise.catch(() => undefined);
          throw errors.rejectionOf(error);
        }
        if (limit?.breach) await finalizedResultPromise;
        // A handler error or an 'error' timeout ends the call: a consumer
        // that reads only this stream gets that error here, once the run is
        // billed. fullStream ends the same way, through the finalized result.
        if (slot.error !== undefined) {
          await finalizedResultPromise.catch(() => undefined);
          throw errors.slotRejection();
        }
      })(),
      fullStream: (async function* () {
        try {
          for await (const part of rawPartReplay.iterable) {
            yield part;
          }
          const finalResult = await finalizedResultPromise;
          for (const part of postStreamParts) {
            yield part;
          }
          const allBufferedParts = [...rawPartReplay.getBuffered(), ...postStreamParts];
          const hasMatchingAgencyEnd = allBufferedParts.some(
            (part) =>
              part.type === 'agent-end' &&
              part.agent === agencyName &&
              part.output === ((finalResult.text as string) ?? ''),
          );
          if (!hasMatchingAgencyEnd) {
            yield {
              type: 'agent-end',
              agent: agencyName,
              output: (finalResult.text as string) ?? '',
              durationMs: Date.now() - start,
            };
          }
        } catch (error) {
          if (options?.budget) await finalizedResultPromise;
          reportError(error);
          if (run || slot.error !== undefined) await finalizedResultPromise.catch(() => undefined);
          throw errors.rejectionOf(error);
        }
      })(),
      text: derived(finalizedResultPromise.then((result) => (result.text as string) ?? '')),
      usage: derived(finalizedResultPromise.then((result) => result.usage as {
        promptTokens: number;
        completionTokens: number;
        totalTokens: number;
        costUSD?: number;
      })),
      agentCalls: derived(finalizedResultPromise.then((result) => (result.agentCalls ?? []) as AgentCallRecord[])),
      parsed: derived(finalizedResultPromise.then((result) => result.parsed)),
      finalTextStream: (async function* () {
        const finalResult = await finalizedResultPromise;
        const finalText = (finalResult.text as string) ?? '';
        if (finalText) {
          yield finalText;
        }
      })(),
      result: finalizedResultPromise as unknown as Promise<AgencyResult>,
    }, completion.then(({ answer }) => answer));
  };

  // ---------------------------------------------------------------------------
  // Returned Agent interface
  // ---------------------------------------------------------------------------

  /**
   * Build the core agent object.  `listen` and `connect` are conditionally
   * attached below based on the presence of `opts.voice` and `opts.channels`.
   */
  const agentObj: Agent = {
    /**
     * Runs the agency's strategy for the given prompt and returns the final
     * aggregated result (non-streaming).
     *
     * @param prompt - User prompt text.
     * @param opts - Optional per-call overrides. In an agency with a pool or a
     *   panel, an option that would move every seat off its seating makes the
     *   returned promise reject with {@link AgencyConfigError}.
     * @returns The aggregated result including `text`, `agentCalls`, and `usage`.
     */
    async generate(prompt: string, generateOpts?: Record<string, unknown>): Promise<unknown> {
      return wrappedExecute(prompt, generateOpts);
    },

    /**
     * Streams the strategy execution.  For strategies that do not natively
     * support token-by-token streaming, the full result is buffered and emitted
     * as a single text chunk.
     *
     * @param prompt - User prompt text.
     * @param streamOpts - Optional per-call overrides. In an agency with a pool
     *   or a panel, an option that would move every seat off its seating throws
     *   {@link AgencyConfigError} here, before a stream object exists.
     * @returns An object with raw `textStream`, `fullStream`, awaitable `text`/`usage`
     *   promises, an awaitable `agentCalls` ledger, an awaitable `parsed` value
     *   when structured output is configured, `finalTextStream` for the
     *   finalized post-processing text, and `result`, the finalized result
     *   with its ledger.
     */
    stream(prompt: string, streamOpts?: Record<string, unknown>): AgencyStreamResult {
      if (pooled) guardPerCallOptions(streamOpts, isPanel ? 'panel' : 'pool');
      return createStreamResult(prompt, streamOpts);
    },

    /**
     * Returns (or creates) a named conversation session backed by the agency's
     * strategy.  Each session maintains its own ordered message history.
     *
     * @param id - Optional stable session ID; auto-generated via `crypto.randomUUID()`
     *   when omitted.
     * @returns The session object for the given ID.
     */
    session(id?: string): unknown {
      const sessionId = id ?? crypto.randomUUID();
      if (!sessions.has(sessionId)) {
        /** Per-session message history as simple role/content pairs. */
        const history: Array<{ role: 'user' | 'assistant'; content: string }> = [];

        const sessionObj: AgencySession = {
          id: sessionId,

          /**
           * Sends a user message through the agency strategy and appends the
           * user turn to session history, and the assistant turn when the run
           * answered with text.
           *
           * @param text - User message text.
           * @returns The aggregated strategy result.
           */
          async send(text: string): Promise<unknown> {
            history.push({ role: 'user', content: text });
            const result = await wrappedExecute(
              buildSessionPrompt(history.slice(0, -1), text),
              undefined,
              sessionId,
            );
            // An empty answer is no assistant turn, whether no seat answered or a seat returned no text: the history keeps
            // the user's message alone, and the next prompt carries no empty answer.
            const answer = (result.text as string) ?? '';
            if (answer !== '') history.push({ role: 'assistant', content: answer });
            return result;
          },

          /**
           * Streams a user message through the agency strategy, feeding prior
           * conversation history into the prompt — matching the behaviour of
           * `session.send()`.  The assistant turn is appended to history once
           * the full streamed text is resolved, and not when it is empty.
           *
           * @param text - User message text.
           * @returns A streaming result compatible with `StreamTextResult`.
           */
          stream(text: string): unknown {
            // Push the user turn before building the prompt so the prior
            // history (everything before the new turn) is included.
            history.push({ role: 'user', content: text });
            const fullPrompt = buildSessionPrompt(history.slice(0, -1), text);
            const streamResult = createStreamResult(fullPrompt, undefined, sessionId) as {
              text: Promise<string>;
              textStream: AsyncIterable<string>;
              fullStream: AsyncIterable<AgencyStreamPart>;
              usage: Promise<unknown>;
            };

            // Append the assistant reply to history once streaming resolves.
            streamResult.text.then((assistantText) => {
              if (assistantText !== '') history.push({ role: 'assistant', content: assistantText });
            }).catch(() => {
              // Ignore resolution failures — history will just lack this turn.
            });

            return streamResult;
          },

          /** Returns a snapshot of the session's conversation history. */
          messages(): Array<{ role: 'user' | 'assistant'; content: string }> {
            return [...history];
          },

          /**
           * Returns this session's usage totals, which the agency adds up in
           * memory as the session's runs report usage. `agency()` writes no
           * usage ledger.
           */
          async usage(): Promise<{ promptTokens: number; completionTokens: number; totalTokens: number; costUSD?: number }> {
            return { ...getSessionUsage(sessionUsage, sessionId) };
          },

          /** Clears all messages from this session's history. */
          clear(): void {
            history.length = 0;
          },
        };

        sessions.set(sessionId, sessionObj);
      }

      return sessions.get(sessionId);
    },

    /**
     * Returns the usage totals the agency adds up in memory as its runs report
     * usage: the whole agency's, or with `sessionId`, that session's.
     * `agency()` writes no usage ledger.
     */
    async usage(sessionId?: string): Promise<{ promptTokens: number; completionTokens: number; totalTokens: number; costUSD?: number }> {
      return sessionId
        ? { ...getSessionUsage(sessionUsage, sessionId) }
        : { ...agencyUsage };
    },

    /**
     * Tears down all sessions and closes any pre-built `Agent` instances passed
     * in `opts.agents`.
     */
    async close(): Promise<void> {
      sessions.clear();
      // Gracefully close any pre-built Agent instances in the roster.
      for (const agentOrConfig of Object.values(opts.agents)) {
        if (isAgent(agentOrConfig)) {
          await agentOrConfig.close?.();
        }
      }
    },

    /**
     * Exports this agency's configuration as a portable object.
     * @param metadata - Optional human-readable metadata to attach.
     * @param options - Redaction options; secrets are redacted unless `redactSecrets` is `false`.
     * @returns A portable {@link AgentExportConfig} object.
     */
    export(metadata?: AgentExportConfig['metadata'], options?: ExportAgentConfigOptions): AgentExportConfig {
      return exportAgentConfig(agentObj, metadata, options);
    },

    /**
     * Exports this agency's configuration as a pretty-printed JSON string.
     * @param metadata - Optional human-readable metadata to attach.
     * @param options - Redaction options; secrets are redacted unless `redactSecrets` is `false`.
     * @returns JSON string with 2-space indentation.
     */
    exportJSON(metadata?: AgentExportConfig['metadata'], options?: ExportAgentConfigOptions): string {
      return exportAgentConfigJSON(agentObj, metadata, options);
    },
  };

  // Stash the original config as non-enumerable properties so that
  // exportAgentConfig() can retrieve them without polluting the public API.
  Object.defineProperty(agentObj, '__config', {
    value: opts,
    enumerable: false,
    configurable: true,
  });

  // Separate stash for agency-specific fields (sub-agent roster, strategy).
  // Needed by the export system to distinguish agency from single agent.
  const agencySubAgentConfigs: Record<string, BaseAgentConfig | { prebuilt: true }> = {};
  for (const [name, agentOrConfig] of Object.entries(opts.agents)) {
    // A pre-built agent carries no exportable config; import refuses the marker.
    setOwn(agencySubAgentConfigs, name, isAgent(agentOrConfig) ? { prebuilt: true } : agentOrConfig);
  }
  agencyStreams.add(agentObj.stream);
  Object.defineProperty(agentObj, '__agencyConfig', {
    value: {
      agents: agencySubAgentConfigs,
      strategy: opts.strategy,
      adaptive: opts.adaptive,
      maxRounds: opts.maxRounds,
    },
    enumerable: false,
    configurable: true,
  });

  if (store) {
    /** Resume through the same strategy surface that started the saved pass. */
    (agentObj as AgencyInstance).resume = async (id, callOpts) => {
      const saved = await loadRun(store, id);
      if (pooled) saved.prompt = mask.text(saved.prompt);
      if (saved.mode === 'generate') {
        return await wrappedExecute(saved.prompt, callOpts, undefined, saved) as AgencyResult;
      }
      if (pooled) guardPerCallOptions(callOpts, 'pool');
      return createStreamResult(saved.prompt, callOpts, undefined, saved).result;
    };
  }

  // ---------------------------------------------------------------------------
  // listen() — voice WebSocket transport
  // ---------------------------------------------------------------------------

  /**
   * Optional loopback JSON-text listener. It performs no STT or TTS.
   * Binary frames receive audio_not_supported and close code 1003.
   * Use VoiceSessionFactory and its authenticated transport for spoken calls.
   */
  if (opts.voice?.enabled) {
    agentObj.listen = async (listenOpts?: { port?: number }): Promise<{ port: number; url: string; close: () => Promise<void> }> => {
      const { WebSocketServer } = await import('ws');
      const wss = new WebSocketServer({ port: listenOpts?.port ?? 0, host: '127.0.0.1', maxPayload: 65536 });
      await new Promise<void>((resolve, reject) => {
        const ready = (): void => { wss.off('error', failed); resolve(); };
        const failed = (error: Error): void => { wss.off('listening', ready); reject(error); };
        wss.once('listening', ready); wss.once('error', failed);
      });
      wss.on('error', () => { for (const client of wss.clients) client.terminate(); });
      wss.on('connection', (socket: WebSocket) => {
        let busy = false;
        socket.on('error', () => socket.terminate());
        const send = (value: unknown): void => {
          if (socket.readyState !== socket.OPEN) return;
          if (socket.bufferedAmount > 65536) { socket.close(1013, 'output unavailable'); return; }
          socket.send(JSON.stringify(value), (error) => { if (error) socket.terminate(); });
        };
        const error = (code: string, message: string): void => send({ error: { code, message } });
        socket.on('message', (data: RawData, isBinary: boolean) => {
          // A closing connection starts no work: ws still delivers the frames that arrive before the client's close
          // frame, such as a text frame sent right after a refused binary one.
          if (socket.readyState !== socket.OPEN) return;
          if (isBinary) {
            error('audio_not_supported', 'This listener accepts JSON text only. Use VoiceSessionFactory for audio.');
            socket.close(1003, 'audio_not_supported'); return;
          }
          let text: string;
          try {
            const input: unknown = JSON.parse(data.toString());
            if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('shape');
            const message = input as Record<string, unknown>;
            if (Object.keys(message).length !== 1 || typeof message.text !== 'string' || !message.text.trim() || message.text.length > 16384) throw new Error('shape');
            text = message.text;
          } catch { error('invalid_message', 'Send one JSON object with a non-empty text string, at most 16384 characters.'); return; }
          if (busy) { error('request_in_progress', 'Wait for the current text response.'); return; }
          busy = true;
          void (async () => {
            try {
              const result = await agentObj.generate(text);
              const output = typeof result === 'string' ? result : (result as { text?: unknown })?.text;
              if (typeof output !== 'string' || Buffer.byteLength(output, 'utf8') > 32768) {
                error('output_unavailable', 'Text response exceeds the listener limit.'); return;
              }
              send({ text: output });
            } catch { error('generation_failed', 'Text generation failed.'); }
            finally { busy = false; }
          })();
        });
      });
      const address = wss.address();
      if (!address || typeof address === 'string') { wss.close(); throw new Error('text listener address unavailable'); }
      let closing: Promise<void> | undefined;
      return { port: address.port, url: `ws://127.0.0.1:${address.port}`, close: () => {
        if (!closing) closing = new Promise<void>((resolve, reject) => {
          for (const client of wss.clients) client.terminate();
          wss.close((error) => { if (error) reject(error); else resolve(); });
        });
        return closing;
      } };
    };
  }

  // ---------------------------------------------------------------------------
  // connect() — channel adapter wiring
  // ---------------------------------------------------------------------------

  /**
   * When `opts.channels` names at least one channel, attach a `connect()`
   * method so the surface matches the full runtime. The lightweight
   * `agency()` constructs no channel adapters: `connect()` rejects with the
   * configured channel names instead of logging as if it had connected.
   * Channel wiring is done with `ChannelRouter` and the adapters in
   * `src/io/channels/`, standalone or inside the full runtime; this method
   * never does it.
   */
  const channelNames = Object.keys(opts.channels ?? {});
  if (channelNames.length > 0) {
    agentObj.connect = async (): Promise<void> => {
      throw new Error(
        `agency().connect() cannot connect ${channelNames.map((name) => `"${name}"`).join(', ')}: ` +
          'the lightweight agency() helper constructs no channel adapters, and this method always rejects. ' +
          'Wire channels with ChannelRouter and the adapters in src/io/channels (the Channels guide shows the ' +
          'standalone form), or run the full AgentOS runtime with its messaging-channel extension packs.',
      );
    };
  }

  // generate() resolves the finalized result and stream() carries `result`:
  // the types.ts Agent surface, with the result types AgencyInstance names.
  return agentObj as unknown as AgencyInstance;
}

// ---------------------------------------------------------------------------
// Internal session shape (not exported — callers receive `unknown`)
// ---------------------------------------------------------------------------

/** Internal shape for per-agency session state. */
interface AgencySession {
  readonly id: string;
  send(text: string): Promise<unknown>;
  stream(text: string): unknown;
  messages(): Array<{ role: 'user' | 'assistant'; content: string }>;
  usage(): Promise<{ promptTokens: number; completionTokens: number; totalTokens: number; costUSD?: number }>;
  clear(): void;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Validates {@link AgencyOptions} and throws {@link AgencyConfigError} when a
 * structural problem is detected.
 *
 * Checks performed:
 * - At least one agent must be defined in `opts.agents`.
 * - `emergent.enabled` requires `strategy === "hierarchical"` or `adaptive: true`.
 * - HITL approvals require a `handler` to be configured.
 * - `strategy: 'panel'` cannot be combined with `adaptive: true`.
 * - `parallel` and `debate` strategies require an agency-level `model` or `provider`
 *   for their synthesis step.
 * - `runtime`, the agency's and each config seat's (the panel's chair included), is `'legacy'` or `'gmi'` when
 *   set; `null` is unset.
 * - Each seat's `dependsOn`, config or pre-built, is a list of seat names when set; `null` is unset.
 *
 * An agency with a pool or a panel is checked further by `validatePoolOptions`.
 *
 * @param opts - The agency options to validate.
 * @throws {AgencyConfigError} On the first validation failure encountered.
 */
function validateAgencyOptions(opts: AgencyOptions): void {
  if (!opts.agents || Object.keys(opts.agents).length === 0) {
    throw new AgencyConfigError('agency() requires at least one agent in the agents roster');
  }

  // `runtime` is the config seats' default engine; anything else would reach agent() and be ignored there.
  if (!isRuntimeName(opts.runtime)) {
    throw new AgencyConfigError(`agency(): runtime must be 'legacy' or 'gmi', not ${printable(opts.runtime)}`);
  }
  // A seat's own runtime wins over the agency's, so a typo in it would run the seat on the legacy engine as silently.
  // A `dependsOn` that is not a list of seat names would be dropped, and the seat would run without its dependencies.
  const seats: Array<[string, unknown]> = [
    ...Object.entries(opts.agents),
    ...(opts.chair !== undefined && opts.chair !== false ? [['chair', opts.chair] as [string, unknown]] : []),
  ];
  for (const [name, seat] of seats) {
    if (seat === null || typeof seat !== 'object') continue;
    const runtime = isAgent(seat as Agent) ? undefined : (seat as { runtime?: unknown }).runtime;
    if (!isRuntimeName(runtime)) {
      throw new AgencyConfigError(`agency(): seat '${name}': runtime must be 'legacy' or 'gmi', not ${printable(runtime)}`);
    }
    const dependsOn = (seat as { dependsOn?: unknown }).dependsOn;
    if (dependsOn != null && !(Array.isArray(dependsOn) && dependsOn.every((dep) => typeof dep === 'string'))) {
      throw new AgencyConfigError(`agency(): seat '${name}': dependsOn must be a list of seat names, not ${printable(dependsOn)}`);
    }
  }

  if (opts.emergent?.enabled && opts.strategy !== 'hierarchical' && !opts.adaptive) {
    throw new AgencyConfigError(
      'emergent.enabled requires strategy "hierarchical" or adaptive: true',
    );
  }

  // If any HITL approval trigger is set, a handler must be provided.
  const approvals = opts.hitl?.approvals;
  const hasApprovalTrigger =
    approvals &&
    (
      (Array.isArray(approvals.beforeTool) && approvals.beforeTool.length > 0) ||
      (Array.isArray(approvals.beforeAgent) && approvals.beforeAgent.length > 0) ||
      approvals.beforeEmergent === true ||
      approvals.beforeReturn === true ||
      approvals.beforeStrategyOverride === true
    );

  if (hasApprovalTrigger && !opts.hitl?.handler) {
    throw new AgencyConfigError('HITL approvals configured but no handler provided');
  }

  // adaptive replaces the strategy with hierarchical, which has no health,
  // quorum, chair or deadline. The raw option is read, for every agency, so a
  // panel without a pool surface is rejected too.
  if (opts.strategy === 'panel' && opts.adaptive) {
    throw new AgencyConfigError('strategy "panel" cannot be combined with adaptive: true');
  }

  if (opts.strategy === 'parallel' && !opts.model && !opts.provider) {
    throw new AgencyConfigError(
      'Parallel strategy requires an agency-level model or provider for synthesis',
    );
  }

  if (opts.strategy === 'debate' && !opts.model && !opts.provider) {
    throw new AgencyConfigError(
      'Debate strategy requires an agency-level model or provider for synthesis',
    );
  }
}

/** Whether `value` is unset (`undefined` or `null`), `'legacy'` or `'gmi'`. */
function isRuntimeName(value: unknown): boolean {
  return value == null || value === 'legacy' || value === 'gmi';
}

/**
 * A value as a configuration error names it: JSON where JSON can print it, else its own text, else its tag. Never
 * throws, so a value JSON cannot print (a BigInt, a circular object), or one no conversion can (a revoked proxy), still
 * reaches the caller in an `AgencyConfigError`.
 */
function printable(value: unknown): string {
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'function') return 'a function';
  if (typeof value !== 'symbol') {
    try {
      const json = JSON.stringify(value);
      if (json !== undefined) return json;
    } catch {
      // Below: the value's own text.
    }
  }
  try {
    return String(value);
  } catch {
    // Below: its tag, which a revoked proxy refuses as well.
  }
  try {
    return Object.prototype.toString.call(value);
  } catch {
    return 'a value that cannot be printed';
  }
}

// ---------------------------------------------------------------------------
// Resource limit enforcement
// ---------------------------------------------------------------------------

function spendLimitError({ metric, value, limit }: NonNullable<RunLimit['breach']>): AgencyConfigError {
  const name = metric === 'maxTotalTokens' ? 'Token' : 'Cost';
  return markBudgetRefusal(new AgencyConfigError(`${name} limit exceeded: ${value} > ${limit}`));
}

/**
 * Checks whether the strategy result has breached any configured
 * {@link ResourceControls} limits.  Fires `callbacks.limitReached` when a
 * breach is detected, or throws {@link AgencyConfigError} when
 * `controls.onLimitReached` is `"error"`.
 *
 * @param controls - Active resource limit configuration.
 * @param result - Raw result object returned by the compiled strategy.
 * @param elapsedMs - Wall-clock milliseconds elapsed during execution.
 * @param callbacks - Optional callback map to fire `limitReached` events on.
 */
function checkLimits(
  controls: ResourceControls,
  result: Record<string, unknown>,
  elapsedMs: number,
  callbacks?: AgencyOptions['on'],
): void {
  const usage = result.usage as { totalTokens?: number; costUSD?: number } | undefined;
  const totalTokens = usage?.totalTokens ?? 0;
  const totalCostUSD = usage?.costUSD ?? 0;
  const agentCalls = result.agentCalls as unknown[] | undefined;
  const callCount = agentCalls?.length ?? 0;

  // Token limit check.
  if (controls.maxTotalTokens !== undefined && totalTokens > controls.maxTotalTokens) {
    if (controls.onLimitReached === 'error') {
      throw spendLimitError({ metric: 'maxTotalTokens', value: totalTokens, limit: controls.maxTotalTokens });
    }
    callbacks?.limitReached?.({
      metric: 'maxTotalTokens',
      value: totalTokens,
      limit: controls.maxTotalTokens,
      timestamp: Date.now(),
    });
  }

  // Duration limit check.
  if (controls.maxDurationMs !== undefined && elapsedMs > controls.maxDurationMs) {
    if (controls.onLimitReached === 'error') {
      throw new AgencyConfigError(
        `Duration limit exceeded: ${elapsedMs}ms > ${controls.maxDurationMs}ms`,
      );
    }
    callbacks?.limitReached?.({
      metric: 'maxDurationMs',
      value: elapsedMs,
      limit: controls.maxDurationMs,
      timestamp: Date.now(),
    });
  }

  // Agent call count limit check.
  if (controls.maxAgentCalls !== undefined && callCount > controls.maxAgentCalls) {
    if (controls.onLimitReached === 'error') {
      throw new AgencyConfigError(
        `Agent call limit exceeded: ${callCount} > ${controls.maxAgentCalls}`,
      );
    }
    callbacks?.limitReached?.({
      metric: 'maxAgentCalls',
      value: callCount,
      limit: controls.maxAgentCalls,
      timestamp: Date.now(),
    });
  }

  // Cost limit check.
  if (controls.maxCostUSD !== undefined && totalCostUSD > controls.maxCostUSD) {
    if (controls.onLimitReached === 'error') {
      throw spendLimitError({ metric: 'maxCostUSD', value: totalCostUSD, limit: controls.maxCostUSD });
    }
    callbacks?.limitReached?.({
      metric: 'maxCostUSD',
      value: totalCostUSD,
      limit: controls.maxCostUSD,
      timestamp: Date.now(),
    });
  }
}

type UsageTotals = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUSD?: number;
  /** Anthropic `cache_read_input_tokens`. Undefined when no source reported. */
  cacheReadTokens?: number;
  /** Anthropic `cache_creation_input_tokens`. Same undefined convention. */
  cacheCreationTokens?: number;
  /** Of the cache writes, those made with the longer lifetime (Anthropic's 1 hour, OpenAI's 12 hours). Same convention. */
  cacheCreationExtendedTokens?: number;
};

function emptyUsageTotals(): UsageTotals {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}

/** A finite number as it is, anything else (a count an adapter or a mask turned into a string, NaN) as undefined, so the totals' arithmetic reads numbers alone. */
function countOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function normalizeUsage(raw: unknown): UsageTotals {
  const usage = (raw as Partial<Record<keyof UsageTotals, unknown>> | undefined) ?? {};
  return {
    promptTokens: countOf(usage.promptTokens) ?? 0,
    completionTokens: countOf(usage.completionTokens) ?? 0,
    totalTokens: countOf(usage.totalTokens) ?? 0,
    costUSD: countOf(usage.costUSD),
    // Preserve cache-token fields from the source. Undefined stays
    // undefined so consumers distinguish "not reported" from "zero".
    cacheReadTokens: countOf(usage.cacheReadTokens),
    cacheCreationTokens: countOf(usage.cacheCreationTokens),
    cacheCreationExtendedTokens: countOf(usage.cacheCreationExtendedTokens),
  };
}

function addUsageTotals(target: UsageTotals, usage: UsageTotals): void {
  target.promptTokens += usage.promptTokens;
  target.completionTokens += usage.completionTokens;
  target.totalTokens += usage.totalTokens;
  if (typeof usage.costUSD === 'number') {
    target.costUSD = (target.costUSD ?? 0) + usage.costUSD;
  }
  if (typeof usage.cacheReadTokens === 'number') {
    target.cacheReadTokens = (target.cacheReadTokens ?? 0) + usage.cacheReadTokens;
  }
  if (typeof usage.cacheCreationTokens === 'number') {
    target.cacheCreationTokens = (target.cacheCreationTokens ?? 0) + usage.cacheCreationTokens;
  }
  if (typeof usage.cacheCreationExtendedTokens === 'number') {
    target.cacheCreationExtendedTokens = (target.cacheCreationExtendedTokens ?? 0) + usage.cacheCreationExtendedTokens;
  }
}

function getSessionUsage(
  usageMap: Map<string, UsageTotals>,
  sessionId: string,
): UsageTotals {
  if (!usageMap.has(sessionId)) {
    usageMap.set(sessionId, emptyUsageTotals());
  }
  return usageMap.get(sessionId)!;
}

// ---------------------------------------------------------------------------
// Guardrail helpers
// ---------------------------------------------------------------------------

/**
 * Normalizes the `guardrails` config into its structured form.
 *
 * When a plain `string[]` is supplied (backward-compat shorthand), it is
 * treated as output-only guardrails. An explicit {@link GuardrailsConfig}
 * is returned as-is.
 *
 * @param raw - The raw guardrails config value from {@link AgencyOptions}.
 * @returns A structured guardrails config, or `undefined` when not configured.
 */
function normalizeGuardrails(
  raw: AgencyOptions['guardrails'],
): { input?: string[]; output?: string[] } | undefined {
  if (!raw) return undefined;
  if (Array.isArray(raw)) return { output: raw };
  return raw;
}

/**
 * Reports each ID in `guardIds` as not evaluated and returns `text` unchanged.
 * No guardrail runs: `agency()` resolves no ID to a guardrail, so nothing is
 * blocked or sanitized and nothing is thrown. Each ID goes to
 * `callbacks.guardrailResult` with `passed: true`, `enforced: false` and
 * `action: 'allow'`.
 *
 * The function first imports AgentOS's guardrail module. When that import
 * fails, it logs a warning naming the skipped IDs and fires no event.
 *
 * @param text - The input or output text.
 * @param guardIds - Guardrail identifier strings.
 * @param direction - `"input"` or `"output"`, named in the warning.
 * @param callbacks - Optional callback map; each ID goes to `guardrailResult`.
 * @returns `text`, unchanged.
 */
async function runGuardrails(
  text: string,
  guardIds: string[],
  direction: 'input' | 'output',
  callbacks?: AgencyOptions['on'],
): Promise<string> {
  if (!guardIds.length) return text;

  try {
    const { ParallelGuardrailDispatcher: _ParallelGuardrailDispatcher, GuardrailAction: _GuardrailAction } = await import(
      '../safety/guardrails/index.js'
    );

    /*
     * Nothing from the module is used: no ID is resolved to a guardrail, so
     * the text is returned as it came.
     */
    const sanitizedText = text;

    for (const guardId of guardIds) {
      /* `enforced: false`: the guard was not evaluated. */
      callbacks?.guardrailResult?.({
        agent: '__agency__',
        guardrailId: guardId,
        passed: true,
        enforced: false,
        action: 'allow',
        timestamp: Date.now(),
      });
    }

    return sanitizedText;
  } catch {
    /*
     * The import of AgentOS's own guardrail module failed: log the skipped
     * IDs and return the text.
     */
    console.warn(
      `[AgentOS][Agency] Guardrail infrastructure not available; ` +
      `skipping ${direction} guardrails: [${guardIds.join(', ')}]`,
    );
    return text;
  }
}

// ---------------------------------------------------------------------------
// RAG context injection
// ---------------------------------------------------------------------------

/**
 * Returns `prompt` unchanged: `agency()` retrieves no context. With
 * `ragConfig.vectorStore` set it asks {@link retrieveRagContext}, which
 * returns `null`, and when `ragConfig.documents` lists a document it logs an
 * info message saying the documents are not used. The full runtime retrieves
 * through the retrieval augmentor that `AgentOSConfig.retrievalAugmentor` or
 * `AgentOSConfig.ragConfig` sets up.
 *
 * @param prompt - The user prompt.
 * @param ragConfig - RAG configuration from `AgencyOptions.rag`.
 * @returns `prompt`, unchanged.
 */
async function injectRagContext(prompt: string, ragConfig: RagConfig): Promise<string> {
  // A vector store is named: retrieveRagContext() returns null, so no context is added.
  if (ragConfig.vectorStore) {
    try {
      const ragContext = await retrieveRagContext(prompt, ragConfig);
      if (ragContext) {
        return `[Retrieved context]\n${ragContext}\n\n[User query]\n${prompt}`;
      }
    } catch {
      // RAG infrastructure not available — fail open and proceed without context.
    }
  }

  // Documents are listed: say that agency() does not use them.
  if (ragConfig.documents && ragConfig.documents.length > 0) {
    console.info(
      '[AgentOS][Agency] rag.documents is set, but agency() loads, indexes and retrieves no documents. ' +
      'Retrieval runs on the full AgentOS runtime, set up through AgentOSConfig.ragConfig or ' +
      'AgentOSConfig.retrievalAugmentor.',
    );
  }

  return prompt;
}

/**
 * Returns `null`. The lightweight `agency()` initialises no embedding manager
 * or vector store, so there is no store to query: `ragConfig.vectorStore`
 * names a provider, and nothing here opens it.
 *
 * @param _query - The text a retrieval would search for (unused).
 * @param _ragConfig - The RAG configuration (unused).
 * @returns `null`.
 */
async function retrieveRagContext(
  _query: string,
  _ragConfig: RagConfig,
): Promise<string | null> {
  // The full runtime sets up the embedding manager, vector stores and
  // retrieval augmentor (AgentOS.create() with AgentOSConfig.ragConfig, through
  // RagMemoryInitializer). Returning null leaves the prompt unchanged in
  // injectRagContext().
  return null;
}

// ---------------------------------------------------------------------------
// Structured output (Zod parsing)
// ---------------------------------------------------------------------------

/**
 * Appends a JSON schema hint to the prompt when structured output is configured.
 *
 * If the schema exposes a Zod `.shape` (for object schemas) or `.description`,
 * a human-readable description is appended. Otherwise a generic JSON instruction
 * is added to the prompt.
 *
 * @param prompt - The original prompt text.
 * @param schema - The Zod schema (typed as `unknown` to avoid a hard zod dep).
 * @returns The prompt with the schema hint appended.
 */
function appendSchemaHint(prompt: string, schema: unknown): string {
  const zodSchema = schema as { shape?: Record<string, unknown>; description?: string };
  let schemaDescription = '';

  if (zodSchema?.shape) {
    const keys = Object.keys(zodSchema.shape);
    schemaDescription = `an object with keys: ${keys.join(', ')}`;
  } else if (zodSchema?.description) {
    schemaDescription = zodSchema.description;
  }

  const hint = schemaDescription
    ? `\n\nRespond with valid JSON matching this schema: ${schemaDescription}. Output only the JSON object, no additional text.`
    : '\n\nRespond with valid JSON. Output only the JSON object, no additional text.';

  return prompt + hint;
}

/**
 * Extract the first complete JSON object from raw text using brace-matching.
 *
 * Walks the string respecting string quotes and escape sequences, so nested
 * braces inside string values do not confuse the parser. Far more reliable
 * than the `/\{[\s\S]*\}/` greedy regex, which fails when the LLM appends
 * commentary after a complete object (e.g. `{"a":1}\nHere's your world...`).
 *
 * @returns The parsed JSON value, or `undefined` if no valid object was found.
 */
function extractFirstJsonObject(text: string): unknown {
  if (!text) return undefined;

  const start = text.indexOf('{');
  if (start < 0) return undefined;

  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return parseJsonWithDistinctKeys(text.slice(start, i + 1));
        } catch {
          return undefined;
        }
      }
    }
  }

  return undefined;
}

/**
 * Attempts to parse the result text as JSON and validate it against a Zod
 * schema provided via `opts.output`.
 *
 * The parser handles three common LLM output patterns, in this order:
 * 1. Clean JSON — the entire text is valid JSON.
 * 2. JSON in a code fence — `\`\`\`json ... \`\`\`` wrapped blocks.
 * 3. JSON object embedded in prose — the first `{ ... }` block is extracted.
 *
 * JSON in which an object repeats a key does not parse, whichever pattern
 * found it: `JSON.parse` keeps only the key's last value, so the reply would
 * lose the others without a sign, and `generate()` repeats the run as for any
 * reply that does not match.
 *
 * @param text - The raw result text from the strategy execution.
 * @param schema - The Zod schema (typed as `unknown` to avoid a hard zod dep).
 * @returns The parsed and validated object, or `undefined` when no pattern
 *   parses and validates, or when `schema` has no `parse()`.
 */
function parseStructuredOutput(text: string, schema: unknown): unknown {
  const zodSchema = schema as { parse: (v: unknown) => unknown };
  if (typeof zodSchema?.parse !== 'function') return undefined;

  /* Attempt 1: direct JSON parse of the entire text (happy path). */
  try {
    const raw = parseJsonWithDistinctKeys(text);
    return zodSchema.parse(raw);
  } catch {
    /* Fall through to extraction heuristics. */
  }

  /* Attempt 2: strip markdown code fences (```json ... ``` or ``` ... ```). */
  const fenced = inlineFence(text);
  if (fenced) {
    try {
      const raw = parseJsonWithDistinctKeys(fenced);
      return zodSchema.parse(raw);
    } catch {
      /* Fall through to brace matching. */
    }
  }

  /* Attempt 3: brace-matched extraction of the first complete JSON object.
   * Handles trailing commentary and nested braces inside string values. */
  const extracted = extractFirstJsonObject(text);
  if (extracted !== undefined) {
    try {
      return zodSchema.parse(extracted);
    } catch {
      /* Validation failed — return undefined so caller can retry. */
    }
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Session prompt builder
// ---------------------------------------------------------------------------

function buildSessionPrompt(
  history: Array<{ role: 'user' | 'assistant'; content: string }>,
  text: string,
): string {
  if (history.length === 0) return text;
  const transcript = history
    .map((message) => `${message.role === 'user' ? 'User' : 'Assistant'}: ${message.content}`)
    .join('\n');
  return `${transcript}\nUser: ${text}`;
}

/** Save a refusal only when this approval or its post-approval check refused the output. */
async function maybeApproveFinalResult(
  opts: AgencyOptions,
  agencyName: string,
  result: Record<string, unknown>,
  elapsedMs: number,
  emitStreamPart?: (part: AgencyStreamPart) => void,
  run?: ReturnType<typeof openRun>,
): Promise<Record<string, unknown>> {
  run?.signal?.throwIfAborted();
  if (!opts.hitl?.approvals?.beforeReturn || !opts.hitl.handler) {
    return result;
  }

  const usage = normalizeUsage(result.usage);
  const request = {
    id: crypto.randomUUID(),
    type: 'output' as const,
    agent: agencyName,
    action: 'return',
    description: 'Approve the final agency response before returning it.',
    details: {
      output: (result.text as string) ?? '',
    },
    context: {
      agentCalls: ((result.agentCalls as AgentCallRecord[] | undefined) ?? []),
      totalTokens: usage.totalTokens,
      totalCostUSD: usage.costUSD ?? 0,
      elapsedMs,
    },
  };

  opts.on?.approvalRequested?.(run ? copyApprovalRequest(request) : request);
  emitStreamPart?.({ type: 'approval-requested', request: run ? copyApprovalRequest(request) : request });
  // The callback can cancel the request. Once asked, the approver's answer stands.
  run?.signal?.throwIfAborted();
  const decision = await resolveApprovalDecision(opts.hitl, run ? copyApprovalRequest(request) : request);
  opts.on?.approvalDecided?.(copyDecision(decision));
  emitStreamPart?.({
    type: 'approval-decided',
    requestId: request.id,
    approved: decision.approved,
  });

  if (!decision.approved) {
    if (run) await run.end();
    throw new AgencyConfigError(
      decision.reason
        ? `Final output rejected by HITL: ${decision.reason}`
        : 'Final output rejected by HITL',
    );
  }

  // The text the caller receives when the approval replaces the final text:
  // the replacement goes through the agency's output guardrails, as the
  // strategy's text did in finalizeExecutionResult(), before the check below
  // reads it.
  const replacement =
    typeof decision.modifications?.output === 'string'
      ? await runGuardrails(
          decision.modifications.output,
          normalizeGuardrails(opts.guardrails)?.output ?? [],
          'output',
          opts.on,
        )
      : undefined;

  // --- Post-approval guardrail override ---
  // Even after HITL approves, run guardrails as a final safety net. The
  // check reads the strategy's text, and the replacement beside it when the
  // approval carries one, so a replacement the check blocks is refused as a
  // blocked final text is. A replacement does not clear a strategy text the
  // check blocks: stream() has streamed that text before the approval was
  // asked for, and under sequential, graph and review-loop the result's call
  // records still hold it.
  if (decision.approved && opts.hitl.guardrailOverride !== false) {
    const postGuardrails = opts.hitl.postApprovalGuardrails ?? ['pii-redaction', 'code-safety'];
    const output = (result.text as string) ?? '';
    const overrideResult = await runPostApprovalGuardrails(
      'return',
      replacement === undefined ? { output } : { output, returned: replacement },
      postGuardrails,
      opts.on,
    );
    if (!overrideResult.passed) {
      opts.on?.guardrailHitlOverride?.({
        guardrailId: overrideResult.guardrailId!,
        reason: overrideResult.reason!,
        toolName: 'return',
        timestamp: Date.now(),
      });
      if (run) await run.end();
      throw new AgencyConfigError(
        `Guardrail overrode HITL approval for final output — ${overrideResult.guardrailId}: ${overrideResult.reason}`,
      );
    }
  }

  return replacement === undefined ? result : { ...result, text: replacement };
}

// ---------------------------------------------------------------------------
// Post-approval guardrail override
// ---------------------------------------------------------------------------

/**
 * Result of a post-approval check.
 *
 * Contains the blocking check's ID and reason when the override fires.
 */
export interface GuardrailHitlOverrideResult {
  /** Whether every check passed (the approved action may proceed). */
  passed: boolean;
  /** The ID of the check that blocked (when `passed` is `false`). */
  guardrailId?: string;
  /** Human-readable reason for the block. */
  reason?: string;
}

/**
 * Runs the post-approval checks after an approval handler approves a tool
 * call, an agent run or the final output.
 *
 * The checks are two fixed pattern checks inside `agency()`, `code-safety`
 * and `pii-redaction`, not the guardrail packs: any other ID passes. They
 * run in the order `guardrailIds` lists them, each over one text,
 * `Tool: <toolName>` and then `Arguments:` with `args` as JSON, and the
 * first that matches returns `passed: false` with its ID and reason; the
 * caller then overrides the approval. A check that throws is skipped. The
 * final output is checked as the strategy produced it and, when the
 * approval's `modifications.output` replaces it, as the replacement the
 * caller receives, after the agency's output guardrails have read it; a
 * replacement does not clear a strategy text a check blocks.
 *
 * @param toolName - The approved tool's name, `agent:<name>` for an agent
 *   approval, or `return` for the final output.
 * @param args - The tool call's arguments; for an agent, `{ input }` with the
 *   strategy's input, plus `sent`, the text the agent is sent, when the
 *   approval's instructions were appended to it, and `parts`, the task and
 *   the other agents' output the strategy built the input from, each on its
 *   own, under sequential (after its first agent), graph, review-loop and
 *   debate and for the panel's chair; for the final output, `{ output }` with
 *   the strategy's text, plus `returned`, the approval's replacement, when it
 *   carries one.
 * @param guardrailIds - Ordered list of check IDs to run.
 * @param callbacks - Optional event callback map; each check's result goes to
 *   `guardrailResult`.
 * @returns A result indicating whether every check passed.
 */
export async function runPostApprovalGuardrails(
  toolName: string,
  args: Record<string, unknown>,
  guardrailIds: string[],
  callbacks?: AgencyOptions['on'],
): Promise<GuardrailHitlOverrideResult> {
  if (!guardrailIds.length) {
    return { passed: true };
  }

  /*
   * Serialize the tool call context into a single text payload that the
   * guardrail can evaluate. This includes the tool name and a JSON dump
   * of the arguments so pattern-matching guardrails (e.g., code-safety
   * checking for `rm -rf`) can inspect the full picture.
   */
  const payload = `Tool: ${toolName}\nArguments: ${JSON.stringify(args, null, 2)}`;

  // A notification never changes the decision: a callback that throws is
  // written as `agency.callback_failed`, never its message (a callback can
  // throw back the arguments it was shown), and a block is returned whatever
  // the callback did.
  const notify = (event: GuardrailEvent): void => {
    callAgencyCallback('guardrailResult', () => callbacks?.guardrailResult?.(event));
  };

  for (const guardId of guardrailIds) {
    let result: { action: 'allow' | 'block'; reason?: string };
    try {
      /*
       * Guardrail evaluation is intentionally lightweight here. Each
       * guardrail ID is passed to a stub evaluator that pattern-matches
       * the payload text. In a full runtime the IDs would be resolved
       * against a guardrail registry.
       */
      result = evaluatePostApprovalGuardrail(guardId, payload);
    } catch {
      /*
       * Individual guardrail failure is non-fatal — fail open for that
       * specific guardrail but continue checking the remaining ones.
       */
      console.warn(
        `[Guardrail] Post-approval guardrail "${guardId}" threw for tool "${toolName}" — skipping`,
      );
      continue;
    }

    if (result.action === 'block') {
      const reason = result.reason ?? `Blocked by guardrail ${guardId}`;
      console.warn(
        `[Guardrail] Overrode HITL approval for tool "${toolName}" — ${guardId}: ${reason}`,
      );

      notify({
        agent: '__agency__',
        guardrailId: guardId,
        passed: false,
        enforced: true,
        action: 'block',
        reason,
        timestamp: Date.now(),
      });

      return { passed: false, guardrailId: guardId, reason };
    }

    // Non-blocking result: notify and continue to the next guardrail.
    notify({
      agent: '__agency__',
      guardrailId: guardId,
      passed: true,
      enforced: true,
      action: result.action,
      timestamp: Date.now(),
    });
  }

  return { passed: true };
}

/** Match an input file followed by a device output on the same line as the input value. */
function writesToDevice(payload: string): boolean {
  let input = false;
  for (const part of payload.matchAll(/(dd\s+if=)|(of=\/dev)|[\r\n\u2028\u2029]/gi)) {
    if (part[1]) input = true;
    else if (!part[2]) input = false;
    else if (input) return true;
  }
  return false;
}

/**
 * The built-in post-approval checks.
 *
 * - `code-safety` — blocks a payload that matches one of its destructive
 *   command and statement patterns (e.g., `rm -rf /`, `DROP TABLE`,
 *   `format C:`). Two of them match a statement only at the end of a text:
 *   `rm -rf .`, and a `DELETE FROM <table>` with nothing after the table but
 *   whitespace and a semicolon. The payload holds its texts as JSON, where a
 *   text ends at its closing quote and a line break or a tab inside it is
 *   written `\n` or `\t`, so both read those as the whitespace they stand
 *   for, and a statement with whitespace after it still ends its text. Both
 *   read a run of whitespace once, in time linear in its length.
 * - `pii-redaction` — blocks a payload that contains what looks like an
 *   unredacted SSN or credit card number.
 *
 * Any other ID passes (allow).
 *
 * @param guardId - The check's identifier.
 * @param payload - The serialized text to check.
 * @returns An action/reason pair.
 */
function evaluatePostApprovalGuardrail(
  guardId: string,
  payload: string,
): { action: 'allow' | 'block'; reason?: string } {
  switch (guardId) {
    case 'code-safety': {
      /*
       * Destructive shell pattern detector.
       * Catches common high-damage commands that should almost never be
       * auto-approved without human review.
       */
      const destructivePatterns = [
        /rm\s+-rf\s+\//i,
        /rm\s+-rf\s+~\//i,
        /rm\s+-rf\s+\*/i,
        // `rm -rf .` before a quote, whitespace (a line break or a tab
        // escaped in JSON included), a slash, or the end.
        /rm\s+-rf\s+\.(?:["'\s/]|\\[nrt]|$)/i,
        /rm\s+-rf\s+\.\//i,
        /mkfs\./i,
        { test: writesToDevice, source: String.raw`dd\s+if=.*of=\/dev` },
        /:(){ :\|:& };:/,
        /DROP\s+TABLE/i,
        /DROP\s+DATABASE/i,
        /TRUNCATE\s+TABLE/i,
        // A `DELETE FROM <table>` that ends its line, with whitespace and a
        // semicolon after the table at most. A semicolon right after the
        // table is part of `\S+`, and one apart from it has whitespace before
        // it, so no run of whitespace can be split two ways and a long run is
        // read once.
        /DELETE\s+FROM\s+\S+(?:\s+;)?\s*$/im,
        // The same statement at the end of a text in the JSON payload, with
        // whitespace, real or escaped, before the text's closing quote. The
        // table is read as JSON characters (an escaped quote is part of a
        // quoted name), never as whitespace or a semicolon, so the parts of
        // the pattern never overlap.
        /DELETE\s+FROM\s+(?:[^\s;"\\]|\\[^nrt])+(?:\s|\\[nrt])*(?:;(?:\s|\\[nrt])*)?",?$/im,
        /format\s+[A-Z]:/i,
        />\s*\/dev\/sd[a-z]/i,
        /chmod\s+-R\s+777\s+\//i,
        /kill\s+-9\b/i,
        /shutdown\s/i,
        /reboot\b/i,
      ];

      for (const pattern of destructivePatterns) {
        if (pattern.test(payload)) {
          return {
            action: 'block',
            reason: `detected destructive pattern: ${pattern.source}`,
          };
        }
      }
      return { action: 'allow' };
    }

    case 'pii-redaction': {
      /*
       * Simple PII pattern detector.
       * Blocks payloads containing unredacted SSNs or credit card numbers.
       */
      const piiPatterns = [
        { pattern: /\b\d{3}-\d{2}-\d{4}\b/, label: 'SSN' },
        { pattern: /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/, label: 'credit card number' },
      ];

      for (const { pattern, label } of piiPatterns) {
        if (pattern.test(payload)) {
          return {
            action: 'block',
            reason: `detected unredacted ${label}`,
          };
        }
      }
      return { action: 'allow' };
    }

    default:
      /*
       * Unknown guardrail ID — pass-through until a registry resolver is
       * wired. This ensures forward compatibility when new guardrail IDs
       * are added to configuration before their implementations exist.
       */
      return { action: 'allow' };
  }
}
