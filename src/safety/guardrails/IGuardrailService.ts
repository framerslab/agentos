import type { AgentOSInput } from '../../api/types/AgentOSInput';
import type { AgentOSResponse } from '../../api/types/AgentOSResponse';
import type { ModerationContext } from './ModerationContext';

/**
 * High-level outcome emitted by a guardrail evaluation.
 *
 * The action instructs AgentOS how to handle evaluated content:
 * - {@link GuardrailAction.ALLOW} - Pass through unchanged
 * - {@link GuardrailAction.FLAG} - Pass through but record metadata
 * - {@link GuardrailAction.SANITIZE} - Replace content with modified version
 * - {@link GuardrailAction.BLOCK} - Reject/terminate the interaction
 *
 * @example
 * ```typescript
 * // Allow content to pass
 * return { action: GuardrailAction.ALLOW };
 *
 * // Block harmful content
 * return {
 *   action: GuardrailAction.BLOCK,
 *   reason: 'Content violates policy',
 *   reasonCode: 'POLICY_VIOLATION'
 * };
 *
 * // Redact sensitive information
 * return {
 *   action: GuardrailAction.SANITIZE,
 *   modifiedText: text.replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[SSN REDACTED]')
 * };
 * ```
 */
export enum GuardrailAction {
  /**
   * Allow the content to pass through unchanged.
   * Use when content passes all policy checks.
   */
  ALLOW = 'allow',

  /**
   * Allow the request/response but record metadata for analytics or audit.
   * Content passes through, but the evaluation is logged for review.
   */
  FLAG = 'flag',

  /**
   * Continue processing after replacing content with a sanitized version.
   * Use for PII redaction, profanity filtering, or content modification.
   * Requires {@link GuardrailEvaluationResult.modifiedText} to be set.
   */
  SANITIZE = 'sanitize',

  /**
   * Block the interaction entirely and return an error to the host.
   * Use for policy violations, harmful content, or security threats.
   * Terminates the stream immediately when used in output evaluation.
   */
  BLOCK = 'block',
}

/**
 * Lightweight description of the conversational context for guardrail decisions.
 *
 * Provides identity and session information to help guardrails make
 * context-aware decisions (e.g., different policies per user tier).
 *
 * @example
 * ```typescript
 * const context: GuardrailContext = {
 *   userId: 'user-123',
 *   sessionId: 'session-abc',
 *   personaId: 'support-agent',
 *   metadata: { userTier: 'premium', region: 'EU' }
 * };
 * ```
 */
export interface GuardrailContext {
  /** Unique identifier for the user making the request */
  userId: string;

  /** Current session identifier */
  sessionId: string;

  /** Active persona/agent identity (if applicable) */
  personaId?: string;

  /** Conversation thread identifier */
  conversationId?: string;

  /** Operating mode (e.g., 'debug', 'production') */
  mode?: string;

  /** Additional context for guardrail evaluation */
  metadata?: Record<string, unknown>;

  /** Where the content appears and who wrote it: ids and words, checked by the moderation entry points before any guard runs. */
  moderation?: ModerationContext;

  /**
   * Set by `moderateContent()`, one per call: aborted once a guard's answer names a code the host listed in
   * `stopVendorsOn`. A guard that calls a vendor reads it before each request and starts none once it is aborted.
   */
  vendorSignal?: AbortSignal;
}

/** Asks for a person's review of content a guard keeps back. */
export interface GuardrailHold {
  /** Why a person must look: a code the host maps to its review queue. Letters, digits and underscores, at most 64. */
  reviewCode: string;
}

