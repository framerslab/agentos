/**
 * @module ParallelGuardrailDispatcher
 *
 * Two-phase parallel guardrail dispatcher that separates sanitizers
 * (sequential, order-dependent) from classifiers (parallel, independent).
 *
 * **Phase 1 (Sequential):** Guardrails with `config.canSanitize === true`
 * or `config.sequential === true` run one-at-a-time in registration order.
 * Each sanitizer receives the cumulative output of all preceding sanitizers.
 * A BLOCK here short-circuits the entire pipeline, so a screen that asks to
 * run first keeps the text it refuses from every phase 2 guard. A SANITIZE
 * from a phase 1 guard without `canSanitize` is downgraded to FLAG.
 *
 * **Phase 2 (Parallel):** Remaining guardrails run concurrently via
 * `Promise.allSettled`. They receive the fully-sanitized text from Phase 1.
 * If any Phase 2 guardrail returns SANITIZE, it is **downgraded to FLAG**
 * because concurrent sanitization would produce non-deterministic results.
 *
 * The final outcome uses "worst-wins" aggregation:
 * BLOCK (severity 3) > FLAG (severity 2) > ALLOW (severity 0).
 *
 * @example
 * ```typescript
 * import { ParallelGuardrailDispatcher } from '@framers/agentos/safety/guardrails';
 *
 * const outcome = await ParallelGuardrailDispatcher.evaluateInput(
 *   [piiRedactor, toxicityClassifier, policyGuard],
 *   userInput,
 *   guardrailContext,
 * );
 * ```
 */
import type { AgentOSInput } from '../../api/types/AgentOSInput';
import {
  type AgentOSResponse,
  AgentOSResponseChunkType,
  type AgentOSFinalResponseChunk,
  isActionableToolCallRequestChunk,
  isToolCallRequestChunk,
} from '../../api/types/AgentOSResponse';
import {
  GuardrailAction,
  type GuardrailContext,
  type GuardrailEvaluationResult,
  type GuardrailOutputPayload,
  type GuardrailOutputPreflightResult,
  type IGuardrailService,
} from './IGuardrailService';
import type {
  GuardrailInputOutcome,
  GuardrailOutputOptions,
  GuardrailOutputVerdict,
  GuardrailPreflightEntryState,
} from './guardrailDispatcher';
import {
  computePreflightEvidenceDigest,
  serializeEvaluation,
  withGuardrailMetadata,
  createGuardrailBlockedStream,
  guardrailOutcomeOf,
  hasEvaluateOutput,
  isGuardrailHold,
} from './guardrailDispatcher';
import {
  extractPremiseGuardOutcome,
  mergePremiseGuardOutcome,
  type TurnPremiseGuardOutcome,
} from './builtin/PremiseContradictionGuardrail';
import { preflightFailureBlockOf, settledPreflight } from './requiredGuardrails';
import { renderPlainText } from '../../api/runtime/turnFinalResponse';
import { sanitizedFinalResponse } from './sanitizedFinalResponse';
import { listedErrorFields, safeWord } from '../../core/logging/events.js';
import { carryGuardFailure, markGuardFailure } from './guardFailure';
import { guardrailLog } from './log.js';
import { readerLeft } from '../../utils/interruptibleStream.js';

// ---------------------------------------------------------------------------
// Severity map used by worstAction — SANITIZE is excluded because it is
// always downgraded to FLAG before reaching the aggregator.
// ---------------------------------------------------------------------------

