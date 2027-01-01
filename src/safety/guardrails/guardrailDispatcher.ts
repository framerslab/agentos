/**
 * @module guardrailDispatcher
 *
 * Dispatches guardrail evaluations for input and output processing.
 *
 * This module provides three main functions:
 * - {@link evaluateInputGuardrails} - Evaluate user input before orchestration
 * - {@link wrapOutputGuardrails} - Wrap output stream with guardrail filtering
 * - {@link createToolCallGate} - Judge a tool call before the runtime runs it
 *
 * @example
 * ```typescript
 * // Input evaluation
 * const outcome = await evaluateInputGuardrails(
 *   guardrailServices,
 *   userInput,
 *   guardrailContext
 * );
 *
 * if (outcome.evaluation?.action === GuardrailAction.BLOCK) {
 *   return createGuardrailBlockedStream(context, outcome.evaluation);
 * }
 *
 * // Output wrapping
 * const safeStream = wrapOutputGuardrails(
 *   guardrailServices,
 *   guardrailContext,
 *   outputStream,
 *   { streamId, personaId }
 * );
 * ```
 */
import { createHash } from 'node:crypto';
import { uuidv4 } from '../../core/utils/uuid.js';
import type { AgentOSInput } from '../../api/types/AgentOSInput';
import {
  AgentOSResponse,
  AgentOSResponseChunkType,
  type AgentOSErrorChunk,
  type AgentOSToolCallRequestChunk,
} from '../../api/types/AgentOSResponse';
import {
  GuardrailAction,
  type GuardrailContext,
  type GuardrailEvaluationResult,
  type GuardrailHold,
  type GuardrailMemoryLookup,
  type GuardrailOutputPayload,
  type IGuardrailService,
} from './IGuardrailService';
import { ParallelGuardrailDispatcher } from './ParallelGuardrailDispatcher';

/**
 * Normalize a service input (single, array, or undefined) into a flat array.
 *
 * Filters out falsy entries so callers never need null-checks.
 *
 * @param service - Single guardrail, array of guardrails, or undefined
 * @returns Non-empty array of valid guardrail services
 */
export function normalizeServices(
  service: IGuardrailService | IGuardrailService[] | undefined,
): IGuardrailService[] {
  return Array.isArray(service)
    ? service.filter(Boolean)
    : service
    ? [service]
    : [];
}

/**
 * Return `true` when a model `responseFormat` (or OpenAI `response_format` passthrough value)
 * requests JSON output (`'json_object'` or `'json_schema'`).
 */
export function isJsonResponseFormatOption(format: unknown): boolean {
  if (format === 'json_object' || format === 'json_schema') return true;
  if (typeof format === 'object' && format !== null) {
    const t = (format as { type?: unknown }).type;
    return t === 'json_object' || t === 'json_schema';
  }
  return false;
}

function appendLengthPrefixed(hash: ReturnType<typeof createHash>, value: string): void {
  hash.update(`${value.length}:`);
  hash.update(value);
  hash.update(';');
}

/**
 * Compute a collision-free, length-prefixed SHA-256 evidence digest over full `memoryContext`,
 * all `ragSources` (`id` and full `content`), and all `recentHistory` entries (`role` and full `content`).
 *
 * **Stage-A Preflight Reuse Rule:** `PremiseTurnCoordinator`, `ParallelGuardrailDispatcher`, and
 * `gmiSession` reuse an in-flight or settled Stage-A preflight handle if and only if this digest
 * matches the turn's current evidence. Any replacement of a RAG chunk (even with identical ID and
 * character length) or edit to an earlier history entry changes the digest and forces a fresh preflight.
 */
export function computePreflightEvidenceDigest(
  memoryContext: string | undefined,
  ragSources:
    | ReadonlyArray<{
        id?: string;
        source?: string;
        originalDocumentId?: string;
        content?: string;
      }>
    | undefined,
  recentHistory?: ReadonlyArray<{ role: string; content: string }>,
): string {
  const hash = createHash('sha256');
  hash.update('v1|mem|');
  appendLengthPrefixed(hash, memoryContext ?? '');
  const rag = ragSources ?? [];
  hash.update(`rag|${rag.length}|`);
  for (const chunk of rag) {
    const effectiveLabel = String(chunk.source || chunk.originalDocumentId || chunk.id || '');
    appendLengthPrefixed(hash, String(chunk.id ?? ''));
    appendLengthPrefixed(hash, effectiveLabel);
    appendLengthPrefixed(hash, String(chunk.originalDocumentId ?? ''));
    appendLengthPrefixed(hash, String(chunk.content ?? ''));
  }
  const hist = recentHistory ?? [];
  hash.update(`hist|${hist.length}|`);
  for (const entry of hist) {
    appendLengthPrefixed(hash, String(entry.role ?? ''));
    appendLengthPrefixed(hash, String(entry.content ?? ''));
  }
  return hash.digest('hex');
}