/**
 * Result returned by a guardrail evaluation.
 *
 * Contains the action to take and optional context about why.
 * This result is attached to response chunk metadata for observability.
 *
 * @example
 * ```typescript
 * // Block with explanation
 * const result: GuardrailEvaluationResult = {
 *   action: GuardrailAction.BLOCK,
 *   reason: 'Content contains prohibited material',
 *   reasonCode: 'CONTENT_POLICY_001',
 *   metadata: { category: 'violence', confidence: 0.95 }
 * };
 *
 * // Sanitize PII
 * const result: GuardrailEvaluationResult = {
 *   action: GuardrailAction.SANITIZE,
 *   modifiedText: 'Contact me at [EMAIL REDACTED]',
 *   reasonCode: 'PII_REDACTED'
 * };
 * ```
 */
export interface GuardrailEvaluationResult {
  /** The action AgentOS should take based on this evaluation */
  action: GuardrailAction;

  /**
   * Human-readable reason for the action.
   * May be shown to end users or logged for audit.
   */
  reason?: string;

  /**
   * Machine-readable code identifying the policy or rule triggered.
   * Useful for analytics and automated handling.
   */
  reasonCode?: string;

  /**
   * Additional metadata for analytics, audit, or debugging.
   * Persisted in response chunk metadata.
   */
  metadata?: Record<string, unknown>;

  /**
   * Detailed information about the evaluation (e.g., moderation scores,
   * stack traces, matched patterns). Not shown to users.
   */
  details?: unknown;

  /**
   * Replacement text when action is {@link GuardrailAction.SANITIZE}.
   * For input evaluation: replaces textInput before orchestration.
   * For output evaluation: replaces textDelta (streaming) or finalResponseText (final).
   */
  modifiedText?: string | null;

  /**
   * With {@link GuardrailAction.BLOCK} on output (a streamed delta or the final response): a non-empty string is the
   * fixed reply the caller receives in place of the model's, as a FINAL_RESPONSE whose guardrail metadata records the
   * block, instead of an error chunk; an empty string or no value yields the error chunk. A product's safety templates
   * answer this way, so a person reads a fixed text and never a raw failure.
   */
  replacementText?: string;

  /**
   * With BLOCK only: the content is kept back for a person's review, not refused. Every enforcement point treats
   * the result as the BLOCK it is, so nothing it keeps back is delivered. On any other action it is ignored.
   */
  hold?: GuardrailHold;
}

/**
 * Payload for input guardrail evaluation.
 *
 * Provided to {@link IGuardrailService.evaluateInput} before the request
 * enters the orchestration pipeline. Use this to validate, sanitize,
 * or block user input before processing.
 */
export interface GuardrailInputPayload {
  /** Conversational context for policy decisions */
  context: GuardrailContext;

  /** The user's input request to evaluate */
  input: AgentOSInput;

  /**
   * Aborted when the dispatcher stops waiting for this evaluation: the guard's deadline (`config.timeoutMs`, or the
   * one a required guard's spec gives it) has passed and the dispatcher has already answered. A guard that sends the
   * input to a vendor starts no further request once it is aborted. Absent when the guard runs with no deadline.
   */
  deadlineSignal?: AbortSignal;
}

/**
 * Payload for output guardrail evaluation.
 *
 * Provided to {@link IGuardrailService.evaluateOutput} before response
 * chunks are emitted to the client. Use this to filter, redact,
 * or block agent output.
 *
 * @remarks
 * Every guardrail is called for each chunk of the turn's output stream that
 * carries `isFinal: true` (the FINAL_RESPONSE, an ERROR the turn yields). With
 * {@link GuardrailConfig.evaluateStreamingChunks} set, it is also called for
 * each TEXT_DELTA chunk (real-time filtering), and with
 * {@link GuardrailConfig.evaluateToolCalls} set, for each TOOL_CALL_REQUEST
 * chunk. Other chunks are not evaluated, and neither is the ERROR that
 * `processRequest()` yields from its own `catch` or for an input guardrail's
 * BLOCK.
 */
export interface GuardrailOutputPayload {
  /** Conversational context for policy decisions */
  context: GuardrailContext;

  /** The response chunk to evaluate */
  chunk: AgentOSResponse;