/** @internal Numeric severity for each guardrail action. Higher = worse. */
const ACTION_SEVERITY: Record<GuardrailAction, number> = {
  [GuardrailAction.ALLOW]: 0,
  [GuardrailAction.SANITIZE]: 1, // only used as tiebreaker — should not appear in Phase 2
  [GuardrailAction.FLAG]: 2,
  [GuardrailAction.BLOCK]: 3,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Synthetic BLOCK returned when a fail-closed guardrail throws or times out. `metadata.cause` says which, and
 * `metadata.guardrailId` names the guard when it has an id.
 */
function guardrailErrorBlock(reason: string, cause: 'error' | 'timeout', svc: IGuardrailService): GuardrailEvaluationResult {
  return markGuardFailure({
    action: GuardrailAction.BLOCK,
    reason,
    reasonCode: 'GUARDRAIL_ERROR',
    metadata: { failClosed: true, cause, ...(svc.id ? { guardrailId: svc.id } : {}) },
  });
}

const GUARDRAIL_TIMEOUT = Symbol('guardrail-timeout');
const READER_LEFT = Symbol('reader-left');

/**
 * Settles when a stream's reader leaves, so that a guard which does not read its signal keeps nobody waiting.
 * `forget` takes the listener off a signal that outlives the evaluation.
 */
function whenReaderLeaves(stop: AbortSignal | undefined): { left: Promise<typeof READER_LEFT>; forget: () => void } {
  let forget = (): void => undefined;
  const left = new Promise<typeof READER_LEFT>((resolve) => {
    if (!stop) return;
    const tell = (): void => {
      if (readerLeft(stop)) resolve(READER_LEFT);
    };
    stop.addEventListener('abort', tell, { once: true });
    forget = () => stop.removeEventListener('abort', tell);
    tell();
  });
  return { left, forget };
}

/** The stage a guard judges at, as the `guardrail.*` events name it. */
type GuardrailEventStage = 'input' | 'output' | 'tool_call';

/** One `guardrail.failed` line. `error` is absent for a timeout; `blocks` says whether the failure keeps the content back. */
function failed(
  svc: IGuardrailService,
  stage: GuardrailEventStage,
  cause: 'error' | 'timeout',
  error?: unknown,
  blocks = svc.config?.failClosed === true,
): void {
  guardrailLog.warn('guardrail.failed', {
    guardrailId: safeWord(svc.id), stage, posture: blocks ? 'closed' : 'open', cause,
    ...(cause === 'error' ? listedErrorFields(error) : {}),
  });
}

/**
 * Race a guard's evaluation against its `config.timeoutMs`.
 *
 * Without a timeout (undefined / 0) the evaluation is awaited as it is. On a
 * timeout or a throw the guard's `config.failClosed` decides: a synthetic BLOCK
 * when it is set, else `null` (fail-open). Either way one `guardrail.failed`
 * line names the guard, the stage and the cause, and never the error's message.
 *
 * @param fn    - The async function to execute
 * @param svc   - The guard whose evaluation it is
 * @param stage - The stage the guard judges at
 * @param stop  - The stream's signal: an evaluation its leaving reader cut short is waited for no longer and decided
 *   the same way, and is no failure of the guard to report
 * @param canBlock - `false` for a guard whose BLOCK the caller turns into a FLAG, so its failure is logged as `open`
 * @returns The evaluation result, a synthetic BLOCK, or `null`
 */
export async function callWithTimeout(
  fn: (deadlineSignal?: AbortSignal) => Promise<GuardrailEvaluationResult | null>,
  svc: IGuardrailService,
  stage: GuardrailEventStage,
  stop?: AbortSignal,
  canBlock = true,
): Promise<GuardrailEvaluationResult | null> {
  const timeoutMs = svc.config?.timeoutMs;
  const failClosed = svc.config?.failClosed;
  const blocks = failClosed === true && canBlock;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reader = whenReaderLeaves(stop);
  const cutShort = (): GuardrailEvaluationResult | null =>
    failClosed ? guardrailErrorBlock('Guardrail evaluation was cut short', 'error', svc) : null;
  try {
    if (!timeoutMs || timeoutMs <= 0) {
      const answer = await Promise.race([fn(), reader.left]);
      return answer === READER_LEFT ? cutShort() : answer;
    }

    // Race the evaluation against a timeout sentinel — kept distinct from a
    // guard that legitimately resolves `null` (= ALLOW), so a timeout can be
    // handled per the fail-closed policy. The race does not stop the
    // evaluation: at the deadline the signal handed to it is aborted, so a
    // guard that reads it starts nothing more once nobody waits for it.
    const deadline = new AbortController();
    const result = await Promise.race([
      fn(deadline.signal),
      reader.left,
      new Promise<typeof GUARDRAIL_TIMEOUT>((resolve) => {
        // the timeout settles first: a guard that answers from an abort listener cannot win the race
        timer = setTimeout(() => { resolve(GUARDRAIL_TIMEOUT); deadline.abort(); }, timeoutMs);
      }),
    ]);

    if (result === READER_LEFT) {
      deadline.abort();
      return cutShort();
    }
    if (result === GUARDRAIL_TIMEOUT) {
      if (!readerLeft(stop)) failed(svc, stage, 'timeout', undefined, blocks);
      return failClosed ? guardrailErrorBlock('Guardrail evaluation timed out', 'timeout', svc) : null;
    }

    return result;
  } catch (error) {
    if (!readerLeft(stop)) failed(svc, stage, 'error', error, blocks);
    return failClosed ? guardrailErrorBlock('Guardrail evaluation threw an error', 'error', svc) : null;
  } finally {
    clearTimeout(timer);
    reader.forget();
  }
}

/**
 * Determine the worst (highest-severity) action from a list of evaluations.
 *
 * Returns `GuardrailAction.ALLOW` when the list is empty.
 *
 * @param evaluations - Non-empty array of evaluation results
 * @returns The action with the highest severity
 */
function worstAction(evaluations: GuardrailEvaluationResult[]): GuardrailAction {
  if (evaluations.length === 0) {
    return GuardrailAction.ALLOW;
  }

  let worst = evaluations[0].action;
  for (let i = 1; i < evaluations.length; i++) {
    const candidate = evaluations[i].action;
    if (ACTION_SEVERITY[candidate] > ACTION_SEVERITY[worst]) {
      worst = candidate;
    }
  }
  return worst;
}

/** Evaluations answered in phase order, put back in the order their guards were registered, as a picker reads them. */
function inRegistrationOrder(evaluations: GuardrailEvaluationResult[], order: number[]): GuardrailEvaluationResult[] {
  return evaluations.map((evaluation, k) => ({ evaluation, at: order[k] })).sort((a, b) => a.at - b.at).map(({ evaluation }) => evaluation);
}

/** Phase 1 holds the guards that can sanitize and the guards that ask to run first. */
function runsInPhaseOne(svc: IGuardrailService): boolean {
  return svc.config?.canSanitize === true || svc.config?.sequential === true;
}

/** Of one phase's settled evaluations: the first BLOCK without a hold, else the first hold, else nothing. */
function decidingBlock(evaluations: readonly GuardrailEvaluationResult[]): GuardrailEvaluationResult | undefined {
  return evaluations.find((e) => e.action === GuardrailAction.BLOCK && !isGuardrailHold(e)) ?? evaluations.find((e) => isGuardrailHold(e));
}

/** The verdict fields a block's notification carries beside its text fields. */
function blockVerdictOf(evaluation: GuardrailEvaluationResult): Pick<GuardrailOutputVerdict, 'action' | 'guardrailId' | 'reasonCode' | 'hold'> {
  return { action: GuardrailAction.BLOCK, guardrailId: guardrailIdOf(evaluation), reasonCode: evaluation.reasonCode, ...(isGuardrailHold(evaluation) ? { hold: evaluation.hold } : {}) };
}

/**
 * If a Phase 2 guardrail, or a phase 1 guardrail without `canSanitize` (one
 * that only asks to run first), returns SANITIZE, downgrade it to FLAG and
 * write one `guardrail.sanitize_downgraded` line. Concurrent sanitization is
 * non-deterministic so we refuse it.
 *
 * @param evaluation - The raw evaluation from Phase 2
 * @param svc        - The guard that answered it
 * @param stage      - The stage the guard judged at
 * @returns The (potentially downgraded) evaluation
 */
function downgradePhase2Sanitize(
  evaluation: GuardrailEvaluationResult,
  svc: IGuardrailService,
  stage: 'input' | 'output',
): GuardrailEvaluationResult {
  if (evaluation.action !== GuardrailAction.SANITIZE) {
    return evaluation;
  }

  guardrailLog.warn('guardrail.sanitize_downgraded', { guardrailId: safeWord(svc.id), stage });

  return {
    ...evaluation,
    action: GuardrailAction.FLAG,
    reason: evaluation.reason
      ? `${evaluation.reason} [downgraded from SANITIZE]`
      : 'SANITIZE downgraded to FLAG in parallel phase',
  };
}

/**
 * A guard cannot rewrite a tool call: a SANITIZE on a TOOL_CALL_REQUEST chunk
 * is applied as a BLOCK that keeps the guard's reason, so the call never goes
 * out in a form no guard approved. A `hold` the SANITIZE carried was ignored,
 * so the BLOCK is a refusal, not a hold. One `guardrail.sanitize_downgraded`
 * line names the guard.
 *
 * @param evaluation - The raw evaluation of a tool-call chunk
 * @param svc        - The guard that answered it
 * @returns The evaluation, with a SANITIZE turned into a BLOCK
 */
export function sanitizeOfToolCallAsBlock(
  evaluation: GuardrailEvaluationResult,
  svc: IGuardrailService,
): GuardrailEvaluationResult {
  if (evaluation.action !== GuardrailAction.SANITIZE) {
    return evaluation;
  }

  guardrailLog.warn('guardrail.sanitize_downgraded', { guardrailId: safeWord(svc.id), stage: 'tool_call' });

  const { modifiedText: _modifiedText, hold: _hold, ...rest } = evaluation;
  return {
    ...rest,
    action: GuardrailAction.BLOCK,
    reason: evaluation.reason
      ? `${evaluation.reason} [SANITIZE of a tool call applied as BLOCK]`
      : 'SANITIZE of a tool call applied as BLOCK: a tool call cannot be rewritten',
  };
}

const holdIgnoredFor = new Set<string>();
const holdIgnoredByUnnamed = new WeakSet<IGuardrailService>();
/**
 * Writes `guardrail.hold_ignored` the first time a guard answers a hold on an action other than BLOCK. A guard with an
 * id is remembered by it (at most 256 ids); one without is remembered as the object it is, though its line says `unknown`.
 */
function noteIgnoredHold(evaluation: GuardrailEvaluationResult, svc: IGuardrailService, stage: GuardrailEventStage): void {
  if (evaluation.hold === undefined || evaluation.hold === null || evaluation.action === GuardrailAction.BLOCK) return;
  const guardrailId = safeWord(svc.id);
  if (guardrailId === 'unknown') {
    if (holdIgnoredByUnnamed.has(svc)) return;
    holdIgnoredByUnnamed.add(svc);
  } else {
    if (holdIgnoredFor.has(guardrailId) || holdIgnoredFor.size >= 256) return;
    holdIgnoredFor.add(guardrailId);
  }
  guardrailLog.warn('guardrail.hold_ignored', { guardrailId, stage });
}

/** A guardrail that evaluates tool calls, with its place in the registration order. */
interface ToolCallGuard {
  svc: IGuardrailService;
  registrationIndex: number;
}

/**
 * The verdict of the guardrails that evaluate tool calls on one TOOL_CALL_REQUEST chunk: the blocking evaluation, or
 * every evaluation of a chunk they pass.
 */
export type GuardrailToolCallVerdict =
  | { outcome: 'block'; evaluation: GuardrailEvaluationResult }
  | { outcome: 'pass'; evaluations: GuardrailEvaluationResult[] };

/** The services that evaluate tool calls: they implement `evaluateOutput` and set `config.evaluateToolCalls`. */
function toolCallGuardsOf(services: IGuardrailService[]): ToolCallGuard[] {
  const guards: ToolCallGuard[] = [];
  services.forEach((svc, registrationIndex) => {
    if (hasEvaluateOutput(svc) && svc.config?.evaluateToolCalls === true) {
      guards.push({ svc, registrationIndex });
    }
  });
  return guards;
}

/**
 * The tool-call guards over one TOOL_CALL_REQUEST chunk. The guards with
 * `config.sequential` answer first, one at a time in registration order, and
 * the first BLOCK among them (a SANITIZE counts as one) is the verdict before
 * any other guard is called. The rest run in parallel; once every guard has
 * answered, returns the first BLOCK without a hold by registration order, else
 * the first hold, or every evaluation of a chunk they pass.
 */
/** Optional turn evidence forwarded into output guardrail evaluations. */
type OutputGuardrailEvidenceFields = Pick<GuardrailOutputPayload, 'userMessage' | 'memoryContext' | 'recentHistory' | 'structured'>;

const INTERNAL_GUARDRAIL_META_KEYS: ReadonlySet<string> = new Set([
  '__guardrailMemoryContext',
  '__guardrailRecentHistory',
]);

function stripInternalGuardrailMetadata(chunk: AgentOSResponse): AgentOSResponse | null {
  const meta = (chunk as { updates?: Record<string, unknown> }).updates;
  if (!meta || typeof meta !== 'object') return chunk;
  const keys = Object.keys(meta);
  if (!keys.some((k) => INTERNAL_GUARDRAIL_META_KEYS.has(k))) {
    return chunk;
  }
  const publicUpdates: Record<string, unknown> = {};
  let publicCount = 0;
  for (const key of keys) {
    if (!INTERNAL_GUARDRAIL_META_KEYS.has(key)) {
      publicUpdates[key] = meta[key];
      publicCount += 1;
    }
  }
  if (publicCount === 0) {
    return null;
  }
  return {
    ...(chunk as any),
    updates: publicUpdates,
  } as AgentOSResponse;
}

/** Combine an optional per-guard deadline signal with an optional caller abort signal without leaking listeners. */
function withCombinedAbortSignal<T>(
  deadlineSignal: AbortSignal | undefined,
  callerSignal: AbortSignal | undefined,
  run: (signal?: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!callerSignal) return run(deadlineSignal);
  if (!deadlineSignal) return run(callerSignal);
  const controller = new AbortController();
  if (deadlineSignal.aborted) {
    controller.abort(deadlineSignal.reason);
    return run(controller.signal);
  }
  if (callerSignal.aborted) {
    controller.abort(callerSignal.reason);
    return run(controller.signal);
  }
  const onDeadline = (): void => {
    callerSignal.removeEventListener('abort', onCaller);
    controller.abort(deadlineSignal.reason);
  };
  const onCaller = (): void => {
    deadlineSignal.removeEventListener('abort', onDeadline);
    controller.abort(callerSignal.reason);
  };
  deadlineSignal.addEventListener('abort', onDeadline, { once: true });
  callerSignal.addEventListener('abort', onCaller, { once: true });
  return run(controller.signal).finally(() => {
    deadlineSignal.removeEventListener('abort', onDeadline);
    callerSignal.removeEventListener('abort', onCaller);
  });
}

async function evaluateToolCallGuards(
  guards: ToolCallGuard[],
  context: GuardrailContext,
  chunk: AgentOSResponse,
  ragSources: GuardrailOutputPayload['ragSources'],
  pickBlock?: GuardrailOutputOptions['pickBlock'],
  evidence?: OutputGuardrailEvidenceFields,
  callerAbortSignal?: AbortSignal,
): Promise<GuardrailToolCallVerdict> {
  const pick = pickBlock ?? decidingBlock;
  const slots: (GuardrailEvaluationResult | null)[] = new Array(guards.length).fill(null);
  const settle = (j: number, result: PromiseSettledResult<GuardrailEvaluationResult | null>): GuardrailEvaluationResult | null => {
    const { svc } = guards[j];
    if (result.status === 'rejected') {
      failed(svc, 'tool_call', 'error', result.reason);
      return null;
    }
    if (!result.value) {
      return null;
    }
    noteIgnoredHold(result.value, svc, 'tool_call');
    const evaluation = stampGuardrailId(sanitizeOfToolCallAsBlock(result.value, svc), svc);
    slots[j] = evaluation;
    return evaluation;
  };
  const call = ({ svc }: ToolCallGuard): Promise<GuardrailEvaluationResult | null> =>
    callWithTimeout(
      (deadlineSignal) =>
        withCombinedAbortSignal(deadlineSignal, callerAbortSignal, (signal) =>
          svc.evaluateOutput!({
            context,
            chunk,
            ragSources,
            ...(signal ? { deadlineSignal: signal } : {}),
            ...(evidence?.userMessage !== undefined ? { userMessage: evidence.userMessage } : {}),
            ...(evidence?.memoryContext !== undefined ? { memoryContext: evidence.memoryContext } : {}),
            ...(evidence?.recentHistory !== undefined ? { recentHistory: evidence.recentHistory } : {}),
            ...(evidence?.structured !== undefined ? { structured: evidence.structured } : {}),
          }),
        ),
      svc,
      'tool_call',
      callerAbortSignal,
    );

  // Screens first: a call one of them refuses reaches no other guard.
  for (let j = 0; j < guards.length; j++) {
    if (guards[j].svc.config?.sequential !== true) continue;
    const [result] = await Promise.allSettled([call(guards[j])]);
    const evaluation = settle(j, result);
    if (evaluation?.action === GuardrailAction.BLOCK) {
      // a caller's picker is shown the screen's BLOCK after every answer before it; it ends the evaluation whatever
      // the picker answers
      return { outcome: 'block', evaluation: pick(slots.filter(Boolean) as GuardrailEvaluationResult[]) ?? evaluation };
    }
  }

  const rest = guards.map((guard, j) => ({ guard, j })).filter(({ guard }) => guard.svc.config?.sequential !== true);
  const results = await Promise.allSettled(rest.map(({ guard }) => call(guard)));
  results.forEach((result, k) => settle(rest[k].j, result));

  const evaluations = slots.filter(Boolean) as GuardrailEvaluationResult[];
  // Every guard has answered: a refusal outranks a hold wherever it sits in registration order, unless the caller picks.
  const block = pick(evaluations);
  if (block) {
    return { outcome: 'block', evaluation: block };
  }

  return { outcome: 'pass', evaluations };
}

/**
 * The verdict field naming the calls a block withheld from the caller: the
 * calls of an actionable tool-call chunk (`executionMode: 'external'`), which
 * the runtime saved a pause for. Any other chunk names none.
 */
function withheldCallsOf(chunk: AgentOSResponse): Pick<GuardrailOutputVerdict, 'toolCallIds'> {
  return isActionableToolCallRequestChunk(chunk) ? { toolCallIds: chunk.toolCalls.map((call) => call.id) } : {};
}

// ---------------------------------------------------------------------------
// ParallelGuardrailDispatcher
// ---------------------------------------------------------------------------

/**
 * Stateless two-phase parallel guardrail dispatcher.
 *
 * All methods are static — no instantiation needed. The class exists purely
 * as a namespace to keep the two public entry points grouped.
 */
export class ParallelGuardrailDispatcher {
  // -----------------------------------------------------------------------
  // evaluateInput
  // -----------------------------------------------------------------------

  /**
   * Evaluate user input through registered guardrails using two-phase execution.
   *
   * **Phase 1 (Sequential — sanitizers):**
   * Guardrails with `config.canSanitize === true` or `config.sequential === true`
   * run one-at-a-time in registration order. Each sees (and, with `canSanitize`,
   * may modify) the cumulative sanitized input. A BLOCK result short-circuits
   * immediately — Phase 2 never runs.
   *
   * **Phase 2 (Parallel — classifiers):**
   * All remaining guardrails run concurrently via `Promise.allSettled` on
   * the text produced by Phase 1. A Phase 2 SANITIZE is downgraded to FLAG.
   *
   * **Aggregation:** worst-wins (BLOCK > FLAG > ALLOW). The singular
   * `evaluation` field is set to the first BLOCK without a hold, else the
   * first hold, else the worst-severity evaluation, else the last evaluation
   * by registration order. `outcome` says what the evaluations amount to: a
   * refusal outranks a hold, and a hold outranks the rest.
   *
   * @param services  - Array of guardrail services (already normalized)
   * @param input     - User input to evaluate
   * @param context   - Conversational context for policy decisions
   * @returns Outcome with sanitized input and all evaluations in registration order
   */
  static async evaluateInput(
    services: IGuardrailService[],
    input: AgentOSInput,
    context: GuardrailContext,
  ): Promise<GuardrailInputOutcome> {
    if (services.length === 0) {
      return { sanitizedInput: input, evaluations: [], outcome: 'allow' };
    }

    // -- Partition into sanitizers (Phase 1) and parallel classifiers (Phase 2)
    const sanitizers: IGuardrailService[] = [];
    const parallel: { svc: IGuardrailService; registrationIndex: number }[] = [];

    for (let i = 0; i < services.length; i++) {
      const svc = services[i];
      if (runsInPhaseOne(svc)) {
        sanitizers.push(svc);
      } else {
        parallel.push({ svc, registrationIndex: i });
      }
    }

    // Pre-allocate evaluation slots so results appear in registration order.
    // null slots are compacted away at the end.
    const evaluationSlots: (GuardrailEvaluationResult | null)[] = new Array(services.length).fill(null);

    let sanitizedInput = input;

    // -----------------------------------------------------------------
    // Phase 1: Sequential sanitizers
    // -----------------------------------------------------------------
    for (let i = 0; i < services.length; i++) {
      const svc = services[i];
      // Only Phase 1 services (sanitizers and screens that run first) run sequentially
      if (!runsInPhaseOne(svc)) {
        continue;
      }

      if (!svc.evaluateInput) {
        continue;
      }

      let evaluation = await callWithTimeout(
        (deadlineSignal) => svc.evaluateInput!({ context, input: sanitizedInput, ...(deadlineSignal ? { deadlineSignal } : {}) }),
        svc,
        'input',
      );

      if (!evaluation) {
        continue;
      }

      noteIgnoredHold(evaluation, svc, 'input');
      // a guard that only asks to run first cannot rewrite: its SANITIZE is a FLAG, as a phase 2 guard's is
      if (svc.config?.canSanitize !== true) evaluation = downgradePhase2Sanitize(evaluation, svc, 'input');
      evaluationSlots[i] = evaluation;

      // BLOCK in Phase 1 short-circuits everything — Phase 2 never runs
      if (evaluation.action === GuardrailAction.BLOCK) {
        const evaluations = evaluationSlots.filter(Boolean) as GuardrailEvaluationResult[];
        return { sanitizedInput, evaluation, evaluations, outcome: guardrailOutcomeOf(evaluations) };
      }

      // SANITIZE: update the running sanitized input for the next sanitizer
      if (evaluation.action === GuardrailAction.SANITIZE && evaluation.modifiedText !== undefined) {
        sanitizedInput = {
          ...sanitizedInput,
          textInput: evaluation.modifiedText,
        };
      }
    }

    // -----------------------------------------------------------------
    // Phase 2: Parallel classifiers
    // -----------------------------------------------------------------
    if (parallel.length > 0) {
      const settled = await Promise.allSettled(
        parallel.map(({ svc }) => {
          if (!svc.evaluateInput) {
            return Promise.resolve(null);
          }

          return callWithTimeout(
            (deadlineSignal) => svc.evaluateInput!({ context, input: sanitizedInput, ...(deadlineSignal ? { deadlineSignal } : {}) }),
            svc,
            'input',
          );
        }),
      );

      // Slot results back into registration order
      for (let j = 0; j < parallel.length; j++) {
        const outcome = settled[j];
        if (outcome.status === 'rejected') {
          failed(parallel[j].svc, 'input', 'error', outcome.reason);
          continue;
        }

        let evaluation = outcome.value;
        if (!evaluation) {
          continue;
        }

        noteIgnoredHold(evaluation, parallel[j].svc, 'input');
        // Downgrade SANITIZE → FLAG in Phase 2
        evaluation = downgradePhase2Sanitize(evaluation, parallel[j].svc, 'input');

        evaluationSlots[parallel[j].registrationIndex] = evaluation;
      }
    }

    // -----------------------------------------------------------------
    // Aggregate: compact slots, pick "evaluation" (singular)
    // -----------------------------------------------------------------
    const evaluations = evaluationSlots.filter(Boolean) as GuardrailEvaluationResult[];

    if (evaluations.length === 0) {
      return { sanitizedInput, evaluations: [], outcome: 'allow' };
    }

    // The singular evaluation: the first BLOCK without a hold, else the first hold, else the worst action, else the last.
    const outcome = guardrailOutcomeOf(evaluations);
    const block = decidingBlock(evaluations);
    if (block) {
      return { sanitizedInput, evaluation: block, evaluations, outcome };
    }

    const worst = worstAction(evaluations);
    // Find the first evaluation matching worst severity
    const worstEval = evaluations.find((e) => e.action === worst) ?? evaluations.at(-1)!;

    return {
      sanitizedInput,
      evaluation: worstEval,
      evaluations,
      outcome,
    };
  }

  // -----------------------------------------------------------------------
  // evaluateToolCall
  // -----------------------------------------------------------------------

  /**
   * Evaluate one TOOL_CALL_REQUEST chunk with the guardrails that evaluate
   * tool calls (`config.evaluateToolCalls`), as {@link wrapOutput} evaluates
   * the tool-call chunks of a stream: the guards with `config.sequential`
   * first, one at a time, and a BLOCK among them ends the evaluation; the rest
   * in parallel, a SANITIZE applied as a BLOCK, the first refusal in
   * registration order the verdict, else the first hold. Services without the
   * flag are not called.
   *
   * @param services   - Array of guardrail services (already normalized)
   * @param context    - Conversational context for policy decisions
   * @param chunk      - The tool-call chunk to evaluate
   * @param ragSources - RAG sources to pass to the guardrails, when the caller has them
   * @param pickBlock  - Picks which evaluation blocks the call, as {@link GuardrailOutputOptions.pickBlock} does for
   *                     a reply. Default: the first BLOCK without a hold, else the first hold.
   * @returns The blocking evaluation, or every evaluation of a chunk the guardrails pass
   */
  static async evaluateToolCall(
    services: IGuardrailService[],
    context: GuardrailContext,
    chunk: AgentOSResponse,
    ragSources?: GuardrailOutputPayload['ragSources'],
    pickBlock?: GuardrailOutputOptions['pickBlock'],
    abortSignal?: AbortSignal,
  ): Promise<GuardrailToolCallVerdict> {
    return evaluateToolCallGuards(toolCallGuardsOf(services), context, chunk, ragSources, pickBlock, undefined, abortSignal);
  }

  // -----------------------------------------------------------------------
  // wrapOutput
  // -----------------------------------------------------------------------

  /**
   * Wrap a response stream with two-phase guardrail filtering.
   *
   * Partitions services into four groups (once, up front). "Phase 1" is a
   * guard with `canSanitize` or `sequential`; a SANITIZE from one without
   * `canSanitize` is downgraded to FLAG.
   * 1. **Streaming sanitizers** (phase 1 and `evaluateStreamingChunks`)
   * 2. **Streaming parallel** classifiers (`evaluateStreamingChunks`, not phase 1)
   * 3. **Final sanitizers** (every phase 1 guard)
   * 4. **Final parallel** classifiers (the rest with `evaluateOutput`)
   *
   * For each TEXT_DELTA chunk: Phase 1 runs streaming sanitizers sequentially
   * (with per-service rate limiting), then Phase 2 runs streaming classifiers
   * in parallel.
   *
   * For each isFinal chunk: Phase 1 runs final sanitizers sequentially, then
   * Phase 2 runs final classifiers in parallel. All services with
   * `evaluateOutput` participate in final evaluation.
   *
   * For each non-final TOOL_CALL_REQUEST chunk: the services whose config sets
   * `evaluateToolCalls` run in parallel on the chunk as the stream carries it.
   * A SANITIZE is applied as a BLOCK, since a tool call cannot be rewritten; a
   * BLOCK ends the stream with the verdict in place of the chunk. Services
   * without the flag never receive a tool-call chunk. A block that withholds
   * an actionable call (`executionMode: 'external'`), on its chunk or on
   * the text before it, names the call ids in the verdict's
   * `toolCallIds`.
   *
   * A BLOCK in either phase terminates the stream immediately with an error
   * chunk, or with a final response holding the guard's `replacementText`.
   *
   * @param services  - Array of guardrail services (already normalized)
   * @param context   - Conversational context for policy decisions
   * @param stream    - Source response stream to filter
   * @param options   - Stream options and input evaluations to embed
   * @returns Wrapped async generator with guardrail filtering applied
   */
  static async *wrapOutput(
    services: IGuardrailService[],
    context: GuardrailContext,
    stream: AsyncGenerator<AgentOSResponse, void, undefined>,
    options: GuardrailOutputOptions,
  ): AsyncGenerator<AgentOSResponse, void, undefined> {
    if (services.length === 0) {
      for await (const chunk of stream) {
        if (chunk.type === AgentOSResponseChunkType.METADATA_UPDATE) {
          const stripped = stripInternalGuardrailMetadata(chunk);
          if (!stripped) continue;
          yield stripped;
          continue;
        }
        yield chunk;
      }
      return;
    }

    // -- Partition into 4 groups once --------------------------------
    /** Streaming sanitizers: Phase 1 for TEXT_DELTA chunks */
    const streamingSanitizers: { svc: IGuardrailService; registrationIndex: number }[] = [];
    /** Streaming classifiers: Phase 2 for TEXT_DELTA chunks */
    const streamingParallel: { svc: IGuardrailService; registrationIndex: number }[] = [];
    /** Final sanitizers: Phase 1 for isFinal chunks */
    const finalSanitizers: { svc: IGuardrailService; registrationIndex: number }[] = [];
    /** Final classifiers: Phase 2 for isFinal chunks */
    const finalParallel: { svc: IGuardrailService; registrationIndex: number }[] = [];
    /** Active output services for this turn after `shouldEvaluateOutputForTurn` cue gating */
    const activeOutputServices: IGuardrailService[] = [];
    /** Tool-call guards: the services that opted in to TOOL_CALL_REQUEST chunks */
    const toolCallGuards = toolCallGuardsOf(services);

    for (let i = 0; i < services.length; i++) {
      const svc = services[i];
      if (!hasEvaluateOutput(svc)) {
        continue;
      }

      const appliesToTurn =
        options.userMessage === undefined ||
        typeof svc.shouldEvaluateOutputForTurn !== 'function' ||
        svc.shouldEvaluateOutputForTurn(options.userMessage);
      if (!appliesToTurn) {
        continue;
      }

      activeOutputServices.push(svc);

      const isStreaming = svc.config?.evaluateStreamingChunks === true;
      // phase 1 of output: the guards that can sanitize and the guards that ask to run first
      const isSanitizer = runsInPhaseOne(svc);

      if (isStreaming && isSanitizer) {
        streamingSanitizers.push({ svc, registrationIndex: i });
      } else if (isStreaming && !isSanitizer) {
        streamingParallel.push({ svc, registrationIndex: i });
      }

      // All active services with evaluateOutput participate in final evaluation
      if (isSanitizer) {
        finalSanitizers.push({ svc, registrationIndex: i });
      } else {
        finalParallel.push({ svc, registrationIndex: i });
      }
    }

    // -- Metadata from input evaluation --------------------------------
    const serializedInputEvaluations = (options.inputEvaluations ?? []).map(serializeEvaluation);
    let inputMetadataApplied = serializedInputEvaluations.length === 0;

    // -- Per-service rate limiting for streaming evaluation -------------
    const streamingEvaluationCounts = new Map<string, number>();

    // -- Live RAG-source state (updated from stream chunks) -----------------
    // The GMI emits retrieved chunks as a METADATA_UPDATE early in the turn
    // (right after retrieval, before the LLM call). The FINAL_RESPONSE chunk
    // also carries the same sources. Track them here so per-chunk
    // evaluateOutput calls see the live state, not just the initial option.
    let currentRagSources = options.ragSources;
    let currentMemoryContext = options.memoryContext;
    let currentRecentHistory = options.recentHistory;

    const currentOutputEvidence = (): OutputGuardrailEvidenceFields => ({
      ...(options.userMessage !== undefined ? { userMessage: options.userMessage } : {}),
      ...(currentMemoryContext !== undefined ? { memoryContext: currentMemoryContext } : {}),
      ...(currentRecentHistory !== undefined ? { recentHistory: currentRecentHistory } : {}),
      ...(options.structured !== undefined ? { structured: options.structured } : {}),
    });

    // -- Hold mode & concurrent Stage-A preflight / ~500 ms micro-buffer ----
    const hold = options.holdUntilFinal === true && activeOutputServices.length > 0;
    let held: AgentOSResponse[] = [];
    let alreadyStreamed = options.alreadyStreamed === true;
    let microBufferExceeded = options.microBufferExceeded === true;
    let currentDraftStreamed = options.alreadyStreamed === true;
    let currentDraftMicroBufferExceeded = options.microBufferExceeded === true;

    const preflightGuards = activeOutputServices.filter((svc) => typeof svc.preflightOutput === 'function');
    const allActiveSupportPreflight =
      preflightGuards.length > 0 && preflightGuards.length === activeOutputServices.length;
    // Co-registered PII safety rule: if ANY active output guard lacks `preflightOutput()`
    // (or whole-reply evaluation explicitly disables micro-buffer early release), enter FullHold
    // so zero unredacted deltas ever leak while preflight-capable guards still run concurrently.
    const otherGuardsRequireFullHold =
      hold && (!allActiveSupportPreflight || options.disableMicroBufferEarlyRelease === true);

    const DEFAULT_MICRO_BUFFER_MS = 500;
    let effectiveMicroBufferMs = DEFAULT_MICRO_BUFFER_MS;
    let hasExplicitMicroBuffer = false;
    for (const svc of preflightGuards) {
      const candidate = svc.config?.microBufferMs;
      if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0) {
        effectiveMicroBufferMs = hasExplicitMicroBuffer
          ? Math.min(effectiveMicroBufferMs, Math.floor(candidate))
          : Math.floor(candidate);
        hasExplicitMicroBuffer = true;
      }
    }
    const effectiveOverflow: 'flush_and_flag' | 'hold' = preflightGuards.some(
      (svc) => svc.config?.microBufferOverflow === 'hold' || svc.config?.failClosed === true,
    )
      ? 'hold'
      : 'flush_and_flag';

    type MicroBufferState =
      | 'PreflightPending'
      | 'MicroBuffering'
      | 'Passthrough'
      | 'OverflowFlushed'
      | 'HoldingForFinal';

    let bufferState: MicroBufferState = 'PreflightPending';
    let firstDeltaAt: number | undefined;

    const preflightStates = new Map<IGuardrailService, { digest: string; entry: GuardrailPreflightEntryState }>();
    let currentBatchDigest: string | undefined;
    let currentBatchId = 0;
    let aggregatedPreflight: Promise<'release' | 'hold'> | undefined;
    let settledPreflightDecision: 'release' | 'hold' | undefined;

    /** Full-content Stage-A preflight reuse key; any change in memory, RAG content, or history invalidates reuse. */
    const evidenceDigestOf = (): string =>
      computePreflightEvidenceDigest(currentMemoryContext, currentRagSources, currentRecentHistory);
    const initialEvidenceDigest = computePreflightEvidenceDigest(
      options.memoryContext,
      options.ragSources,
      options.recentHistory,
    );

    const runLocalPreflight = (svc: IGuardrailService): GuardrailPreflightEntryState => {
      let handle: unknown;
      let failureBlock: GuardrailEvaluationResult | undefined;
      let failedOpen = false;
      const closed = svc.config?.failClosed === true;
      const timeoutMs = svc.config?.timeoutMs;

      const decisionPromise = (async (): Promise<'release' | 'hold'> => {
        const deadline = timeoutMs && timeoutMs > 0 ? new AbortController() : undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const reader = whenReaderLeaves(options.abortSignal);
        try {
          const invokePreflight = (): Promise<GuardrailOutputPreflightResult | null> =>
            withCombinedAbortSignal(deadline?.signal, options.abortSignal, (signal) =>
              svc.preflightOutput!({
                context,
                ...(options.userMessage !== undefined ? { userMessage: options.userMessage } : {}),
                ...(currentMemoryContext !== undefined ? { memoryContext: currentMemoryContext } : {}),
                ...(currentRagSources !== undefined ? { ragSources: currentRagSources } : {}),
                ...(currentRecentHistory !== undefined ? { recentHistory: currentRecentHistory } : {}),
                ...(options.structured !== undefined ? { structured: options.structured } : {}),
                ...(options.lookupMemory !== undefined ? { lookupMemory: options.lookupMemory } : {}),
                ...(signal ? { deadlineSignal: signal } : {}),
              }),
            );

          const answer = await Promise.race([
            invokePreflight(),
            reader.left,
            ...(timeoutMs && timeoutMs > 0
              ? [new Promise<typeof GUARDRAIL_TIMEOUT>((resolve) => {
                  timer = setTimeout(() => {
                    resolve(GUARDRAIL_TIMEOUT);
                    deadline?.abort();
                  }, timeoutMs);
                })]
              : []),
          ]);
          // A reader that left waits for no guard. Its text stays held, as after a guard that failed.
          if (answer === READER_LEFT) {
            if (closed) failureBlock = guardrailErrorBlock('Guardrail evaluation was cut short', 'error', svc);
            else failedOpen = true;
            return closed ? 'hold' : 'release';
          }
          const raw: GuardrailOutputPreflightResult | null | typeof GUARDRAIL_TIMEOUT = answer;

          if (raw === GUARDRAIL_TIMEOUT) {
            failed(svc, 'output', 'timeout');
            if (closed) {
              failureBlock = guardrailErrorBlock('Guardrail evaluation timed out', 'timeout', svc);
              return 'hold';
            }
            failedOpen = true;
            return 'release';
          }

          const validated = settledPreflight(raw, svc.id, closed);
          if (!validated) {
            return 'release';
          }
          const wrappedFailure = preflightFailureBlockOf(validated.handle, svc.id);
          if (wrappedFailure) {
            failureBlock = wrappedFailure;
            return 'hold';
          }
          if (validated.handle !== undefined) {
            handle = validated.handle;
          }
          return validated.decision;
        } catch (error) {
          if (!readerLeft(options.abortSignal)) failed(svc, 'output', 'error', error);
          if (closed) {
            failureBlock = guardrailErrorBlock('Guardrail evaluation threw an error', 'error', svc);
            return 'hold';
          }
          failedOpen = true;
          return 'release';
        } finally {
          if (timer !== undefined) clearTimeout(timer);
          reader.forget();
        }
      })();

      return {
        decisionPromise,
        getHandle: () => handle,
        getFailureBlock: () => failureBlock,
        isFailedOpen: () => failedOpen,
      };
    };

    const startOrGetPreflightFor = (svc: IGuardrailService, digest: string): GuardrailPreflightEntryState => {
      const preStarted = options.preflightEntries?.get(svc);
      if (preStarted && (preStarted.digest ?? initialEvidenceDigest) === digest) {
        return preStarted;
      }
      if (options.premiseCoordinator) {
        const coordinated = options.premiseCoordinator.getOrStartPreflight(svc, {
          memoryContext: currentMemoryContext,
          ragSources: currentRagSources,
          lookupMemory: options.lookupMemory,
        });
        if (coordinated) {
          return {
            digest: coordinated.digest,
            decisionPromise: coordinated.decisionPromise,
            getHandle: () => coordinated.handle,
            getFailureBlock: () => coordinated.timedOutOrErrorBlock,
            isFailedOpen: () => Boolean(coordinated.failedOpen),
          };
        }
      }
      const existing = preflightStates.get(svc);
      if (existing && existing.digest === digest) {
        return existing.entry;
      }
      const entry = runLocalPreflight(svc);
      preflightStates.set(svc, { digest, entry });
      return entry;
    };

    const ensureAllPreflightsStarted = (): Promise<'release' | 'hold'> | undefined => {
      if (preflightGuards.length === 0) return undefined;
      const digest = evidenceDigestOf();
      if (aggregatedPreflight && currentBatchDigest === digest) {
        return aggregatedPreflight;
      }
      if (
        currentBatchDigest !== undefined &&
        currentBatchDigest !== digest &&
        (bufferState === 'Passthrough' || bufferState === 'OverflowFlushed')
      ) {
        bufferState = 'PreflightPending';
        firstDeltaAt = undefined;
      }
      currentBatchDigest = digest;
      currentBatchId += 1;
      const batchId = currentBatchId;
      settledPreflightDecision = undefined;
      const entries = preflightGuards.map((svc) => startOrGetPreflightFor(svc, digest));
      const batchPromise = new Promise<'release' | 'hold'>((resolve) => {
        let remaining = entries.length;
        let resolved = false;
        for (const entry of entries) {
          void entry.decisionPromise.then((decision) => {
            if (resolved) return;
            if (decision === 'hold') {
              resolved = true;
              resolve('hold');
              return;
            }
            remaining -= 1;
            if (remaining <= 0) {
              resolved = true;
              resolve('release');
            }
          });
        }
      });
      void batchPromise.then((decision) => {
        if (currentBatchId === batchId) {
          settledPreflightDecision = decision;
        }
      });
      aggregatedPreflight = batchPromise;
      return batchPromise;
    };

    if (
      preflightGuards.length > 0 &&
      (options.preflightEntries !== undefined ||
        options.memoryContext !== undefined ||
        options.ragSources !== undefined ||
        Boolean(options.recentHistory?.length))
    ) {
      ensureAllPreflightsStarted();
    }

    const resolvePreflightBeforeFinal = async (
      svc: IGuardrailService,
    ): Promise<{ failureBlock?: GuardrailEvaluationResult; preflightHandle?: unknown }> => {
      if (typeof svc.preflightOutput !== 'function') {
        return {};
      }
      const entry = startOrGetPreflightFor(svc, evidenceDigestOf());
      await entry.decisionPromise;
      const failBlock = entry.getFailureBlock?.();
      if (failBlock) {
        return { failureBlock: failBlock };
      }
      if (entry.isFailedOpen?.()) {
        return {};
      }
      const preflightHandle = entry.getHandle();
      return preflightHandle !== undefined ? { preflightHandle } : {};
    };

    const invokeOutput = async (
      svc: IGuardrailService,
      chunkForEval: AgentOSResponse,
      deadlineSignal?: AbortSignal,
      isFinalEval = false,
      preflightHandle?: unknown,
      evalState?: { alreadyStreamed: boolean; microBufferExceeded: boolean },
    ): Promise<GuardrailEvaluationResult | null> => {
      const effectiveStreamed = evalState ? evalState.alreadyStreamed : alreadyStreamed;
      const effectiveExceeded = evalState ? evalState.microBufferExceeded : microBufferExceeded;
      const coordinatorStructured =
        isFinalEval && options.structured === undefined && options.premiseCoordinator?.isStructured()
          ? true
          : undefined;
      return withCombinedAbortSignal(deadlineSignal, options.abortSignal, (signal) =>
        svc.evaluateOutput!({
          context,
          chunk: chunkForEval,
          ragSources: currentRagSources,
          ...currentOutputEvidence(),
          ...(coordinatorStructured ? { structured: true } : {}),
          ...(isFinalEval && preflightHandle !== undefined ? { preflightHandle } : {}),
          ...(isFinalEval && effectiveStreamed ? { alreadyStreamed: true } : {}),
          ...(isFinalEval && effectiveExceeded ? { microBufferExceeded: true } : {}),
          ...(options.lookupMemory !== undefined ? { lookupMemory: options.lookupMemory } : {}),
          ...(signal ? { deadlineSignal: signal } : {}),
        }),
      );
    };

    // Which evaluation of a phase ends the reply: the caller's picker, else the first refusal, else the first hold.
    const pick = options.pickBlock ?? decidingBlock;

    const notify = async (verdict: GuardrailOutputVerdict): Promise<void> => {
      if (!options.onVerdict) return;
      try {
        await options.onVerdict(verdict);
      } catch (error) {
        guardrailLog.warn('guardrail.verdict_callback_failed', listedErrorFields(error));
      }
    };

    /**
     * The final guards over one final chunk: Phase 1 sanitizers in order,
     * then Phase 2 classifiers in parallel. Returns the first BLOCK, or the
     * chunk as the sanitizers left it with every evaluation attached.
     */
    const evaluateFinal = async (
      chunkIn: AgentOSResponse,
      evalState?: { alreadyStreamed: boolean; microBufferExceeded: boolean },
    ): Promise<
      | { outcome: 'block'; evaluation: GuardrailEvaluationResult; evaluations: GuardrailEvaluationResult[] }
      | {
          outcome: 'pass';
          chunk: AgentOSResponse;
          sanitized: boolean;
          worst: GuardrailAction;
          evaluations: GuardrailEvaluationResult[];
        }
    > => {
      const outputEvaluations: GuardrailEvaluationResult[] = [];
      // the registration index of each answer, so the picker and the metadata read them in registration order
      const outputOrder: number[] = [];
      let workingChunk = chunkIn;
      let sanitized = false;

      // Phase 1: sequential final sanitizers
      for (const { svc, registrationIndex } of finalSanitizers) {
        if (!svc.evaluateOutput) {
          continue;
        }

        const pre = await resolvePreflightBeforeFinal(svc);
        const raw = pre.failureBlock
          ? pre.failureBlock
          : await callWithTimeout(
              (deadlineSignal) =>
                invokeOutput(svc, workingChunk, deadlineSignal, true, pre.preflightHandle, evalState),
              svc,
              'output',
              options.abortSignal,
            );

        if (!raw) {
          continue;
        }

        noteIgnoredHold(raw, svc, 'output');
        let evaluation = stampGuardrailId(raw, svc);
        // a guard that only asks to run first cannot rewrite: its SANITIZE is a FLAG, as a phase 2 guard's is
        if (svc.config?.canSanitize !== true) evaluation = downgradePhase2Sanitize(evaluation, svc, 'output');
        outputEvaluations.push(evaluation);
        outputOrder.push(registrationIndex);

        // BLOCK terminates the stream; a caller's picker is shown it after what the guards before it answered
        if (evaluation.action === GuardrailAction.BLOCK) {
          const ordered = inRegistrationOrder(outputEvaluations, outputOrder);
          return { outcome: 'block', evaluation: pick(ordered) ?? evaluation, evaluations: ordered };
        }

        // SANITIZE: modify every text field of the final response, or the textDelta
        if (evaluation.action === GuardrailAction.SANITIZE && evaluation.modifiedText !== undefined) {
          sanitized = true;
          if (workingChunk.type === AgentOSResponseChunkType.FINAL_RESPONSE) {
            workingChunk = sanitizedFinalResponse(workingChunk as AgentOSFinalResponseChunk, evaluation.modifiedText);
          } else {
            workingChunk = {
              ...(workingChunk as any),
              textDelta: evaluation.modifiedText,
            };
          }
        }
      }

      // Phase 2: parallel final classifiers
      if (finalParallel.length > 0) {
        const tasks = finalParallel.map(({ svc, registrationIndex }) => {
          if (!svc.evaluateOutput) {
            return Promise.resolve({ evaluation: null, registrationIndex, svc });
          }

          return resolvePreflightBeforeFinal(svc).then((pre) => {
            if (pre.failureBlock) {
              return { evaluation: pre.failureBlock, registrationIndex, svc };
            }
            return callWithTimeout(
              (deadlineSignal) =>
                invokeOutput(svc, workingChunk, deadlineSignal, true, pre.preflightHandle, evalState),
              svc,
              'output',
              options.abortSignal,
            ).then((evaluation) => ({ evaluation, registrationIndex, svc }));
          });
        });

        const results = await Promise.allSettled(tasks);

        for (let k = 0; k < results.length; k++) {
          const result = results[k];
          if (result.status === 'rejected') {
            failed(finalParallel[k].svc, 'output', 'error', result.reason);
            continue;
          }

          const { evaluation: rawEvaluation, svc, registrationIndex } = result.value;
          if (!rawEvaluation) {
            continue;
          }

          noteIgnoredHold(rawEvaluation, svc, 'output');
          // Downgrade SANITIZE → FLAG in Phase 2
          const evaluation = stampGuardrailId(downgradePhase2Sanitize(rawEvaluation, svc, 'output'), svc);
          outputEvaluations.push(evaluation);
          outputOrder.push(registrationIndex);
        }

        // A BLOCK terminates the stream: a refusal outranks a hold wherever it sits in registration order. The picker
        // is shown phase 1's answers too, in registration order; none of them is a BLOCK, so the default picks from
        // this phase.
        const ordered = inRegistrationOrder(outputEvaluations, outputOrder);
        const block = pick(ordered);
        if (block) {
          return { outcome: 'block', evaluation: block, evaluations: ordered };
        }
      }

      const orderedEvaluations = inRegistrationOrder(outputEvaluations, outputOrder);

      // Attach output evaluation metadata
      if (orderedEvaluations.length > 0) {
        workingChunk = withGuardrailMetadata(workingChunk, {
          output: orderedEvaluations.map(serializeEvaluation),
        });
      }

      // the reply goes out: a BLOCK the caller's picker declined did not decide it, so the verdict is the worst of the rest
      const delivered = orderedEvaluations.filter((evaluation) => evaluation.action !== GuardrailAction.BLOCK);
      return {
        outcome: 'pass',
        chunk: workingChunk,
        sanitized,
        worst: worstAction(delivered),
        evaluations: orderedEvaluations,
      };
    };

    /**
     * The tool-call guards over one TOOL_CALL_REQUEST chunk, in parallel.
     * Returns the first BLOCK by registration order (a SANITIZE counts as
     * one), or the chunk with every evaluation attached.
     */
    const evaluateToolCall = async (
      chunkIn: AgentOSResponse,
    ): Promise<
      | { outcome: 'block'; evaluation: GuardrailEvaluationResult }
      | { outcome: 'pass'; chunk: AgentOSResponse }
    > => {
      const verdict = await evaluateToolCallGuards(
        toolCallGuards,
        context,
        chunkIn,
        currentRagSources,
        options.pickBlock,
        currentOutputEvidence(),
        options.abortSignal,
      );
      if (verdict.outcome === 'block') {
        return verdict;
      }

      const chunk =
        verdict.evaluations.length > 0
          ? withGuardrailMetadata(chunkIn, { output: verdict.evaluations.map(serializeEvaluation) })
          : chunkIn;
      return { outcome: 'pass', chunk };
    };

    const finalTextOf = (chunk: AgentOSResponse): string | null =>
      chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE ? ((chunk as AgentOSFinalResponseChunk).finalResponseText ?? null) : null;

    const verdictExtrasOf = (
      evaluations: readonly GuardrailEvaluationResult[],
      decidingAction: GuardrailAction,
    ): Pick<GuardrailOutputVerdict, 'reasonCode' | 'evaluations' | 'premiseGuardVerdict'> => {
      let mergedOutcome: TurnPremiseGuardOutcome | undefined;
      for (const ev of evaluations) {
        mergedOutcome = mergePremiseGuardOutcome(mergedOutcome, extractPremiseGuardOutcome(ev));
      }
      let reasonCode: string | undefined;
      if (decidingAction === GuardrailAction.SANITIZE) {
        reasonCode = evaluations.find((e) => e.action === GuardrailAction.SANITIZE && e.reasonCode)?.reasonCode;
      } else if (decidingAction === GuardrailAction.FLAG) {
        reasonCode = evaluations.find((e) => e.action === GuardrailAction.FLAG && e.reasonCode)?.reasonCode;
      }
      return {
        ...(reasonCode !== undefined ? { reasonCode } : {}),
        ...(evaluations.length > 0 ? { evaluations } : {}),
        ...(mergedOutcome ? { premiseGuardVerdict: mergedOutcome.verdict } : {}),
      };
    };

    const markStreamed = (overflowed = false): void => {
      alreadyStreamed = true;
      currentDraftStreamed = true;
      if (overflowed) {
        microBufferExceeded = true;
        currentDraftMicroBufferExceeded = true;
      }
      options.premiseCoordinator?.markAlreadyStreamed(
        overflowed || microBufferExceeded ? { microBufferExceeded: true } : undefined,
      );
    };

    // -- Main stream loop (supports concurrent micro-buffer early release) --
    const iterator = stream[Symbol.asyncIterator]();
    let pendingNext: Promise<IteratorResult<AgentOSResponse, void>> | undefined;
    let pendingNextSettled = false;
    let streamDone = false;
    let stepDraftText = '';
    let toolBoundaryResetOccurred = false;
    let priorStreamedPreambleText = '';

    const takeNext = (): Promise<IteratorResult<AgentOSResponse, void>> => {
      if (!pendingNext) {
        pendingNextSettled = false;
        pendingNext = iterator.next().then(
          (res) => {
            pendingNextSettled = true;
            return res;
          },
          (err) => {
            pendingNextSettled = true;
            throw err;
          },
        );
      }
      return pendingNext;
    };

    try {
      while (true) {
        let nextChunkFromIter: AgentOSResponse;
        if (
          allActiveSupportPreflight &&
          !otherGuardsRequireFullHold &&
          (bufferState === 'MicroBuffering' || bufferState === 'PreflightPending') &&
          held.length > 0 &&
          aggregatedPreflight !== undefined
        ) {
          if (settledPreflightDecision === 'hold') {
            bufferState = 'HoldingForFinal';
            continue;
          }
          if (settledPreflightDecision === 'release') {
            bufferState = 'Passthrough';
            markStreamed(false);
            for (const h of held) yield h;
            held = [];
            continue;
          }
          if (
            effectiveOverflow === 'flush_and_flag' &&
            Date.now() >= (firstDeltaAt ?? Date.now()) + effectiveMicroBufferMs
          ) {
            bufferState = 'OverflowFlushed';
            markStreamed(true);
            for (const h of held) yield h;
            held = [];
            continue;
          }

          const activeNext = takeNext();

          type RaceOutcome =
            | { kind: 'next'; res: IteratorResult<AgentOSResponse, void> }
            | { kind: 'preflight'; decision: 'release' | 'hold' }
            | { kind: 'overflow' };

          let overflowTimer: ReturnType<typeof setTimeout> | undefined;
          const competitors: Array<Promise<RaceOutcome>> = [
            activeNext.then((res) => ({ kind: 'next' as const, res })),
            aggregatedPreflight.then((decision) => ({ kind: 'preflight' as const, decision })),
          ];
          if (effectiveOverflow === 'flush_and_flag') {
            const remainingMs = Math.max(
              0,
              (firstDeltaAt ?? Date.now()) + effectiveMicroBufferMs - Date.now(),
            );
            competitors.push(
              new Promise<RaceOutcome>((resolve) => {
                overflowTimer = setTimeout(() => resolve({ kind: 'overflow' }), remainingMs);
              }),
            );
          }

          let raceWinner: RaceOutcome;
          try {
            raceWinner = await Promise.race(competitors);
          } finally {
            if (overflowTimer !== undefined) clearTimeout(overflowTimer);
          }

          if (raceWinner.kind === 'preflight') {
            if (raceWinner.decision === 'release') {
              bufferState = 'Passthrough';
              markStreamed(false);
              for (const h of held) yield h;
              held = [];
            } else {
              bufferState = 'HoldingForFinal';
            }
            continue;
          }

          if (raceWinner.kind === 'overflow') {
            bufferState = 'OverflowFlushed';
            markStreamed(true);
            for (const h of held) yield h;
            held = [];
            continue;
          }

          pendingNext = undefined;
          pendingNextSettled = false;
          if (raceWinner.res.done) {
            streamDone = true;
            break;
          }
          nextChunkFromIter = raceWinner.res.value;
        } else {
          const stepRes = pendingNext ? await pendingNext : await iterator.next();
          pendingNext = undefined;
          pendingNextSettled = false;
          if (stepRes.done) {
            streamDone = true;
            break;
          }
          nextChunkFromIter = stepRes.value;
        }

        const chunk = nextChunkFromIter;
        let currentChunk = chunk;

        // Sniff internal guardrail-only metadata updates first and consume them before attaching input metadata
        // so internal memory/history evidence never leaks to stream consumers.
        if (chunk.type === AgentOSResponseChunkType.METADATA_UPDATE) {
          const meta = (chunk as any).updates as Record<string, unknown> | undefined;
          let evidenceUpdated = false;
          if (meta && Array.isArray(meta.ragSources) && meta.ragSources.length > 0) {
            currentRagSources = meta.ragSources as typeof currentRagSources;
            evidenceUpdated = true;
          }
          if (typeof meta?.__guardrailMemoryContext === 'string') {
            currentMemoryContext = meta.__guardrailMemoryContext.length > 0 ? meta.__guardrailMemoryContext : undefined;
            evidenceUpdated = true;
          } else if (typeof meta?.memoryContext === 'string' && meta.memoryContext.length > 0) {
            currentMemoryContext = meta.memoryContext;
            evidenceUpdated = true;
          }
          if (meta && Array.isArray(meta.__guardrailRecentHistory)) {
            currentRecentHistory = meta.__guardrailRecentHistory as typeof currentRecentHistory;
            evidenceUpdated = true;
          }
          if (evidenceUpdated && preflightGuards.length > 0) {
            ensureAllPreflightsStarted();
          }
          const stripped = stripInternalGuardrailMetadata(currentChunk);
          if (!stripped) {
            continue;
          }
          currentChunk = stripped;
        } else if (chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE) {
          const finalRag = (chunk as any).ragSources;
          if (Array.isArray(finalRag) && finalRag.length > 0) {
            currentRagSources = finalRag as typeof currentRagSources;
            if (preflightGuards.length > 0) {
              ensureAllPreflightsStarted();
            }
          }
        }

        // Attach input evaluation metadata to the first output chunk
        if (!inputMetadataApplied && serializedInputEvaluations.length > 0) {
          currentChunk = withGuardrailMetadata(currentChunk, { input: serializedInputEvaluations });
          inputMetadataApplied = true;
        }

        // ---------------------------------------------------------------
        // TEXT_DELTA (non-final): streaming guardrails
        // ---------------------------------------------------------------
        if (
          chunk.type === AgentOSResponseChunkType.TEXT_DELTA &&
          !chunk.isFinal &&
          (streamingSanitizers.length > 0 || streamingParallel.length > 0)
        ) {
          const runStreamingEval = async (): Promise<
            | { kind: 'block'; block: GuardrailEvaluationResult }
            | { kind: 'ok'; chunk: AgentOSResponse }
          > => {
            const outputEvaluations: GuardrailEvaluationResult[] = [];
            const outputOrder: number[] = [];
            let workingChunk = currentChunk;

            // Phase 1: sequential streaming sanitizers
            for (const { svc, registrationIndex } of streamingSanitizers) {
              // an unnamed guard is counted under its place in the registration order, as in phase 2
              const svcId = svc.id || (svc as any).id || `svc-${registrationIndex}`;
              const currentCount = streamingEvaluationCounts.get(svcId) || 0;
              const maxEvals = svc.config?.maxStreamingEvaluations;

              // Skip if this service has hit its rate limit
              if (maxEvals !== undefined && currentCount >= maxEvals) {
                continue;
              }

              const raw = await callWithTimeout(
                (deadlineSignal) => invokeOutput(svc, workingChunk, deadlineSignal),
                svc,
                'output',
                options.abortSignal,
              );

              streamingEvaluationCounts.set(svcId, currentCount + 1);

              if (!raw) {
                continue;
              }

              noteIgnoredHold(raw, svc, 'output');
              let evaluation = stampGuardrailId(raw, svc);
              // a guard that only asks to run first cannot rewrite: its SANITIZE is a FLAG, as a phase 2 guard's is
              if (svc.config?.canSanitize !== true) evaluation = downgradePhase2Sanitize(evaluation, svc, 'output');
              outputEvaluations.push(evaluation);
              outputOrder.push(registrationIndex);

              // BLOCK terminates the stream immediately; a caller's picker is shown it after what the guards before it answered
              if (evaluation.action === GuardrailAction.BLOCK) {
                return { kind: 'block', block: pick(outputEvaluations) ?? evaluation };
              }

              // SANITIZE: modify the textDelta for downstream services
              if (evaluation.action === GuardrailAction.SANITIZE && evaluation.modifiedText !== undefined) {
                workingChunk = {
                  ...(workingChunk as any),
                  textDelta: evaluation.modifiedText,
                };
              }
            }

            // Phase 2: parallel streaming classifiers
            if (streamingParallel.length > 0) {
              const tasks = streamingParallel.map(({ svc, registrationIndex }) => {
                const svcId = svc.id || (svc as any).id || `svc-${registrationIndex}`;
                const currentCount = streamingEvaluationCounts.get(svcId) || 0;
                const maxEvals = svc.config?.maxStreamingEvaluations;

                // Rate-limited services return null immediately
                if (maxEvals !== undefined && currentCount >= maxEvals) {
                  return Promise.resolve({ evaluation: null, registrationIndex, svcId, svc });
                }

                return callWithTimeout(
                  (deadlineSignal) => invokeOutput(svc, workingChunk, deadlineSignal),
                  svc,
                  'output',
                  options.abortSignal,
                ).then((evaluation) => {
                  streamingEvaluationCounts.set(svcId, currentCount + 1);
                  return { evaluation, registrationIndex, svcId, svc };
                });
              });

              const results = await Promise.allSettled(tasks);

              for (let k = 0; k < results.length; k++) {
                const result = results[k];
                if (result.status === 'rejected') {
                  failed(streamingParallel[k].svc, 'output', 'error', result.reason);
                  continue;
                }

                const { evaluation: rawEvaluation, svc, registrationIndex } = result.value;
                if (!rawEvaluation) {
                  continue;
                }

                noteIgnoredHold(rawEvaluation, svc, 'output');
                // Downgrade SANITIZE → FLAG in Phase 2
                const evaluation = stampGuardrailId(downgradePhase2Sanitize(rawEvaluation, svc, 'output'), svc);
                outputEvaluations.push(evaluation);
                outputOrder.push(registrationIndex);
              }

              // A BLOCK terminates the stream immediately: a refusal outranks a hold wherever it sits in registration order
              const block = pick(inRegistrationOrder(outputEvaluations, outputOrder));
              if (block) {
                return { kind: 'block', block };
              }
            }

            // Attach output evaluation metadata
            if (outputEvaluations.length > 0) {
              workingChunk = withGuardrailMetadata(workingChunk, {
                output: inRegistrationOrder(outputEvaluations, outputOrder).map(serializeEvaluation),
              });
            }

            return { kind: 'ok', chunk: workingChunk };
          };

          const evalPromise = runStreamingEval();

          // Keep the first-delta overflow deadline active while evaluating subsequent deltas:
          // flush ONLY already-evaluated `held` deltas on expiry while the in-flight delta finishes its own evaluation,
          // and honor a settled Stage-A `hold` so held deltas are never released after `hold`.
          if (
            allActiveSupportPreflight &&
            !otherGuardsRequireFullHold &&
            bufferState === 'MicroBuffering' &&
            held.length > 0 &&
            effectiveOverflow === 'flush_and_flag'
          ) {
            if (settledPreflightDecision === 'hold') {
              bufferState = 'HoldingForFinal';
            } else if (settledPreflightDecision === 'release') {
              bufferState = 'Passthrough';
              markStreamed(false);
              for (const h of held) yield h;
              held = [];
            } else {
              const remainingMs = Math.max(
                0,
                (firstDeltaAt ?? Date.now()) + effectiveMicroBufferMs - Date.now(),
              );
              let evalOverflowTimer: ReturnType<typeof setTimeout> | undefined;
              type EvalRace =
                | { kind: 'eval'; res: Awaited<typeof evalPromise> }
                | { kind: 'preflight'; decision: 'release' | 'hold' }
                | { kind: 'overflow' };
              const evalCompetitors: Array<Promise<EvalRace>> = [
                evalPromise.then((res) => ({ kind: 'eval' as const, res })),
                ...(aggregatedPreflight
                  ? [aggregatedPreflight.then((decision) => ({ kind: 'preflight' as const, decision }))]
                  : []),
                new Promise<EvalRace>((resolve) => {
                  evalOverflowTimer = setTimeout(() => resolve({ kind: 'overflow' }), remainingMs);
                }),
              ];
              let evalRace: EvalRace;
              try {
                evalRace = await Promise.race(evalCompetitors);
              } finally {
                if (evalOverflowTimer !== undefined) clearTimeout(evalOverflowTimer);
              }
              if (evalRace.kind === 'preflight') {
                if (evalRace.decision === 'hold') {
                  bufferState = 'HoldingForFinal';
                } else {
                  bufferState = 'Passthrough';
                  markStreamed(false);
                  for (const h of held) yield h;
                  held = [];
                }
              } else if (evalRace.kind === 'overflow') {
                if (settledPreflightDecision === 'hold') {
                  bufferState = 'HoldingForFinal';
                } else if (settledPreflightDecision === 'release') {
                  bufferState = 'Passthrough';
                  markStreamed(false);
                  for (const h of held) yield h;
                  held = [];
                } else {
                  bufferState = 'OverflowFlushed';
                  markStreamed(true);
                  for (const h of held) yield h;
                  held = [];
                }
              }
            }
          }

          const evalOutcome = await evalPromise;
          if (evalOutcome.kind === 'block') {
            held = [];
            stepDraftText = '';
            await notify({
              streamId: options.streamId,
              ...blockVerdictOf(evalOutcome.block),
              finalText: evalOutcome.block.replacementText ?? null,
              originalText: null,
            });
            yield* blockedOutput(context, evalOutcome.block, options);
            return;
          }
          currentChunk = evalOutcome.chunk;
        }

        // TEXT_DELTA streaming vs micro-buffer vs full hold routing
        if (chunk.type === AgentOSResponseChunkType.TEXT_DELTA && !chunk.isFinal) {
          stepDraftText += String((currentChunk as any).textDelta ?? '');
          if (preflightGuards.length > 0 && !aggregatedPreflight) {
            ensureAllPreflightsStarted();
          }

          if (!hold) {
            markStreamed(false);
            yield currentChunk;
            continue;
          }

          if (otherGuardsRequireFullHold) {
            held.push(currentChunk);
            continue;
          }

          // All active output guards support `preflightOutput()`
          if (bufferState === 'PreflightPending' || bufferState === 'MicroBuffering') {
            if (settledPreflightDecision === 'release') {
              bufferState = 'Passthrough';
            } else if (settledPreflightDecision === 'hold') {
              bufferState = 'HoldingForFinal';
            }
          }

          if (bufferState === 'Passthrough' || bufferState === 'OverflowFlushed') {
            markStreamed(bufferState === 'OverflowFlushed');
            if (held.length > 0) {
              for (const h of held) yield h;
              held = [];
            }
            yield currentChunk;
            continue;
          }

          if (bufferState === 'PreflightPending') {
            firstDeltaAt = Date.now();
            bufferState = 'MicroBuffering';
          }
          held.push(currentChunk);
          continue;
        }

        // ---------------------------------------------------------------
        // TOOL_CALL_REQUEST (non-final): the guards that evaluate tool calls
        // ---------------------------------------------------------------
        // A block ends the stream with the verdict in place of the chunk, so the
        // stream never hands a host an actionable call it would execute; in hold
        // mode the text held before the call is dropped with it.
        if (isToolCallRequestChunk(chunk) && !chunk.isFinal && toolCallGuards.length > 0) {
          const verdict = await evaluateToolCall(currentChunk);
          if (verdict.outcome === 'block') {
            held = [];
            await notify({ streamId: options.streamId, ...blockVerdictOf(verdict.evaluation), finalText: verdict.evaluation.replacementText ?? null, originalText: null, ...withheldCallsOf(chunk) });
            yield* blockedOutput(context, verdict.evaluation, options);
            return;
          }
          currentChunk = verdict.chunk;
        }

        // Actionable TOOL_CALL_REQUEST chunks always judge the full preceding draft (independently of `held`) before forwarding.
        if ((activeOutputServices.length || options.onToolPause) && isActionableToolCallRequestChunk(chunk)) {
          if (bufferState === 'MicroBuffering' || bufferState === 'PreflightPending') {
            bufferState = 'HoldingForFinal';
          }
          if (stepDraftText.length > 0 || held.length > 0) {
            const text = stepDraftText.length > 0
              ? stepDraftText
              : held.map((h) => String((h as any).textDelta ?? '')).join('');
            const synthetic: AgentOSFinalResponseChunk = {
              type: AgentOSResponseChunkType.FINAL_RESPONSE,
              streamId: chunk.streamId,
              gmiInstanceId: chunk.gmiInstanceId,
              personaId: chunk.personaId,
              isFinal: true,
              timestamp: chunk.timestamp,
              finalResponseText: text,
              // the plain text a final reply carries, so a guard judges this reply as it judges one
              finalResponseTextPlain: renderPlainText(text),
            };
            const verdict = await evaluateFinal(synthetic, {
              alreadyStreamed: currentDraftStreamed,
              microBufferExceeded: currentDraftMicroBufferExceeded,
            });
            if (verdict.outcome === 'block') {
              held = [];
              stepDraftText = '';
              await notify({
                streamId: options.streamId,
                ...blockVerdictOf(verdict.evaluation),
                finalText: verdict.evaluation.replacementText ?? null,
                originalText: text,
                ...withheldCallsOf(chunk),
                ...(verdict.evaluations.length > 0 ? { evaluations: verdict.evaluations } : {}),
              });
              yield* blockedOutput(context, verdict.evaluation, options);
              return;
            }
            const released = verdict.sanitized ? finalTextOf(verdict.chunk) ?? '' : text;
            if (verdict.sanitized && !currentDraftStreamed && held.length > 0) {
              held = [{ ...(held[0] as any), textDelta: released }];
            }
            if (held.length > 0) {
              markStreamed(false);
              for (const h of held) yield h;
            }
            await options.onToolPause?.(chunk.streamId, released);
            priorStreamedPreambleText += currentDraftStreamed ? text : released;
            toolBoundaryResetOccurred = true;
            held = [];
            stepDraftText = '';
            currentDraftStreamed = false;
            currentDraftMicroBufferExceeded = false;
            bufferState = 'PreflightPending';
            firstDeltaAt = undefined;
            yield currentChunk;
            continue;
          }
          await options.onToolPause?.(chunk.streamId, '');
          toolBoundaryResetOccurred = true;
          currentDraftStreamed = false;
          currentDraftMicroBufferExceeded = false;
          bufferState = 'PreflightPending';
          firstDeltaAt = undefined;
        }

        // ---------------------------------------------------------------
        // ShortReplyRace: FINAL_RESPONSE arrived while MicroBuffering is still waiting on preflight
        // ---------------------------------------------------------------
        if (
          chunk.isFinal &&
          chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE &&
          allActiveSupportPreflight &&
          !otherGuardsRequireFullHold &&
          (bufferState === 'MicroBuffering' || bufferState === 'PreflightPending') &&
          held.length > 0 &&
          aggregatedPreflight !== undefined
        ) {
          if (settledPreflightDecision === 'hold') {
            bufferState = 'HoldingForFinal';
          } else if (settledPreflightDecision === 'release') {
            bufferState = 'Passthrough';
            markStreamed(false);
            for (const h of held) yield h;
            held = [];
          } else if (effectiveOverflow === 'flush_and_flag') {
            const remainingMs = Math.max(
              0,
              (firstDeltaAt ?? Date.now()) + effectiveMicroBufferMs - Date.now(),
            );
            let shortTimer: ReturnType<typeof setTimeout> | undefined;
            type ShortRace =
              | { kind: 'preflight'; decision: 'release' | 'hold' }
              | { kind: 'overflow' };
            let shortWinner: ShortRace;
            try {
              shortWinner = await Promise.race([
                aggregatedPreflight.then((decision) => ({ kind: 'preflight' as const, decision })),
                new Promise<ShortRace>((resolve) => {
                  shortTimer = setTimeout(() => resolve({ kind: 'overflow' }), remainingMs);
                }),
              ]);
            } finally {
              if (shortTimer !== undefined) clearTimeout(shortTimer);
            }

            if (shortWinner.kind === 'preflight') {
              if (shortWinner.decision === 'release') {
                bufferState = 'Passthrough';
                markStreamed(false);
                for (const h of held) yield h;
                held = [];
              } else {
                bufferState = 'HoldingForFinal';
              }
            } else {
              // Remaining microBufferMs expired: flush deltas immediately to preserve <= microBufferMs TTFT,
              // then run final evaluation with alreadyStreamed=true, microBufferExceeded=true.
              bufferState = 'OverflowFlushed';
              markStreamed(true);
              for (const h of held) yield h;
              held = [];
            }
          } else {
            bufferState = 'HoldingForFinal';
          }
        }

        // ---------------------------------------------------------------
        // isFinal chunks: all guardrails participate
        // ---------------------------------------------------------------
        if (
          chunk.isFinal &&
          (finalSanitizers.length > 0 || finalParallel.length > 0)
        ) {
          const originalText =
            options.premiseCoordinator?.getPreCommitOriginalText() ?? finalTextOf(currentChunk);
          const currentFinalText = finalTextOf(currentChunk) ?? '';
          const finalIncludesPriorStreamedPreamble =
            toolBoundaryResetOccurred &&
            priorStreamedPreambleText.length > 0 &&
            (stepDraftText.length > 0
              ? currentFinalText === priorStreamedPreambleText + stepDraftText
              : currentFinalText === priorStreamedPreambleText);
          const terminalEvalState = finalIncludesPriorStreamedPreamble
            ? { alreadyStreamed, microBufferExceeded }
            : {
                alreadyStreamed: currentDraftStreamed,
                microBufferExceeded: currentDraftMicroBufferExceeded,
              };
          const verdict = await evaluateFinal(currentChunk, terminalEvalState);
          if (verdict.outcome === 'block') {
            held = [];
            await notify({
              streamId: options.streamId,
              ...blockVerdictOf(verdict.evaluation),
              finalText: verdict.evaluation.replacementText ?? null,
              originalText,
              ...(verdict.evaluations.length > 0 ? { evaluations: verdict.evaluations } : {}),
            });
            yield* blockedOutput(context, verdict.evaluation, options);
            return;
          }
          // the deltas carry the text a sanitizer changed: only the final chunk's text stands
          if (verdict.sanitized) held = [];
          const decidingAction = verdict.sanitized ? GuardrailAction.SANITIZE : verdict.worst;
          await notify({
            streamId: options.streamId,
            action: decidingAction,
            finalText: finalTextOf(verdict.chunk),
            originalText,
            ...verdictExtrasOf(verdict.evaluations, decidingAction),
          });
          currentChunk = verdict.chunk;
        }

        if (chunk.isFinal && held.length > 0) {
          // held text is sent only beside the final response the guards judged; a turn that ended in an error drops it unjudged
          if (currentChunk.type === AgentOSResponseChunkType.FINAL_RESPONSE) {
            for (const h of held) yield h;
          }
          held = [];
        }

        yield currentChunk;
      }
      // A stream that ended without a final chunk leaves its held text unjudged; it is dropped, never sent.
    } finally {
      if (!streamDone) {
        options.onCancelPendingRead?.();
        if (pendingNext && !pendingNextSettled) {
          await Promise.race([pendingNext.catch(() => undefined), Promise.resolve()]);
        }
        if (pendingNext && !pendingNextSettled) {
          pendingNext.catch(() => undefined);
          void Promise.resolve(iterator.return?.()).catch(() => undefined);
        } else {
          if (pendingNext) {
            pendingNext.catch(() => undefined);
          }
          await iterator.return?.();
        }
      } else if (pendingNext) {
        pendingNext.catch(() => undefined);
      }
    }
  }
}