/**
 * Type guard to check if a guardrail service implements evaluateOutput.
 *
 * @param svc - The guardrail service to inspect
 * @returns `true` when `svc.evaluateOutput` is a callable function
 */
export function hasEvaluateOutput(
  svc: IGuardrailService,
): svc is IGuardrailService & {
  evaluateOutput: NonNullable<IGuardrailService['evaluateOutput']>;
} {
  return typeof (svc as IGuardrailService).evaluateOutput === 'function';
}

/**
 * Result of running input guardrails.
 *
 * Contains the potentially modified input and all evaluation results.
 * Check `evaluation.action` to determine if processing should continue.
 */
export interface GuardrailInputOutcome {
  /** Input after all sanitization (may be modified from original) */
  sanitizedInput: AgentOSInput;

  /** The last evaluation result. Convenience accessor; prefer `evaluations[]` for the full set. */
  evaluation?: GuardrailEvaluationResult | null;

  /** All evaluation results from all guardrails in execution order. */
  evaluations?: GuardrailEvaluationResult[];

  /** Always set by the dispatcher: what the evaluations amount to. */
  outcome?: GuardrailOutcome;
}

/**
 * Options for output guardrail wrapping.
 */
export interface GuardrailOutputOptions {
  /** Stream identifier for error chunks */
  streamId: string;

  /** Save the released draft before the host receives its calls. @internal */
  onToolPause?: (streamId: string, text: string) => Promise<void>;

  /** Persona ID for error chunks */
  personaId?: string;

  /** Input evaluations to attach to first output chunk */
  inputEvaluations?: GuardrailEvaluationResult[] | null;

  /** RAG sources to thread through to output guardrails for grounding verification */
  ragSources?: import('../../cognition/rag').RagRetrievedChunk[];

  /** Raw user message for the current turn, threaded to output guardrails. */
  userMessage?: string;

  /** Assembled memory context for the current turn, threaded to output guardrails. */
  memoryContext?: string;

  /** Bounded recent conversation turns prior to the draft reply (oldest to newest), threaded to output guardrails. */
  recentHistory?: ReadonlyArray<{ role: string; content: string }>;

  /** True when the reply is a structured/schema-constrained output that sanitizers should not rewrite as prose. */
  structured?: boolean;

  /** Optional scoped read-only lookup into untruncated session history and exact-words / assistant memory. */
  lookupMemory?: GuardrailMemoryLookup;

  /** Caller abort signal combined with each guardrail's deadline signal during output evaluation. */
  abortSignal?: AbortSignal;

  /**
   * Hold every TEXT_DELTA until the final guards have judged the whole reply. Allowed or flagged, the held deltas
   * go out before the final chunk; blocked or sanitized, they are dropped, so the caller never sees text the guards
   * refused. An actionable tool call closes the window: the text so far is judged as a final reply before it.
   */
  holdUntilFinal?: boolean;

  /**
   * When `true` alongside `holdUntilFinal: true`, disables early micro-buffer delta flushing
   * (including short-reply overflow flushing) while keeping concurrent Stage-A `preflightOutput()` active.
   * Used when evaluating a non-streamed whole reply or refusal wrapped in a synthetic single-chunk stream.
   */
  disableMicroBufferEarlyRelease?: boolean;

  /** True when streaming deltas were already flushed to the caller prior to final output evaluation. */
  alreadyStreamed?: boolean;

  /** True when streaming deltas flushed specifically because `microBufferMs` expired under `flush_and_flag`. */
  microBufferExceeded?: boolean;

  /** Pre-started Stage-A preflight states keyed by guardrail service instance. */
  preflightEntries?: ReadonlyMap<IGuardrailService, GuardrailPreflightEntryState>;