  /**
   * RAG source chunks retrieved for this request.
   * Available to output guardrails for grounding verification.
   * Persists across all chunks in a stream (not just the final chunk).
   * Undefined when no RAG retrieval was performed.
   */
  ragSources?: import('../../cognition/rag').RagRetrievedChunk[];

  /**
   * Aborted when the dispatcher stops waiting for this evaluation: the guard's deadline (`config.timeoutMs`, or the
   * one a required guard's spec gives it) has passed and the dispatcher has already answered. A guard that calls a
   * vendor starts no further request once it is aborted. Absent when the guard runs with no deadline.
   */
  deadlineSignal?: AbortSignal;

  /**
   * Raw user message for the current turn, when available from the caller or runtime.
   * Makes output guardrails stateless-safe across tool continuations, output-only stages,
   * and concurrent requests sharing a session id.
   */
  userMessage?: string;

  /**
   * Assembled memory context for the current turn (cognitive memory and/or external memory provider recall),
   * available to output guardrails for consistency and false-premise checking.
   */
  memoryContext?: string;

  /**
   * Bounded recent conversation turns prior to the draft reply (oldest to newest),
   * available to output guardrails for newest-wins premise verification.
   */
  recentHistory?: ReadonlyArray<{ role: string; content: string }>;

  /**
   * True when the reply under evaluation is a structured/schema-constrained output that must not be rewritten
   * into free-form prose by text sanitizers.
   */
  structured?: boolean;

  /**
   * Opaque per-turn handle returned by {@link IGuardrailService.preflightOutput} and echoed back
   * during final output evaluation so guards can reuse concurrent preflight work.
   */
  preflightHandle?: unknown;

  /**
   * True when streaming deltas for this turn have already been flushed to the caller
   * (rewriting is no longer possible; guards may still classify/flag for post-turn quarantine).
   */
  alreadyStreamed?: boolean;

  /**
   * True when {@link alreadyStreamed} occurred specifically because {@link GuardrailConfig.microBufferMs}
   * expired under `microBufferOverflow: 'flush_and_flag'` before preflight settled.
   */
  microBufferExceeded?: boolean;

  /**
   * Optional scoped read-only lookup into untruncated session history and exact-words / assistant memory.
   */
  lookupMemory?: GuardrailMemoryLookup;
}

/** Targeted read-only lookup query into untruncated history and exact-words / assistant memory. */
export interface GuardrailMemoryLookupQuery {
  claimText: string;
  keywords: readonly string[];
  preferAssistantUtterances?: boolean;
  /** Number of recent transcript messages already provided to this verifier. */
  recentHistoryCount?: number;
  limit?: number;
}

/** Single hit returned by {@link GuardrailMemoryLookup}. */
export interface GuardrailMemoryLookupHit {
  source: 'history' | 'memory_exact' | 'memory_assistant';
  role?: 'user' | 'assistant';
  content: string;
  createdAt?: number;
}

/** Targeted read-only lookup callback supplied to output guardrails. */
export type GuardrailMemoryLookup = (
  query: GuardrailMemoryLookupQuery,
) => Promise<readonly GuardrailMemoryLookupHit[]>;

/** Payload passed to {@link IGuardrailService.preflightOutput} once turn evidence is assembled. */
export interface GuardrailOutputPreflightPayload {
  context: GuardrailContext;
  userMessage?: string;
  memoryContext?: string;
  ragSources?: import('../../cognition/rag').RagRetrievedChunk[];
  recentHistory?: ReadonlyArray<{ role: string; content: string }>;
  structured?: boolean;
  lookupMemory?: GuardrailMemoryLookup;
  /** Combined guard deadline signal + caller/turn abortSignal + context.vendorSignal. */
  deadlineSignal?: AbortSignal;
}

