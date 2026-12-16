/**
 * @file premiseTurnCoordinator.ts
 * Per-turn preflight and pre-commit evaluation coordinator connecting `GMI`
 * (`onMemoryContextReady` + async `onTurnReply`), `AgentOSOrchestrator` /
 * `ExternalToolResultHandler`, and `ParallelGuardrailDispatcher.wrapOutput()`.
 *
 * Ensures Stage-A claim verification starts as soon as turn memory/RAG context is
 * assembled, shares `alreadyStreamed` / `microBufferExceeded` state with the
 * output stream micro-buffer, evaluates Stage B pre-commit inside `GMI` before
 * memory persistence (`syncForTurn` / `performPostTurnIngestion`), and caches the
 * resulting `GuardrailEvaluationResult` on the preflight handle so final stream
 * wrapping completes in `0 ms` with zero duplicate verifier calls.
 */
import type { RagRetrievedChunk } from '../../cognition/rag/IRetrievalAugmentor.js';
import type { GMIMemoryContextReadyInfo, GMITurnReplyDecision } from '../../cognition/substrate/IGMI.js';
import { listedErrorFields, safeWord } from '../../core/logging/events.js';
import { markGuardFailure } from '../../safety/guardrails/guardFailure.js';
import {
  computePreflightEvidenceDigest,
  hasEvaluateOutput,
  isJsonResponseFormatOption,
} from '../../safety/guardrails/guardrailDispatcher.js';
import {
  GuardrailAction,
  type GuardrailContext,
  type GuardrailEvaluationResult,
  type GuardrailMemoryLookup,
  type GuardrailOutputPreflightResult,
  type IGuardrailService,
} from '../../safety/guardrails/IGuardrailService.js';
import {
  PremiseContradictionGuardrail,
  extractPremiseGuardOutcome,
  mergePremiseGuardOutcome,
  type TurnPremiseGuardOutcome,
} from '../../safety/guardrails/builtin/PremiseContradictionGuardrail.js';
import { guardrailLog } from '../../safety/guardrails/log.js';
import {
  preflightFailureBlockOf,
  settledPreflight,
  unwrapGuardrailService,
} from '../../safety/guardrails/requiredGuardrails.js';
import { AgentOSResponseChunkType, type AgentOSFinalResponseChunk } from '../types/AgentOSResponse.js';
import { renderPlainText } from './turnFinalResponse.js';

const COORDINATOR_TIMEOUT = Symbol('premise-coordinator-timeout');

/**
 * Return `true` when turn processing options or the active persona's default model
 * completion options require a structured / JSON-formatted reply.
 */
export function isTurnOrPersonaStructured(
  processingOptions?: {
    structuredReply?: unknown;
    responseFormat?: unknown;
    customModelParams?: Record<string, unknown>;
  },
  personaDefaultCompletionOptions?: {
    responseFormat?: unknown;
    customModelParams?: Record<string, unknown>;
  },
): boolean {
  if (processingOptions?.structuredReply) {
    return true;
  }
  if (
    processingOptions?.customModelParams &&
    typeof processingOptions.customModelParams === 'object' &&
    processingOptions.customModelParams.response_format !== undefined
  ) {
    return isJsonResponseFormatOption(processingOptions.customModelParams.response_format);
  }
  if (processingOptions?.responseFormat !== undefined) {
    return isJsonResponseFormatOption(processingOptions.responseFormat);
  }
  if (
    personaDefaultCompletionOptions?.customModelParams &&
    typeof personaDefaultCompletionOptions.customModelParams === 'object' &&
    personaDefaultCompletionOptions.customModelParams.response_format !== undefined
  ) {
    return isJsonResponseFormatOption(
      personaDefaultCompletionOptions.customModelParams.response_format,
    );
  }
  return isJsonResponseFormatOption(personaDefaultCompletionOptions?.responseFormat);
}