  /** Per-turn premise preflight & pre-commit coordinator shared with `AgentOSOrchestrator`. */
  premiseCoordinator?: import('../../api/runtime/premiseTurnCoordinator').PremiseTurnCoordinator;

  /**
   * Optional hook invoked when `wrapOutput` exits early (e.g. consumer `break`) while a speculative
   * micro-buffer `iterator.next()` read is still in flight, allowing upstream adapters to cancel
   * their own wrapped source read before `iterator.return()` runs.
   */
  onCancelPendingRead?: () => void;

  /** Called once with the final verdict on the reply: blocked, sanitized, flagged or allowed. A throw is logged and ignored. */
  onVerdict?: (verdict: GuardrailOutputVerdict) => void | Promise<void>;

  /**
   * Picks which evaluation ends the reply, or answers undefined when none does. Called with every evaluation the
   * guards have answered on the chunk so far, in registration order: once the parallel phase has settled (a picker
   * that answers undefined lets the chunk pass), and when a phase 1 guard answers a BLOCK, which is then the last entry
   * and ends the reply whatever the picker answers. Default: the first BLOCK without a hold, else the first hold. A
   * reply the picker lets pass reaches `onVerdict` as flagged or allowed, never as blocked.
   */
  pickBlock?: (evaluations: readonly GuardrailEvaluationResult[]) => GuardrailEvaluationResult | undefined;
}

/** Pre-started Stage-A preflight state passed into output evaluation when preflight began before streaming. */
export interface GuardrailPreflightEntryState {
  /** Optional evidence digest snapshot for which this pre-started entry was launched. */
  readonly digest?: string;
  /** Resolves to `'release'` or `'hold'` once Stage-A preflight settles or times out. */
  readonly decisionPromise: Promise<'release' | 'hold'>;
  /** Latest opaque handle returned by `preflightOutput()`. */
  readonly getHandle: () => unknown;
  /** Synthetic fail-closed BLOCK when Stage-A preflight exceeded `config.timeoutMs` or threw under `failClosed`. */
  readonly getFailureBlock?: () => GuardrailEvaluationResult | undefined;
  /** True when Stage-A preflight exceeded `config.timeoutMs` or threw under fail-open posture. */
  readonly isFailedOpen?: () => boolean;
}

/** The verdict on a reply, as {@link GuardrailOutputOptions.onVerdict} receives it. */
export interface GuardrailOutputVerdict {
  streamId: string;
  action: GuardrailAction;
  /** The id of the guard that blocked, when it has one. */
  guardrailId?: string;
  reasonCode?: string;
  /** Set when the block that decided is a hold: the content waits for a person's review. */
  hold?: GuardrailHold;
  /** The text the caller receives: the replacement after a block with one, the reply after a pass, else null. */
  finalText: string | null;
  /** The reply's text as the guards judged it, before any rewrite; null for a verdict on a streamed delta, which judged no whole reply. */
  originalText: string | null;
  /**
   * The ids of the actionable tool calls (`executionMode: 'external'`) a block withheld from the caller: the calls of
   * the tool-call chunk it ended the stream in place of, or of the tool-call chunk after the text it
   * blocked. AgentOS drops the pause the runtime saved for them when the turn stopped for them. Unset when a verdict
   * withheld no actionable call; after such a block AgentOS drops the pause the turn saves later, once the turn ends,
   * and never offers it meanwhile.
   */
  toolCallIds?: string[];
  /** All final output guardrail evaluations in registration order, when final evaluation ran. */
  evaluations?: readonly GuardrailEvaluationResult[];
  /** Closed allowlisted premise verdict extracted from final output evaluations, when present. */
  premiseGuardVerdict?: import('./builtin/PremiseContradictionGuardrail').PremiseGuardVerdict;
}

/**
 * Metadata entry attached to response chunks.
 *
 * Compact representation of a {@link GuardrailEvaluationResult} that gets
 * embedded into chunk `metadata.guardrail.input[]` / `metadata.guardrail.output[]`.
 */
export interface GuardrailMetadataEntry {
  action: GuardrailAction;
  reason?: string;
  reasonCode?: string;
  /** Set on a BLOCK that keeps the content back for a person's review. */
  hold?: GuardrailHold;
  metadata?: Record<string, unknown>;
}

/** What a list of evaluations amounts to. A hold is a BLOCK that asks for a person's review. */
export type GuardrailOutcome = 'allow' | 'flag' | 'sanitize' | 'hold' | 'block';