/** Result returned by {@link IGuardrailService.preflightOutput}. */
export interface GuardrailOutputPreflightResult {
  /**
   * - `'release'`: Claim preflight cleared (supported, user_revision, low confidence, or fail-open error).
   * - `'hold'`: Potential false premise (conflict or absent) or fail-closed error; retain buffered deltas until final.
   */
  decision: 'release' | 'hold';
  /** Opaque per-turn handle echoed back on {@link GuardrailOutputPayload.preflightHandle}. */
  handle?: unknown;
  metadata?: Record<string, unknown>;
}

/**
 * Configuration for guardrail evaluation behavior.
 *
 * Controls when and how often guardrails evaluate content.
 * Use these settings to balance safety requirements against
 * performance and cost constraints.
 *
 * @example
 * ```typescript
 * // Real-time PII redaction with rate limiting
 * const config: GuardrailConfig = {
 *   evaluateStreamingChunks: true,
 *   maxStreamingEvaluations: 50
 * };
 *
 * // Cost-efficient final-only evaluation (default)
 * const config: GuardrailConfig = {
 *   evaluateStreamingChunks: false
 * };
 * ```
 */
export interface GuardrailConfig {
  /**
   * Enable real-time evaluation of streaming chunks.
   *
   * When `true`, also evaluates each TEXT_DELTA chunk during streaming.
   * When `false` (default), evaluates only the output stream's chunks that
   * carry `isFinal: true` (the FINAL_RESPONSE, an ERROR the turn yields),
   * which every guardrail evaluates either way.
   *
   * **Performance Impact:**
   * - Streaming: Adds 1-500ms latency per TEXT_DELTA chunk
   * - Final-only: Adds 1-500ms latency once per response
   *
   * **Cost Impact:**
   * - Streaming: May trigger LLM calls per chunk (expensive)
   * - Final-only: Single evaluation per response (cost-efficient)
   *
   * **Use Cases:**
   * - Streaming (`true`): Real-time PII redaction, immediate blocking
   * - Final-only (`false`): Policy checks needing full context, cost-sensitive
   *
   * @default false
   */
  evaluateStreamingChunks?: boolean;

  /**
   * Evaluate the tool calls a turn requests.
   *
   * When `true`, `evaluateOutput` also receives each TOOL_CALL_REQUEST chunk
   * of a guarded output stream, as the stream carries it: `chunk.toolCalls`
   * lists each call's `id`, `name` and parsed `arguments`. The verdict
   * applies as it does to text:
   * - BLOCK ends the stream with the guard's verdict (the error chunk, or the
   *   final response holding `replacementText`) in place of the chunk, so the
   *   stream never hands the host an actionable call
   *   (`executionMode: 'external'`) to execute. AgentOS drops the pause the
   *   runtime saved for that call when the turn stopped for it:
   *   `getPendingExternalToolRequest()` no longer returns it, the
   *   conversation answers the call with a refused tool result, and the
   *   stream cannot be continued with a result for it. A block on a chunk
   *   that holds no actionable call (the chunk of calls the runtime runs
   *   itself, or a streamed delta) ends the stream while the turn goes on
   *   inside the runtime; when the turn then stops for calls the host runs,
   *   AgentOS drops that pause the same way once the turn ends, and until
   *   then the pause is neither offered nor resumed nor continued.
   * - SANITIZE cannot rewrite a tool call; it is applied as a BLOCK that keeps
   *   the guard's reason and reason code.
   * - FLAG and ALLOW pass the chunk on with the evaluation in its
   *   `metadata.guardrail.output`.
   *
   * AgentOS also asks the guard about each call the runtime executes itself
   * (`executionMode: 'internal'`) before the call runs, as a
   * TOOL_CALL_REQUEST chunk holding that one call, with the sources the turn
   * retrieved in `ragSources`. A BLOCK (or a SANITIZE) refuses the call: the
   * tool does not run, and the model receives a refused tool result (code
   * `AUTH_PERMISSION_DENIED`), as it does for a permission refusal. When a
   * model step asks for several such calls, each is judged before any of
   * them runs, and the calls that pass alone are judged once more together,
   * as the stream's chunk for the step holds them; a block there refuses
   * each of them. The guard also judges the stream's chunk for the step,
   * where a block ends the stream.
   *
   * When `false` (default), the guard never receives a tool-call chunk. The
   * flag is opt-in because a guard written for text may read any chunk it is
   * given as text.
   *
   * @default false
   */
  evaluateToolCalls?: boolean;