/** The id of the guard that produced an evaluation, when it had one. */
function guardrailIdOf(evaluation: GuardrailEvaluationResult): string | undefined {
  const id = evaluation.metadata?.guardrailId;
  return typeof id === 'string' ? id : undefined;
}

/** The evaluation with its guard's id in `metadata.guardrailId`, when the guard has an id. */
function stampGuardrailId(evaluation: GuardrailEvaluationResult, svc: IGuardrailService): GuardrailEvaluationResult {
  if (!svc.id) return evaluation;
  return carryGuardFailure(evaluation, { ...evaluation, metadata: { ...(evaluation.metadata ?? {}), guardrailId: svc.id } });
}

/**
 * What the caller receives in place of a blocked reply: the guard's fixed reply as a final response that records the
 * block, when the guard gave one; otherwise the error chunk.
 */
async function* blockedOutput(
  context: GuardrailContext,
  evaluation: GuardrailEvaluationResult,
  options: GuardrailOutputOptions,
): AsyncGenerator<AgentOSResponse, void, undefined> {
  if (typeof evaluation.replacementText === 'string' && evaluation.replacementText.length > 0) {
    const replacement: AgentOSFinalResponseChunk = {
      type: AgentOSResponseChunkType.FINAL_RESPONSE,
      streamId: options.streamId,
      gmiInstanceId: 'guardrail',
      personaId: options.personaId ?? context.personaId ?? 'unknown_persona',
      isFinal: true,
      timestamp: new Date().toISOString(),
      finalResponseText: evaluation.replacementText,
      finalResponseTextPlain: renderPlainText(evaluation.replacementText),
      metadata: { guardrail: { output: [serializeEvaluation(evaluation)] } },
    };
    yield replacement;
    return;
  }
  yield* createGuardrailBlockedStream(context, evaluation, options);
}