/** Shared state for a single guard's Stage-A preflight execution within a coordinated turn. */
export interface CoordinatedPreflightState {
  /** Digest of the memory and RAG evidence used for this preflight run. */
  readonly digest: string;
  /** Resolves to `'release'` or `'hold'` once Stage-A preflight settles or times out. */
  readonly decisionPromise: Promise<'release' | 'hold'>;
  /** Latest opaque handle returned by `preflightOutput()` (or updated with `cachedEvaluation`). */
  handle?: unknown;
  /** Synthetic fail-closed BLOCK when Stage-A preflight exceeded `config.timeoutMs` or threw under `failClosed`. */
  timedOutOrErrorBlock?: GuardrailEvaluationResult;
  /** True when Stage-A preflight exceeded `config.timeoutMs` or threw under fail-open posture. */
  failedOpen?: boolean;
}

/** Options used to create a {@link PremiseTurnCoordinator} for an `AgentOS` turn or tool continuation. */
export interface PremiseTurnCoordinatorOptions {
  /** Normalized guardrail services active on the turn. */
  services: readonly IGuardrailService[];
  /** Conversational context passed to guardrail evaluations. */
  context: GuardrailContext;
  /** Raw user message for the turn (or latest user message on a tool continuation). */
  userMessage?: string;
  /** Initial assembled memory context, when already known at turn start. */
  memoryContext?: string;
  /** Initial RAG chunks, when already known at turn start. */
  ragSources?: RagRetrievedChunk[];
  /** Bounded prior user/assistant turns prior to the draft reply. */
  recentHistory?: ReadonlyArray<{ role: string; content: string }>;
  /** True when the reply is a structured/schema-constrained output. */
  structured?: boolean;
  /** Whether the output dispatcher holds streaming deltas until final evaluation. */
  holdUntilFinal: boolean;
  /** Optional caller abort signal combined with per-guard deadlines. */
  abortSignal?: AbortSignal;
  /** Optional persona identifier stamped on synthetic pre-commit evaluation chunks. */
  personaId?: string;
}

interface CoordinatedGuardEntry {
  readonly svc: IGuardrailService;
  readonly underlying: PremiseContradictionGuardrail;
}

function sameEffectivePosture(a: IGuardrailService, b: IGuardrailService): boolean {
  return (
    Boolean(a.config?.failClosed) === Boolean(b.config?.failClosed) &&
    a.config?.timeoutMs === b.config?.timeoutMs
  );
}