  /**
   * Maximum streaming evaluations per guarded stream (the turn's stream and
   * each continuation stream after a tool result count on their own).
   *
   * Rate-limits streaming evaluations to control cost and performance.
   * Only applies when {@link evaluateStreamingChunks} is `true`.
   * After reaching the limit, remaining chunks pass through unevaluated.
   *
   * The output dispatcher counts evaluations per stream by the guardrail
   * object's `id` property. Streaming sanitizers (`canSanitize: true`) that
   * have no `id` share one count; give each of them an `id`.
   *
   * @default undefined (no limit)
   */
  maxStreamingEvaluations?: number;

  /**
   * Whether this guardrail may return SANITIZE actions that modify content.
   *
   * When true, this guardrail runs in Phase 1 (sequential) of the parallel
   * dispatcher — it sees and can modify text produced by prior sanitizers.
   * Each sanitizer receives the cumulative sanitized text from all preceding
   * sanitizers in registration order.
   *
   * When false or omitted, this guardrail runs in Phase 2 (parallel) on
   * the already-sanitized text from Phase 1. It may return BLOCK, FLAG, or
   * ALLOW. If a Phase 2 guardrail returns SANITIZE, the action is
   * **downgraded to FLAG** with a warning logged, because concurrent
   * sanitization would produce non-deterministic results.
   *
   * @default false
   */
  canSanitize?: boolean;

  /**
   * Maximum time in milliseconds to wait for this guardrail's evaluation.
   *
   * If exceeded, the evaluation is abandoned (fail-open), a warning is
   * logged, and the guardrail contributes nothing to the result. Prevents
   * a slow guardrail (e.g., LLM-based) from blocking the entire pipeline.
   *
   * **Safety note:** Do NOT set timeoutMs on safety-critical guardrails
   * (e.g., CSAM detection, compliance-mandatory filters) because fail-open
   * on timeout means content passes unchecked. Only use on guardrails
   * where a missed evaluation is acceptable.
   *
   * @default undefined (no timeout — wait indefinitely)
   */
  timeoutMs?: number;

  /**
   * Error/timeout posture for this guardrail.
   *
   * When `false` (default), a guardrail that throws or times out is skipped
   * (fail-open) and contributes nothing to the result — so unsafe content can
   * pass if the guard errors. When `true`, a throw or timeout instead yields a
   * synthetic BLOCK (fail-closed) so an erroring safety-critical guardrail
   * never silently lets content through.
   *
   * @default false (fail-open — preserves prior behavior)
   */
  failClosed?: boolean;

  /**
   * Streaming evaluation mode, a declaration for the guardrail's own use.
   *
   * The output dispatcher does not read this field: when
   * {@link evaluateStreamingChunks} is `true` it passes each TEXT_DELTA to the
   * guardrail on its own, whatever the value.
   *
   * - `'per-chunk'` — the guardrail evaluates each TEXT_DELTA as it arrives.
   * - `'sentence-buffered'` — the guardrail buffers the deltas itself and
   *   evaluates whole sentences, for example with `SentenceBoundaryBuffer`,
   *   which also returns the previous sentence as overlap context.
   *
   * @default 'per-chunk'
   */
  streamingMode?: 'per-chunk' | 'sentence-buffered';