/** Whether an evaluation is a hold: a BLOCK that carries `hold`. A `hold` on any other action is ignored. */
export function isGuardrailHold(e: GuardrailEvaluationResult | null | undefined): boolean {
  return !!e && e.action === GuardrailAction.BLOCK && e.hold !== undefined && e.hold !== null;
}

/** block when any BLOCK has no hold; else hold when a BLOCK has one; else flag when any FLAG; else sanitize when any SANITIZE; else allow. */
export function guardrailOutcomeOf(evaluations: readonly GuardrailEvaluationResult[]): GuardrailOutcome {
  let hold = false; let flag = false; let sanitize = false;
  for (const e of evaluations) {
    if (e.action === GuardrailAction.BLOCK) { if (!isGuardrailHold(e)) return 'block'; hold = true; }
    else if (e.action === GuardrailAction.FLAG) flag = true;
    else if (e.action === GuardrailAction.SANITIZE) sanitize = true;
  }
  return hold ? 'hold' : flag ? 'flag' : sanitize ? 'sanitize' : 'allow';
}

/** A BLOCK that asks for review under `reviewCode`, with any other fields a guard wants on it. */
export function holdResult(reviewCode: string, rest: Omit<GuardrailEvaluationResult, 'action' | 'hold'> = {}): GuardrailEvaluationResult {
  return { ...rest, action: GuardrailAction.BLOCK, hold: { reviewCode } };
}

/** One evaluation as the moderation entry points report it: no `reason`, no `details`. */
export type ModerationEvaluation = Omit<GuardrailMetadataEntry, 'reason'>;

const REASON_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const REVIEW_CODE = /^[A-Za-z0-9_]{1,64}$/;

/** Drops `reason` and `details`, and writes a `reasonCode` that is not a word, or a `hold.reviewCode` outside its shape, as `INVALID_CODE`. */
export function toModerationEvaluation(evaluation: GuardrailEvaluationResult): ModerationEvaluation {
  const reported: ModerationEvaluation = { action: evaluation.action };
  if (evaluation.reasonCode !== undefined) {
    reported.reasonCode = typeof evaluation.reasonCode === 'string' && REASON_CODE.test(evaluation.reasonCode) ? evaluation.reasonCode : 'INVALID_CODE';
  }
  if (isGuardrailHold(evaluation)) {
    const code = evaluation.hold!.reviewCode;
    reported.hold = { reviewCode: typeof code === 'string' && REVIEW_CODE.test(code) ? code : 'INVALID_CODE' };
  }
  if (evaluation.metadata !== undefined) reported.metadata = evaluation.metadata;
  return reported;
}

/**
 * Evaluate user input through all registered guardrails.
 *
 * Runs guardrails in sequence, allowing each to modify or block the input.
 * If any guardrail returns {@link GuardrailAction.BLOCK}, evaluation stops
 * immediately and the blocked result is returned.
 *
 * @param service - Single guardrail or array of guardrails to evaluate
 * @param input - User input to evaluate
 * @param context - Conversation context for policy decisions
 * @returns Outcome containing sanitized input and all evaluations
 *
 * @example
 * ```typescript
 * const outcome = await evaluateInputGuardrails(
 *   [contentFilter, piiRedactor],
 *   userInput,
 *   { userId: 'user-123', sessionId: 'session-abc' }
 * );
 *
 * if (outcome.evaluation?.action === GuardrailAction.BLOCK) {
 *   // Input was blocked - return error stream
 *   yield* createGuardrailBlockedStream(context, outcome.evaluation);
 *   return;
 * }
 *
 * // Use sanitized input for orchestration
 * const cleanInput = outcome.sanitizedInput;
 * ```
 */
export async function evaluateInputGuardrails(
  service: IGuardrailService | IGuardrailService[] | undefined,
  input: AgentOSInput,
  context: GuardrailContext,
): Promise<GuardrailInputOutcome> {
  // Delegate to the two-phase parallel dispatcher.
  // normalizeServices handles single / array / undefined normalization.
  return ParallelGuardrailDispatcher.evaluateInput(normalizeServices(service), input, context);
}