function combineSignals(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined,
): { signal?: AbortSignal; cleanup: () => void } {
  if (!a && !b) return { signal: undefined, cleanup: () => {} };
  if (a && !b) return { signal: a, cleanup: () => {} };
  if (!a && b) return { signal: b, cleanup: () => {} };
  const controller = new AbortController();
  if (a!.aborted) {
    controller.abort(a!.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  if (b!.aborted) {
    controller.abort(b!.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  const onA = (): void => {
    b!.removeEventListener('abort', onB);
    controller.abort(a!.reason);
  };
  const onB = (): void => {
    a!.removeEventListener('abort', onA);
    controller.abort(b!.reason);
  };
  a!.addEventListener('abort', onA, { once: true });
  b!.addEventListener('abort', onB, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      a!.removeEventListener('abort', onA);
      b!.removeEventListener('abort', onB);
    },
  };
}

function syntheticErrorBlock(
  reason: string,
  cause: 'error' | 'timeout',
  svc: IGuardrailService,
): GuardrailEvaluationResult {
  return markGuardFailure({
    action: GuardrailAction.BLOCK,
    reason,
    reasonCode: 'GUARDRAIL_ERROR',
    metadata: { failClosed: true, cause, ...(svc.id ? { guardrailId: svc.id } : {}) },
  });
}

function logGuardFailed(
  svc: IGuardrailService,
  cause: 'error' | 'timeout',
  error?: unknown,
): void {
  guardrailLog.warn('guardrail.failed', {
    guardrailId: safeWord(svc.id),
    stage: 'output',
    posture: svc.config?.failClosed ? 'closed' : 'open',
    cause,
    ...(cause === 'error' ? listedErrorFields(error) : {}),
  });
}

/**
 * Coordinates early Stage-A `preflightOutput()` execution, streaming micro-buffer
 * `alreadyStreamed` state, and pre-commit `onTurnReply` evaluation across `AgentOS`
 * turns and external tool continuations.
 */
export class PremiseTurnCoordinator {
  /** Whether the output stream holds deltas until final evaluation (`guardrailOutputMode === 'hold'` or required output guard). */
  public readonly holdUntilFinal: boolean;

  private readonly entries: readonly CoordinatedGuardEntry[];
  private readonly context: GuardrailContext;
  private readonly userMessage?: string;
  private readonly recentHistory?: ReadonlyArray<{ role: string; content: string }>;
  private readonly structured?: boolean;
  private readonly abortSignal?: AbortSignal;
  private readonly personaId?: string;

  private streamId = 'premise-precommit';
  private currentMemoryContext?: string;
  private currentRagSources?: RagRetrievedChunk[];
  private currentLookupMemory?: GuardrailMemoryLookup;
  private alreadyStreamed = false;
  private microBufferExceeded = false;
  private preCommitOriginalText?: string;
  private preCommitCommittedText?: string;
  private hopJsonFormat?: boolean;
  private readonly states = new Map<CoordinatedGuardEntry, CoordinatedPreflightState>();

  constructor(entries: readonly CoordinatedGuardEntry[], options: PremiseTurnCoordinatorOptions) {
    this.entries = entries;
    this.context = options.context;
    this.userMessage = options.userMessage;
    this.currentMemoryContext = options.memoryContext;
    this.currentRagSources = options.ragSources;
    this.recentHistory = options.recentHistory;
    this.structured = options.structured;
    this.holdUntilFinal = options.holdUntilFinal;
    this.abortSignal = options.abortSignal;
    this.personaId = options.personaId;
  }

  /** Bind the allocated `StreamId` once `orchestrateTurn` / `orchestrateResumedToolResults` returns it. */
  public bindStreamId(streamId: string): void {
    this.streamId = streamId;
  }

  /** Record that at least one streaming `TEXT_DELTA` has been flushed to the caller. */
  public markAlreadyStreamed(opts?: { microBufferExceeded?: boolean }): void {
    this.alreadyStreamed = true;
    if (opts?.microBufferExceeded) {
      this.microBufferExceeded = true;
    }
  }

  /** True once at least one streaming `TEXT_DELTA` has been flushed to the caller. */
  public isAlreadyStreamed(): boolean {
    return this.alreadyStreamed;
  }

  /** True when deltas flushed specifically because `microBufferMs` expired under `flush_and_flag`. */
  public isMicroBufferExceeded(): boolean {
    return this.microBufferExceeded;
  }

  /** Un-rewritten draft text captured before a pre-commit `SANITIZE` rewrite, when one occurred. */
  public getPreCommitOriginalText(): string | undefined {
    return this.preCommitOriginalText;
  }

  /** Rewritten text committed to `GMI` / `ConversationContext` during pre-commit `SANITIZE`, when one occurred. */
  public getPreCommitCommittedText(): string | undefined {
    return this.preCommitCommittedText;
  }

  /** True when the turn or serving hop requires structured / JSON-formatted output. */
  public isStructured(): boolean {
    return Boolean(this.structured) || this.hopJsonFormat === true;
  }

  /** Handle `GMI`'s early turn-evidence callback by updating evidence and starting Stage-A preflight immediately. */
  public onMemoryContextReady(info: GMIMemoryContextReadyInfo): void {
    this.currentMemoryContext =
      typeof info.memoryContext === 'string' && info.memoryContext.length > 0 ? info.memoryContext : undefined;
    if (info.ragSources && info.ragSources.length > 0) {
      this.currentRagSources = info.ragSources;
    }
    if (info.lookupMemory) {
      this.currentLookupMemory = info.lookupMemory;
    }
    if ('responseFormat' in info) {
      this.hopJsonFormat = isJsonResponseFormatOption(info.responseFormat);
    }
    for (const entry of this.entries) {
      this.startOrReusePreflight(entry);
    }
  }

  private findMatchingEntry(svc: IGuardrailService): CoordinatedGuardEntry | undefined {
    const exact = this.entries.find((e) => e.svc === svc);
    if (exact) return exact;
    const unwrapped = unwrapGuardrailService(svc);
    return this.entries.find(
      (e) => e.underlying === unwrapped && sameEffectivePosture(e.svc, svc),
    );
  }

  /**
   * Look up or start the coordinated Stage-A preflight state for `svc`, sharing a single
   * Stage-A verifier execution between `GMI` (`onMemoryContextReady`) and `ParallelGuardrailDispatcher`.
   */
  public getOrStartPreflight(
    svc: IGuardrailService,
    evidence?: {
      memoryContext?: string;
      ragSources?: RagRetrievedChunk[];
      lookupMemory?: GuardrailMemoryLookup;
    },
  ): CoordinatedPreflightState | undefined {
    const entry = this.findMatchingEntry(svc);
    if (!entry) return undefined;
    if (evidence?.memoryContext !== undefined) {
      this.currentMemoryContext = evidence.memoryContext.length > 0 ? evidence.memoryContext : undefined;
    }
    if (evidence?.ragSources && evidence.ragSources.length > 0) {
      this.currentRagSources = evidence.ragSources;
    }
    if (evidence?.lookupMemory) {
      this.currentLookupMemory = evidence.lookupMemory;
    }
    return this.startOrReusePreflight(entry);
  }

  /** Look up the latest preflight handle (including any cached pre-commit evaluation) for `svc`. */
  public getHandleFor(svc: IGuardrailService): unknown {
    const entry = this.findMatchingEntry(svc);
    if (!entry) return undefined;
    return this.states.get(entry)?.handle;
  }

  /**
   * Pre-commit reply evaluation invoked by `GMI` (`onTurnReply`) before history, cognitive memory,
   * observer/reflector, GraphRAG, and post-turn RAG ingestion commit.
   */
  public async onTurnReply(draftText: string): Promise<GMITurnReplyDecision> {
    if (!draftText.trim()) {
      return { kind: 'accepted', text: draftText };
    }

    let workingText = draftText;
    let mergedOutcome: TurnPremiseGuardOutcome | undefined;
    let draftQuarantineAssistant = false;

    for (const entry of this.entries) {
      const state = this.startOrReusePreflight(entry);
      const evaluatedDraftText = workingText;
      const preEvalAlreadyStreamed = this.alreadyStreamed;
      const preEvalMicroBufferExceeded = this.microBufferExceeded;
      const evaluation = await this.evaluateEntryPreCommit(
        entry,
        state,
        evaluatedDraftText,
        preEvalAlreadyStreamed,
        preEvalMicroBufferExceeded,
      );
      const effectiveUserMessage = this.userMessage ?? '';

      let committedTextForEntry: string | undefined;
      let lateStreamedEvaded = false;
      if (evaluation?.action === GuardrailAction.SANITIZE && typeof evaluation.modifiedText === 'string') {
        if (!this.alreadyStreamed) {
          if (this.preCommitOriginalText === undefined) {
            this.preCommitOriginalText = draftText;
          }
          workingText = evaluation.modifiedText;
          this.preCommitCommittedText = workingText;
          committedTextForEntry = workingText;
        } else {
          lateStreamedEvaded = true;
        }
      }

      state.handle = entry.underlying.cacheEvaluationForTurn(
        state.handle,
        effectiveUserMessage,
        evaluation ?? { action: GuardrailAction.ALLOW },
        {
          evaluatedDraftText,
          ...(committedTextForEntry !== undefined ? { committedText: committedTextForEntry } : {}),
          alreadyStreamed: preEvalAlreadyStreamed,
          microBufferExceeded: preEvalMicroBufferExceeded,
        },
      );

      if (evaluation) {
        const extracted = lateStreamedEvaded
          ? ({
              verdict: 'evaded',
              quarantineUser: true,
              quarantineAssistant: true,
              userSpeakerProvenance: 'user_asserted',
            } as const)
          : extractPremiseGuardOutcome(evaluation);
        if (extracted?.quarantineAssistant) {
          draftQuarantineAssistant = true;
        }
        mergedOutcome = mergePremiseGuardOutcome(mergedOutcome, extracted);

        if (evaluation.action === GuardrailAction.BLOCK) {
          if (this.preCommitOriginalText === undefined) {
            this.preCommitOriginalText = draftText;
          }
          this.preCommitCommittedText = undefined;
          return { kind: 'rejected' };
        }
      }
    }

    const finalOutcome =
      mergedOutcome && draftQuarantineAssistant && !mergedOutcome.quarantineAssistant
        ? { ...mergedOutcome, quarantineAssistant: true }
        : mergedOutcome;

    return {
      kind: 'accepted',
      text: workingText,
      ...(finalOutcome ? { premiseGuardOutcome: finalOutcome } : {}),
    };
  }

  private startOrReusePreflight(entry: CoordinatedGuardEntry): CoordinatedPreflightState {
    const digest = computePreflightEvidenceDigest(
      this.currentMemoryContext,
      this.currentRagSources,
      this.recentHistory,
    );
    const existing = this.states.get(entry);
    if (existing && existing.digest === digest) {
      return existing;
    }

    const { svc } = entry;
    const closed = svc.config?.failClosed === true;
    const timeoutMs = svc.config?.timeoutMs;

    const state: CoordinatedPreflightState = {
      digest,
      decisionPromise: Promise.resolve('hold'),
    };

    const run = async (): Promise<'release' | 'hold'> => {
      if (typeof svc.preflightOutput !== 'function') {
        return 'hold';
      }
      const deadline = timeoutMs && timeoutMs > 0 ? new AbortController() : undefined;
      const { signal, cleanup } = combineSignals(deadline?.signal, this.abortSignal);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const callPromise = svc.preflightOutput({
          context: this.context,
          ...(this.userMessage !== undefined ? { userMessage: this.userMessage } : {}),
          ...(this.currentMemoryContext !== undefined ? { memoryContext: this.currentMemoryContext } : {}),
          ...(this.currentRagSources !== undefined ? { ragSources: this.currentRagSources } : {}),
          ...(this.recentHistory !== undefined ? { recentHistory: this.recentHistory } : {}),
          ...(this.currentLookupMemory !== undefined ? { lookupMemory: this.currentLookupMemory } : {}),
          ...(signal ? { deadlineSignal: signal } : {}),
        });

        const raw: GuardrailOutputPreflightResult | null | typeof COORDINATOR_TIMEOUT =
          timeoutMs && timeoutMs > 0
            ? await Promise.race([
                callPromise,
                new Promise<typeof COORDINATOR_TIMEOUT>((resolve) => {
                  timer = setTimeout(() => {
                    resolve(COORDINATOR_TIMEOUT);
                    deadline?.abort();
                  }, timeoutMs);
                }),
              ])
            : await callPromise;

        if (raw === COORDINATOR_TIMEOUT) {
          logGuardFailed(svc, 'timeout');
          if (closed) {
            state.timedOutOrErrorBlock = syntheticErrorBlock('Guardrail evaluation timed out', 'timeout', svc);
            return 'hold';
          }
          state.failedOpen = true;
          return 'release';
        }

        const validated = settledPreflight(raw, svc.id, closed);
        if (!validated) {
          return 'release';
        }
        const wrappedFailure = preflightFailureBlockOf(validated.handle, svc.id);
        if (wrappedFailure) {
          state.timedOutOrErrorBlock = wrappedFailure;
          return 'hold';
        }
        if (validated.handle !== undefined) {
          state.handle = validated.handle;
        }
        return validated.decision;
      } catch (error) {
        logGuardFailed(svc, 'error', error);
        if (closed) {
          state.timedOutOrErrorBlock = syntheticErrorBlock('Guardrail evaluation threw an error', 'error', svc);
          return 'hold';
        }
        state.failedOpen = true;
        return 'release';
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        cleanup();
      }
    };

    const decisionPromise = run();
    const finalized: CoordinatedPreflightState = {
      digest,
      decisionPromise,
      get handle() {
        return state.handle;
      },
      set handle(v: unknown) {
        state.handle = v;
      },
      get timedOutOrErrorBlock() {
        return state.timedOutOrErrorBlock;
      },
      get failedOpen() {
        return state.failedOpen;
      },
    };
    this.states.set(entry, finalized);
    return finalized;
  }

  private async evaluateEntryPreCommit(
    entry: CoordinatedGuardEntry,
    state: CoordinatedPreflightState,
    draftText: string,
    alreadyStreamed: boolean,
    microBufferExceeded: boolean,
  ): Promise<GuardrailEvaluationResult | null> {
    const { svc } = entry;
    const closed = svc.config?.failClosed === true;
    const timeoutMs = svc.config?.timeoutMs;

    await state.decisionPromise;
    if (state.timedOutOrErrorBlock) {
      return state.timedOutOrErrorBlock;
    }

    const deadline = timeoutMs && timeoutMs > 0 ? new AbortController() : undefined;
    const { signal, cleanup } = combineSignals(deadline?.signal, this.abortSignal);
    let timer: ReturnType<typeof setTimeout> | undefined;

    const invoke = async (): Promise<GuardrailEvaluationResult | null> => {
      const syntheticChunk: AgentOSFinalResponseChunk = {
        type: AgentOSResponseChunkType.FINAL_RESPONSE,
        streamId: this.streamId,
        gmiInstanceId: 'premise-coordinator',
        personaId: this.personaId ?? this.context.personaId ?? 'unknown_persona',
        isFinal: true,
        timestamp: new Date().toISOString(),
        finalResponseText: draftText,
        finalResponseTextPlain: renderPlainText(draftText),
      };

      return svc.evaluateOutput!({
        context: this.context,
        chunk: syntheticChunk,
        ...(this.currentRagSources !== undefined ? { ragSources: this.currentRagSources } : {}),
        ...(this.userMessage !== undefined ? { userMessage: this.userMessage } : {}),
        ...(this.currentMemoryContext !== undefined ? { memoryContext: this.currentMemoryContext } : {}),
        ...(this.recentHistory !== undefined ? { recentHistory: this.recentHistory } : {}),
        ...(this.isStructured() ? { structured: true } : {}),
        ...(state.handle !== undefined && !state.failedOpen ? { preflightHandle: state.handle } : {}),
        ...(alreadyStreamed ? { alreadyStreamed: true } : {}),
        ...(microBufferExceeded ? { microBufferExceeded: true } : {}),
        ...(this.currentLookupMemory !== undefined ? { lookupMemory: this.currentLookupMemory } : {}),
        ...(signal ? { deadlineSignal: signal } : {}),
      });
    };

    try {
      const raw: GuardrailEvaluationResult | null | typeof COORDINATOR_TIMEOUT =
        timeoutMs && timeoutMs > 0
          ? await Promise.race([
              invoke(),
              new Promise<typeof COORDINATOR_TIMEOUT>((resolve) => {
                timer = setTimeout(() => {
                  resolve(COORDINATOR_TIMEOUT);
                  deadline?.abort();
                }, timeoutMs);
              }),
            ])
          : await invoke();

      if (raw === COORDINATOR_TIMEOUT) {
        logGuardFailed(svc, 'timeout');
        if (closed) {
          const block = syntheticErrorBlock('Guardrail evaluation timed out', 'timeout', svc);
          state.timedOutOrErrorBlock = block;
          return block;
        }
        return null;
      }
      return raw;
    } catch (error) {
      logGuardFailed(svc, 'error', error);
      if (closed) {
        const block = syntheticErrorBlock('Guardrail evaluation threw an error', 'error', svc);
        state.timedOutOrErrorBlock = block;
        return block;
      }
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      cleanup();
    }
  }
}

/**
 * Create a {@link PremiseTurnCoordinator} when at least one active {@link PremiseContradictionGuardrail}
 * applies to the turn (`shouldEvaluateOutputForTurn(userMessage) !== false`); returns `undefined` otherwise
 * so non-cue turns and non-premise deployments incur zero coordinator overhead.
 */
export function createPremiseTurnCoordinator(
  options: PremiseTurnCoordinatorOptions,
): PremiseTurnCoordinator | undefined {
  const entries: CoordinatedGuardEntry[] = [];
  for (const svc of options.services) {
    if (!hasEvaluateOutput(svc)) continue;
    const underlying = unwrapGuardrailService(svc);
    if (!(underlying instanceof PremiseContradictionGuardrail)) continue;
    if (
      options.userMessage !== undefined &&
      typeof svc.shouldEvaluateOutputForTurn === 'function' &&
      !svc.shouldEvaluateOutputForTurn(options.userMessage)
    ) {
      continue;
    }
    entries.push({ svc, underlying });
  }
  if (entries.length === 0) return undefined;
  return new PremiseTurnCoordinator(entries, options);
}