  /**
   * Run this guard in phase 1, one at a time in registration order, though it does not sanitize. Its BLOCK ends the
   * evaluation before any phase 2 guard is called, so content it refuses never reaches a phase 2 guard that calls a
   * vendor. A phase 1 guard registered before it still runs before it. On a tool call (`evaluateToolCalls`) the
   * sequential guards answer before the other tool-call guards, and a BLOCK among them ends that evaluation too.
   * A SANITIZE it returns is applied only when `canSanitize` is also true; otherwise it is downgraded to FLAG.
   * @default false
   */
  sequential?: boolean;

  /**
   * Every reason code and review code this guard can answer: a closed list. The `guardrail.verdict` line that
   * `moderateContent()` writes takes a code only when it is in the deciding guard's list, or is one the library made
   * itself for a closed guard's failure (`GUARDRAIL_ERROR`, `GUARDRAIL_MALFORMED`), and writes `unknown` otherwise. The
   * decision keeps the code as `toModerationEvaluation()` left it. A guard that lists none has its verdict lines
   * written with `unknown`.
   * @default undefined
   */
  reasonCodes?: readonly string[];

  /**
   * Micro-buffer cap in milliseconds anchored at first streaming delta arrival while waiting for
   * {@link IGuardrailService.preflightOutput} to settle.
   * @default undefined
   */
  microBufferMs?: number;

  /**
   * Overflow policy when {@link microBufferMs} expires before {@link IGuardrailService.preflightOutput} settles:
   * - `'flush_and_flag'`: release buffered deltas immediately and run non-rewriting final audit (`alreadyStreamed: true`).
   * - `'hold'`: keep holding deltas until preflight and final evaluation settle.
   * @default undefined
   */
  microBufferOverflow?: 'flush_and_flag' | 'hold';
}

/**
 * Contract for implementing custom guardrail logic.
 *
 * Guardrails intercept content at two points:
 * 1. **Input** - Before user messages enter the orchestration pipeline
 * 2. **Output** - Before agent responses are streamed to the client
 *
 * Both methods are optional—implement only what you need.
 *
 * @example Basic content filter
 * ```typescript
 * class ContentFilterGuardrail implements IGuardrailService {
 *   async evaluateInput({ input }: GuardrailInputPayload) {
 *     if (input.textInput?.includes('prohibited')) {
 *       return {
 *         action: GuardrailAction.BLOCK,
 *         reason: 'Input contains prohibited content',
 *         reasonCode: 'CONTENT_BLOCKED'
 *       };
 *     }
 *     return null; // Allow
 *   }
 * }
 * ```
 *
 * @example Mid-stream "changing mind" (cost ceiling)
 * ```typescript
 * class CostCeilingGuardrail implements IGuardrailService {
 *   config = { evaluateStreamingChunks: true };
 *   private tokenCount = 0;
 *
 *   async evaluateOutput({ chunk }: GuardrailOutputPayload) {
 *     if (chunk.type === 'TEXT_DELTA') {
 *       this.tokenCount += chunk.textDelta?.length ?? 0;
 *       if (this.tokenCount > 5000) {
 *         // "Change mind" - stop mid-stream
 *         return {
 *           action: GuardrailAction.BLOCK,
 *           reason: 'Response exceeded cost ceiling'
 *         };
 *       }
 *     }
 *     return null;
 *   }
 * }
 * ```
 *
 * @example PII redaction mid-stream
 * ```typescript
 * class PIIRedactionGuardrail implements IGuardrailService {
 *   config = { evaluateStreamingChunks: true, maxStreamingEvaluations: 100 };
 *
 *   async evaluateOutput({ chunk }: GuardrailOutputPayload) {
 *     if (chunk.type === 'TEXT_DELTA' && chunk.textDelta) {
 *       const redacted = chunk.textDelta.replace(
 *         /\b\d{3}-\d{2}-\d{4}\b/g,
 *         '[SSN REDACTED]'
 *       );
 *       if (redacted !== chunk.textDelta) {
 *         return {
 *           action: GuardrailAction.SANITIZE,
 *           modifiedText: redacted,
 *           reasonCode: 'PII_REDACTED'
 *         };
 *       }
 *     }
 *     return null;
 *   }
 * }
 * ```
 */