/**
 * Create a stream that emits a single error chunk for blocked content.
 *
 * Use this when input evaluation returns {@link GuardrailAction.BLOCK}
 * to generate an appropriate error response without invoking orchestration.
 *
 * @param context - Guardrail context for the error details
 * @param evaluation - The blocking evaluation result
 * @param options - Stream options (streamId, personaId)
 * @returns Async generator yielding a single ERROR chunk
 *
 * @example
 * ```typescript
 * if (outcome.evaluation?.action === GuardrailAction.BLOCK) {
 *   yield* createGuardrailBlockedStream(
 *     guardrailContext,
 *     outcome.evaluation,
 *     { streamId: 'stream-123', personaId: 'support-agent' }
 *   );
 *   return;
 * }
 * ```
 */
export async function* createGuardrailBlockedStream(
  context: GuardrailContext,
  evaluation: GuardrailEvaluationResult,
  options?: GuardrailOutputOptions,
): AsyncGenerator<AgentOSResponse, void, undefined> {
  const streamId = options?.streamId ?? uuidv4();
  const errorChunk: AgentOSErrorChunk = {
    type: AgentOSResponseChunkType.ERROR,
    streamId,
    gmiInstanceId: 'guardrail',
    personaId: options?.personaId ?? context.personaId ?? 'unknown_persona',
    isFinal: true,
    timestamp: new Date().toISOString(),
    code: evaluation.reasonCode ?? 'GUARDRAIL_BLOCKED',
    message: evaluation.reason ?? 'Request blocked by guardrail policy.',
    details: {
      action: evaluation.action,
      metadata: evaluation.metadata,
      context,
      ...(isGuardrailHold(evaluation) ? { hold: evaluation.hold } : {}),
    },
  };
  yield errorChunk;
}

/**
 * Wrap a response stream with guardrail filtering.
 *
 * Creates an async generator that evaluates each chunk through registered
 * guardrails before yielding to the client. Supports both real-time streaming
 * evaluation and final-only evaluation based on guardrail configuration.
 *
 * **Evaluation Strategy:**
 * - Guardrails with `config.evaluateStreamingChunks === true` evaluate TEXT_DELTA chunks
 * - Guardrails with `config.evaluateToolCalls === true` evaluate TOOL_CALL_REQUEST chunks
 * - All guardrails evaluate the chunks that carry `isFinal: true` (the
 *   FINAL_RESPONSE, an ERROR); other chunks pass through unevaluated
 * - Rate limiting via `config.maxStreamingEvaluations` per guardrail
 *
 * **Actions:**
 * - {@link GuardrailAction.BLOCK} - Terminates stream immediately with error chunk
 * - {@link GuardrailAction.SANITIZE} - Replaces chunk content with `modifiedText`;
 *   on a TOOL_CALL_REQUEST chunk it is applied as a BLOCK
 * - {@link GuardrailAction.FLAG} / {@link GuardrailAction.ALLOW} - Passes through
 *
 * @param service - Single guardrail or array of guardrails
 * @param context - Conversation context for policy decisions
 * @param stream - Source response stream to wrap
 * @param options - Stream options and input evaluations to attach
 * @returns Wrapped stream with guardrail filtering applied
 *
 * @example
 * ```typescript
 * // Wrap output stream with PII redaction
 * const safeStream = wrapOutputGuardrails(
 *   [piiRedactor, contentFilter],
 *   guardrailContext,
 *   orchestratorStream,
 *   { streamId: 'stream-123', inputEvaluations }
 * );
 *
 * for await (const chunk of safeStream) {
 *   // Chunks are filtered/sanitized before reaching here
 *   yield chunk;
 * }
 * ```
 */
export async function* wrapOutputGuardrails(
  service: IGuardrailService | IGuardrailService[] | undefined,
  context: GuardrailContext,
  stream: AsyncGenerator<AgentOSResponse, void, undefined>,
  options: GuardrailOutputOptions,
): AsyncGenerator<AgentOSResponse, void, undefined> {
  // Delegate to the two-phase parallel dispatcher.
  // normalizeServices handles single / array / undefined normalization.
  yield* ParallelGuardrailDispatcher.wrapOutput(normalizeServices(service), context, stream, options);
}

/**
 * Judges one TOOL_CALL_REQUEST chunk with the guardrails that set `config.evaluateToolCalls`, as the output stream
 * judges the tool-call chunks it carries: resolves to the blocking evaluation (a SANITIZE is applied as a BLOCK), or to
 * null when the guardrails let the chunk pass. `ragSources` reach the guardrails as the stream's sources do.
 */