export interface IGuardrailService {
  /**
   * A stable id for this guard. A required guard is named by it (`AgentOSConfig.requiredGuardrails`), and it travels
   * with every verdict as `metadata.guardrailId`. Without one, a registered guard is known by its descriptor's id.
   */
  id?: string;
  /**
   * The stages this guard evaluates, for a guard whose methods say more than its configuration: one that implements
   * both methods but runs on one stage declares that stage. A required guard is held to what it declares, and a stage
   * it does not declare is reported as missing instead of passing on the method's existence. Without it, a stage counts
   * as covered when its method exists.
   */
  stages?: ReadonlyArray<'input' | 'output'>;

  /**
   * Configuration for evaluation behavior.
   * Controls streaming vs final-only evaluation and rate limiting.
   */
  config?: GuardrailConfig;

  /**
   * Evaluate user input before orchestration.
   *
   * Called once per request before the orchestration pipeline starts.
   * Use this to validate, sanitize, or block user messages.
   *
   * @param payload - Input and context to evaluate
   * @returns Evaluation result, or `null` to allow without action
   *
   * @remarks
   * - Return `BLOCK` to prevent the request from being processed
   * - Return `SANITIZE` with `modifiedText` to clean the input
   * - Return `null` or `ALLOW` to let the request through
   */
  evaluateInput?(payload: GuardrailInputPayload): Promise<GuardrailEvaluationResult | null>;

  /**
   * Evaluate agent output before streaming to client.
   *
   * Called for each chunk of a guarded output stream (the turn's, and the
   * continuation after an external tool result) that carries
   * `isFinal: true` (the FINAL_RESPONSE, an ERROR the turn yields), for each
   * TEXT_DELTA chunk when {@link GuardrailConfig.evaluateStreamingChunks} is
   * set (real-time filtering), and for each TOOL_CALL_REQUEST chunk when
   * {@link GuardrailConfig.evaluateToolCalls} is set. Other chunks are not
   * passed to it, nor is the ERROR that `processRequest()` yields from its own
   * `catch`.
   *
   * @param payload - Response chunk and context to evaluate
   * @returns Evaluation result, or `null` to allow without action
   *
   * @remarks
   * - Return `BLOCK` to immediately terminate the stream with an error chunk, or
   *   with a FINAL_RESPONSE holding `replacementText` when the result carries a
   *   non-empty one
   * - Return `SANITIZE` with `modifiedText` to redact/modify content; on a
   *   TOOL_CALL_REQUEST chunk it is applied as `BLOCK`
   * - Streaming evaluation adds latency; use only when real-time filtering is required
   */
  evaluateOutput?(payload: GuardrailOutputPayload): Promise<GuardrailEvaluationResult | null>;

  /**
   * Optional concurrent pre-draft check invoked once turn evidence (`memoryContext`, `ragSources`,
   * `recentHistory`) is ready, overlapping verification with primary generation.
   *
   * Returning `{ decision: 'release' }` lets streaming runtimes flush micro-buffered deltas early;
   * returning `{ decision: 'hold' }` retains deltas until final evaluation completes.
   */
  preflightOutput?(payload: GuardrailOutputPreflightPayload): Promise<GuardrailOutputPreflightResult | null>;

  /**
   * Optional fast pre-check deciding whether this guard needs to evaluate output
   * for a turn with the given user text. When every output guard on a turn returns
   * `false`, streaming runtimes skip holding deltas until completion (preserving
   * time-to-first-token latency on non-matching turns). Guards that omit this
   * method always evaluate output.
   */
  shouldEvaluateOutputForTurn?(userMessage: string | undefined): boolean;
}