export type GuardrailToolCallGate = (
  chunk: AgentOSToolCallRequestChunk,
  ragSources?: GuardrailOutputPayload['ragSources'],
) => Promise<GuardrailEvaluationResult | null>;

/**
 * Create the tool-call gate over the guardrails that evaluate tool calls. AgentOS asks it about the calls the runtime
 * runs itself (`executionMode: 'internal'`) before any call of their model step runs: each call alone, then the
 * step's calls that pass alone together, as the stream's chunk for the step holds them, each time with the sources the
 * turn retrieved. A block refuses the calls it was asked about, and their tools never run.
 *
 * @param service - Single guardrail or array of guardrails
 * @param context - Conversation context for policy decisions
 * @returns The gate, or undefined when no guardrail sets `config.evaluateToolCalls`
 */
export function createToolCallGate(
  service: IGuardrailService | IGuardrailService[] | undefined,
  context: GuardrailContext,
): GuardrailToolCallGate | undefined {
  const services = normalizeServices(service);
  if (!services.some((svc) => hasEvaluateOutput(svc) && svc.config?.evaluateToolCalls === true)) {
    return undefined;
  }
  return async (chunk, ragSources) => {
    const verdict = await ParallelGuardrailDispatcher.evaluateToolCall(services, context, chunk, ragSources);
    return verdict.outcome === 'block' ? verdict.evaluation : null;
  };
}

/**
 * Convert a full {@link GuardrailEvaluationResult} into the compact
 * {@link GuardrailMetadataEntry} shape that gets embedded in chunk metadata.
 *
 * Strips heavy fields (`details`, `modifiedText`) that are not needed
 * for downstream telemetry / observability.
 *
 * @param evaluation - The evaluation to serialize
 * @returns A lightweight metadata entry suitable for chunk embedding
 */
export function serializeEvaluation(evaluation: GuardrailEvaluationResult): GuardrailMetadataEntry {
  return {
    action: evaluation.action,
    reason: evaluation.reason,
    reasonCode: evaluation.reasonCode,
    metadata: evaluation.metadata,
    ...(isGuardrailHold(evaluation) ? { hold: evaluation.hold } : {}),
  };
}

/**
 * Attach guardrail evaluation metadata to a response chunk.
 *
 * Merges new input/output evaluation entries into any existing
 * `metadata.guardrail` structure on the chunk. The result is a
 * shallow-cloned chunk — the original is never mutated.
 *
 * @param chunk   - The response chunk to annotate
 * @param entry   - Input and/or output metadata entries to merge
 * @returns A new chunk with guardrail metadata merged in
 */
export function withGuardrailMetadata(
  chunk: AgentOSResponse,
  entry: {
    input?: GuardrailMetadataEntry | GuardrailMetadataEntry[];
    output?: GuardrailMetadataEntry | GuardrailMetadataEntry[];
  },
): AgentOSResponse {
  const existingMetadata = chunk.metadata ?? {};
  const existingGuardrail = (existingMetadata.guardrail as Record<string, unknown>) ?? {};

  const existingInput = Array.isArray(existingGuardrail.input)
    ? (existingGuardrail.input as GuardrailMetadataEntry[])
    : existingGuardrail.input
    ? [existingGuardrail.input as GuardrailMetadataEntry]
    : [];
  const existingOutput = Array.isArray(existingGuardrail.output)
    ? (existingGuardrail.output as GuardrailMetadataEntry[])
    : existingGuardrail.output
    ? [existingGuardrail.output as GuardrailMetadataEntry]
    : [];

  const incomingInput = normalizeMetadata(entry.input);
  const incomingOutput = normalizeMetadata(entry.output);

  const mergedInput = existingInput.concat(incomingInput);
  const mergedOutput = existingOutput.concat(incomingOutput);

  const guardrail: Record<string, unknown> = {
    ...existingGuardrail,
    ...(mergedInput.length ? { input: mergedInput } : {}),
    ...(mergedOutput.length ? { output: mergedOutput } : {}),
  };

  return {
    ...chunk,
    metadata: {
      ...existingMetadata,
      guardrail,
    },
  };
}

function normalizeMetadata(
  entry?: GuardrailMetadataEntry | GuardrailMetadataEntry[],
): GuardrailMetadataEntry[] {
  if (!entry) {
    return [];
  }
  return Array.isArray(entry) ? entry : [entry];
}
