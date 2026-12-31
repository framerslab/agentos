/**
 * @module api/runtime/textGuardrails
 *
 * The `guards` option of generateText() and streamText(). One run per call: the call's own user turn is judged once
 * before the first provider request, every tool call before any hook and on the arguments the model sent, and the
 * whole reply before the caller receives it. Every guard runs closed unless its config says otherwise. The report,
 * the verdicts and the stop error carry codes and ids and none of the text.
 */
import { randomUUID } from 'node:crypto';
import { interruptibleStream, readerLeft, streamStop } from '../../utils/interruptibleStream.js';
import type { AgentOSInput } from '../types/AgentOSInput.js';
import {
  AgentOSResponseChunkType,
  type AgentOSFinalResponseChunk,
  type AgentOSMetadataUpdateChunk,
  type AgentOSResponse,
  type AgentOSTextDeltaChunk,
  type AgentOSToolCallRequestChunk,
} from '../types/AgentOSResponse.js';
import type { VisionInputData } from '../../cognition/substrate/IGMI.js';
import type { CacheDiagnostics } from '../../core/llm/providers/IProvider.js';
import type { RagRetrievedChunk } from '../../cognition/rag/IRetrievalAugmentor.js';
import { listedErrorFields, safeWord } from '../../core/logging/events.js';
import {
  GuardrailAction,
  type GuardrailContext,
  type GuardrailEvaluationResult,
  type GuardrailHold,
  type GuardrailMemoryLookup,
  type GuardrailOutputPreflightResult,
  type IGuardrailService,
} from '../../safety/guardrails/IGuardrailService.js';
import {
  computePreflightEvidenceDigest,
  toModerationEvaluation,
  wrapOutputGuardrails,
  type GuardrailOutputVerdict,
  type GuardrailPreflightEntryState,
  type ModerationEvaluation,
} from '../../safety/guardrails/guardrailDispatcher.js';
import { ParallelGuardrailDispatcher } from '../../safety/guardrails/ParallelGuardrailDispatcher.js';
import { assertModerationContext } from '../../safety/guardrails/ModerationContext.js';
import {
  namedGuard,
  preflightFailureBlockOf,
  settledPreflight,
  unwrapGuardrailService,
  withModerationPosture,
} from '../../safety/guardrails/requiredGuardrails.js';
import { markGuardFailure } from '../../safety/guardrails/guardFailure.js';
import {
  PremiseContradictionGuardrail,
  extractPremiseGuardOutcome,
  mergePremiseGuardOutcome,
  type TurnPremiseGuardOutcome,
} from '../../safety/guardrails/builtin/PremiseContradictionGuardrail.js';
import { isGuardFailure, pickModerationOutcome, writeVerdictLine } from '../../safety/guardrails/contentModeration.js';
import { guardrailLog } from '../../safety/guardrails/log.js';
import { AgentOptionUnsupportedError, GuardrailStopError } from '../errors.js';
import type { FallbackSignal, GenerateTextOptions, GenerateTextResult, Message, MessageContent, MessageContentPart, TokenUsage, ToolCallRecord } from '../generateText.js';
import type { StreamFinishReason, StreamPart, StreamTextResult } from '../streamText.js';

/** The `guards` option: a host's guards, enforced on one call. */
export interface TextGuardrailOptions {
  /** The guards, in registration order. */
  services: IGuardrailService[];
  /** Who the call is for and where it happens. */
  context: GuardrailContext;
  /**
   * `enforce` (default) applies every verdict. `dryRun` evaluates every guard and reports each verdict with
   * `enforced: false`; the input, the tool calls and the reply pass unchanged.
   */
  mode?: 'enforce' | 'dryRun';
  /** The stages that run. Default: every stage some guard implements. */
  stages?: ReadonlyArray<'input' | 'toolCalls' | 'output'>;
  /**
   * streamText only. `hold` (default): no text part is delivered before the final guards have judged the whole
   * reply. `stream`: text flows as it arrives; only guards with `evaluateStreamingChunks` can stop it mid-stream, and
   * a final block arrives as an error part after the text.
   */
  output?: 'hold' | 'stream';
  /** The deadline for a guard whose config sets none. Default 8000 ms. */
  timeoutMs?: number;
  /** Called with every verdict, enforced or not. A throw is written as an event and ignored. */
  onVerdict?: (verdict: TextGuardrailVerdict) => void | Promise<void>;
}

/** One stage decision, as `onVerdict` receives it. */
export interface TextGuardrailVerdict {
  stage: 'input' | 'toolCall' | 'output';
  action: GuardrailAction;
  hold?: GuardrailHold;
  enforced: boolean;
  /** Nothing but a guard that threw, timed out or answered nonsense decided it. */
  unavailable: boolean;
  guardrailId?: string;
  reasonCode?: string;
  /**
   * The module's own number for the call, `tc_<step>_<index>` (step from 1, index from 0 in the order the model
   * listed the step's calls); never the provider's or the model's call id.
   */
  toolCallId?: string;
  /** The name of the registered tool the call named, as the host registered it; `unregistered` when the model named no tool of the call's list. */
  toolName?: string;
  /** Output stage: the reply as the guards judged it and as the caller receives it. Null on the other stages. */
  originalText: string | null;
  finalText: string | null;
}

/** What each stage's guards answered on one call, as codes and ids. */
export interface TextGuardrailReport {
  mode: 'enforce' | 'dryRun';
  input: ModerationEvaluation[];
  /** `toolCallId` and `toolName` as on `TextGuardrailVerdict`: the module's number and a registered name or `unregistered`. */
  toolCalls: Array<{ toolCallId: string; toolName: string; evaluations: ModerationEvaluation[] }>;
  output: ModerationEvaluation[];
  /**
   * `passed`: nothing changed. `sanitized`: a guard rewrote the input or the reply. `replaced`: a fixed reply took its
   * place. `stopped`: the call ended in a `GuardrailStopError`, whose `report` this is.
   */
  result: 'passed' | 'sanitized' | 'replaced' | 'stopped';
}

/** The sentence a refused tool call's result carries. */
export const TOOL_CALL_REFUSED = 'This tool call was refused by a guardrail.';

/** What a tool loop does with a refused call: the error it records and the result it sends the model. */
export interface ToolCallRefusal { error: string; result: { refused: true; error: string; reasonCode?: string } }

/** @internal One guarded call's handle, carried by every leg's options so each tool loop can ask about a call. */
export interface TextGuardRun {
  /** Judges one call before any hook. `step` counts from 0 across the call, `index` is the call's place in its step. Null lets the call run. */
  judgeToolCall(call: { name: string; args: unknown; step: number; index: number; registered: boolean }): Promise<ToolCallRefusal | null>;
  /**
   * Whether the output guards block the model's refusal message, judged once for the call: the wrapper reads the
   * same verdict when it delivers the message. False in a dry run, which blocks nothing.
   */
  judgeRefusal?(message: string): Promise<boolean>;
}

/**
 * @internal How the output guards end a call whose model refused with `refusal`, for the call's root span and usage
 * event, which are written before the wrapper delivers the message: `'blocked'` when they block it, `'aborted'` when
 * the caller's signal fired while they judged it, else undefined (no guards, an empty message, a message they pass).
 */
export async function refusalGuardEnd(
  run: TextGuardRun | undefined,
  refusal: string | undefined,
  signal: AbortSignal | undefined,
): Promise<'blocked' | 'aborted' | undefined> {
  if (!run?.judgeRefusal || !refusal) return undefined;
  let blocked = false;
  try {
    blocked = await run.judgeRefusal(refusal);
  } catch {
    // a guard pipe that failed is the wrapper's to report, as it reports it for the message
  }
  if (signal?.aborted) return 'aborted';
  return blocked ? 'blocked' : undefined;
}

interface Decided { evaluation: GuardrailEvaluationResult; outcome: 'refuse' | 'hold' | 'flag'; unavailable: boolean }
type OutputEnd = { kind: 'passed' | 'sanitized' | 'replaced' } | { kind: 'stopped'; decided: Decided } | { kind: 'failed'; error: Error };
interface UserTurn { text: string; images: VisionInputData[] }

const NO_USAGE: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

/** What the input stage did with the turn, by report: an answer that left the text as it was is `passed`. */
const inputDecisions = new WeakMap<TextGuardrailReport, 'passed' | 'sanitized' | 'replaced' | 'stopped'>();
/**
 * @internal What an enforced input stage did with the call's turn: `sanitized` (the text sent is not the caller's),
 * `replaced`, `stopped`, or `passed` (sent as given, a sanitizer that returned the same text included). Undefined for
 * a report this module did not make.
 */
export function inputDecisionOf(report: TextGuardrailReport | undefined): 'passed' | 'sanitized' | 'replaced' | 'stopped' | undefined {
  return report ? inputDecisions.get(report) : undefined;
}

/** What decides a list in the moderation order (a rule's BLOCK, else a hold, else a closed guard's failure, else a FLAG). */
function decide(evaluations: readonly GuardrailEvaluationResult[]): Decided | undefined {
  const pick = pickModerationOutcome(evaluations);
  return pick.evaluation && pick.outcome !== 'allow' ? { evaluation: pick.evaluation, outcome: pick.outcome, unavailable: pick.unavailable } : undefined;
}
/** The BLOCK that decides a list in the moderation order, when one does. */
function blockOf(evaluations: readonly GuardrailEvaluationResult[]): GuardrailEvaluationResult | undefined {
  const decided = decide(evaluations);
  return decided && decided.outcome !== 'flag' ? decided.evaluation : undefined;
}
const idOf = (reported: ModerationEvaluation): string | undefined => (typeof reported.metadata?.guardrailId === 'string' ? reported.metadata.guardrailId : undefined);

function textOf(content: MessageContent): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content ?? '');
  return content.filter((p): p is { type: 'text'; text: string } => p.type === 'text' && typeof (p as { text?: unknown }).text === 'string').map((p) => p.text).join('\n');
}
/** The image parts of a turn as guards read them: a data URL as its bytes, any other URL as a URL. */
function imagesOf(content: MessageContent): VisionInputData[] {
  if (!Array.isArray(content)) return [];
  const images: VisionInputData[] = [];
  for (const part of content) {
    const url = part.type === 'image_url' ? (part as { image_url?: { url?: unknown } }).image_url?.url : undefined;
    if (typeof url !== 'string') continue;
    const data = /^data:([^;,]+);base64,(.*)$/s.exec(url);
    images.push(data ? { type: 'base64', data: data[2], mimeType: data[1] } : { type: 'image_url', data: url });
  }
  return images;
}
/** Active concurrent Stage-A preflight handle for one model step of a GMI turn. */
export interface TurnPreflightSession {
  /** Resolves to `'release'` when all active enforcing preflight guards clear, else `'hold'`. */
  readonly decisionPromise: Promise<'release' | 'hold'>;
  /** Synchronously readable decision once `decisionPromise` has settled. */
  readonly settledDecision: () => 'release' | 'hold' | undefined;
  /** Per-run map of per-service preflight states echoed into final output evaluation. */
  readonly entriesByRun: ReadonlyMap<object, ReadonlyMap<IGuardrailService, GuardrailPreflightEntryState>>;
}

/** Evidence threaded from the runtime to output guardrails on a reply evaluation. */
export interface OutputGuardrailEvidence {
  /** Raw user message for the current turn (empty string when the turn has no text). */
  userMessage?: string;
  /** Assembled memory context for the current turn (cognitive memory and/or external memory provider). */
  memoryContext?: string;
  /** Lazy memory context reader for streaming paths where memory recall resolves during generation. */
  getMemoryContext?: () => string | undefined;
  /** Retrieved RAG chunks for the turn, when available. */
  ragSources?: RagRetrievedChunk[];
  /** Bounded recent conversation turns prior to the draft reply (oldest to newest). */
  recentHistory?: ReadonlyArray<{ role: string; content: string }>;
  /** Lazy history reader for streaming paths where session history loads via `__historyAtStart`. */
  getRecentHistory?: () => ReadonlyArray<{ role: string; content: string }> | undefined;
  /** True when the reply is a structured/schema-constrained output that sanitizers should not rewrite as prose. */
  structured?: boolean;
  /** Optional scoped read-only lookup into untruncated session history and exact-words / assistant memory. */
  lookupMemory?: GuardrailMemoryLookup;
  /** True when streaming deltas for this turn have already been flushed to the caller. */
  alreadyStreamed?: boolean;
  /** True when streaming deltas flushed specifically because `microBufferMs` expired under `flush_and_flag`. */
  microBufferExceeded?: boolean;
  /** Pre-started Stage-A preflight session for this model step. */
  preflightSession?: TurnPreflightSession;
  /** Internal signal resolved as soon as `onBeforeGeneration` populates recall evidence on `streamText()`. */
  earlyEvidenceReady?: Promise<void>;
  /** Caller abort signal forwarded to output guards so canceled turns abort in-flight verifiers. */
  abortSignal?: AbortSignal;
}

const MAX_GUARDRAIL_RECENT_HISTORY = 16;

function historyFromMessages(messages: readonly Message[] | undefined, end?: number): ReadonlyArray<{ role: string; content: string }> {
  if (!messages || messages.length === 0) return [];
  const limit = end ?? messages.length;
  const out: Array<{ role: string; content: string }> = [];
  for (let i = 0; i < limit; i += 1) {
    const m = messages[i];
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const text = textOf(m.content);
    if (text) out.push({ role: m.role, content: text });
  }
  return out.length > MAX_GUARDRAIL_RECENT_HISTORY ? out.slice(-MAX_GUARDRAIL_RECENT_HISTORY) : out;
}

/** Bounded prior user/assistant turns from GenerateTextOptions.messages, excluding the trailing current user turn when `prompt` is absent. */
function priorHistoryOf(opts: GenerateTextOptions): ReadonlyArray<{ role: string; content: string }> {
  const messages = opts.messages;
  if (!messages || messages.length === 0) return [];
  const hasPrompt = typeof opts.prompt === 'string' && opts.prompt.length > 0;
  const last = messages[messages.length - 1];
  const end = !hasPrompt && last?.role === 'user' ? messages.length - 1 : messages.length;
  return historyFromMessages(messages, end);
}

/** The call's own user turn: `prompt`, else the last message when its role is `user`. A call that ends on another role has none. */
function userTurnOf(opts: GenerateTextOptions): UserTurn | undefined {
  if (typeof opts.prompt === 'string' && opts.prompt.length > 0) return { text: opts.prompt, images: [] };
  const last = opts.messages?.[opts.messages.length - 1];
  if (!last || last.role !== 'user') return undefined;
  return { text: textOf(last.content), images: imagesOf(last.content) };
}
/**
 * @internal A turn's content with its text replaced: a string becomes `text`; in multi-part content one text part
 * takes the place of the text parts, where the first of them stood, and the other parts stay.
 */
export function contentWithTurnText(content: MessageContent, text: string): MessageContent {
  if (!Array.isArray(content)) return text;
  const first = content.findIndex((p) => p.type === 'text');
  const rest: MessageContentPart[] = content.filter((p) => p.type !== 'text');
  rest.splice(first === -1 ? rest.length : first, 0, { type: 'text', text });
  return rest;
}
/** The options with the user turn's text replaced (see {@link contentWithTurnText}). */
function withTurnText(opts: GenerateTextOptions, text: string): GenerateTextOptions {
  // an emptied prompt is still the turn: the text functions send it, where a caller's empty prompt adds none
  if (typeof opts.prompt === 'string' && opts.prompt.length > 0) return { ...opts, prompt: text, ...(text.length === 0 ? { __emptyPrompt: true } : {}) };
  const messages = [...(opts.messages ?? [])];
  const last = messages[messages.length - 1];
  if (!last) return opts;
  messages[messages.length - 1] = { ...last, content: contentWithTurnText(last.content, text) };
  return { ...opts, messages };
}
/**
 * The delta with its last assistant entry holding the delivered text and nothing of the reply a guard took out. When
 * the step limit ended the call on a tool step, the reply is that step's text: its entry keeps its tool calls and
 * their thinking (each tool result after it answers one of those calls) and holds the delivered text in place of its own.
 */
function deliveredDelta(delta: GenerateTextResult['transcriptDelta'], text: string): GenerateTextResult['transcriptDelta'] {
  if (!delta || delta.length === 0) return delta;
  let at = delta.length - 1;
  while (at >= 0 && (delta[at] as { role?: string }).role !== 'assistant') at -= 1;
  if (at < 0) return delta;
  const entry = at === delta.length - 1 ? { role: 'assistant', content: text } : { ...delta[at], content: text };
  return [...delta.slice(0, at), entry as (typeof delta)[number], ...delta.slice(at + 1)];
}
function deferred<T>(): { promise: Promise<T>; resolve: (value: T | PromiseLike<T>) => void } {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const PREFLIGHT_TIMEOUT = Symbol('text-guardrail-preflight-timeout');
const PREFLIGHT_ABORTED = Symbol('text-guardrail-preflight-aborted');

function combineAbortSignals(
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

class GuardRun implements TextGuardRun {
  readonly mode: 'enforce' | 'dryRun';
  readonly report: TextGuardrailReport;
  private readonly streamId = randomUUID();
  private readonly context: GuardrailContext;
  private readonly named: IGuardrailService[];
  private readonly inputGuards: IGuardrailService[];
  private readonly outputGuards: IGuardrailService[];
  private readonly toolGuards: IGuardrailService[];
  /** The verdict on the model's refusal message, judged once however often it is asked for. */
  private refusalJudged?: {
    message: string;
    judged: Promise<{ end: OutputEnd; text: string; evaluations: readonly GuardrailEvaluationResult[] }>;
  };
  /** Lazy turn-evidence resolver registered by guardedGenerateText/guardedStreamText before generation runs. */
  private resolveTurnEvidence?: () => OutputGuardrailEvidence;

  /** Registers the live turn-evidence resolver so refusal and reply judgments see identical evidence. */
  setTurnEvidence(resolve: () => OutputGuardrailEvidence): void {
    this.resolveTurnEvidence = resolve;
  }

  constructor(private readonly options: TextGuardrailOptions) {
    const mode = options.mode ?? 'enforce';
    // any other value would report enforced: false beside verdicts that were enforced
    if (mode !== 'enforce' && mode !== 'dryRun') throw new TypeError("guards: mode must be 'enforce' or 'dryRun'");
    if (!Array.isArray(options.services)) throw new TypeError('guards: services must be an array of guards');
    if (options.context.moderation !== undefined) assertModerationContext(options.context.moderation);
    this.mode = mode;
    this.context = options.context;
    this.report = { mode: this.mode, input: [], toolCalls: [], output: [], result: 'passed' };
    this.named = options.services.map((svc, index) => namedGuard(svc, index));
    const postured = this.named.map((svc) => withModerationPosture(svc, { timeoutMs: options.timeoutMs }));
    const wanted = (stage: 'input' | 'toolCalls' | 'output'): boolean => options.stages === undefined || options.stages.includes(stage);
    const declares = (svc: IGuardrailService, stage: 'input' | 'output'): boolean => svc.stages === undefined || svc.stages.includes(stage);
    this.inputGuards = wanted('input') ? postured.filter((svc) => typeof svc.evaluateInput === 'function' && declares(svc, 'input')) : [];
    this.outputGuards = wanted('output') ? postured.filter((svc) => typeof svc.evaluateOutput === 'function' && declares(svc, 'output')) : [];
    this.toolGuards = wanted('toolCalls') ? postured.filter((svc) => typeof svc.evaluateOutput === 'function' && svc.config?.evaluateToolCalls === true && declares(svc, 'output')) : [];
  }

  /** One verdict: its line, then the host's callback. A callback that throws is written and ignored. */
  private async emit(
    stage: TextGuardrailVerdict['stage'],
    evaluation: GuardrailEvaluationResult,
    action: GuardrailAction,
    unavailable: boolean,
    extra: Partial<Pick<TextGuardrailVerdict, 'toolCallId' | 'toolName' | 'originalText' | 'finalText' | 'enforced'>> = {},
    abortSignal?: AbortSignal,
  ): Promise<void> {
    const reported = toModerationEvaluation(evaluation);
    writeVerdictLine({
      evaluation,
      action: action === GuardrailAction.BLOCK ? (reported.hold ? 'hold' : 'block') : action === GuardrailAction.SANITIZE ? 'sanitize' : 'flag',
      stage: stage === 'toolCall' ? 'tool_call' : stage,
      guards: this.named,
      surface: this.context.moderation?.surface,
      mode: this.mode,
      unavailable,
    });
    if (!this.options.onVerdict) return;
    const guardrailId = idOf(reported);
    const verdict: TextGuardrailVerdict = {
      stage,
      action,
      enforced: this.mode === 'enforce',
      unavailable,
      ...(reported.hold ? { hold: reported.hold } : {}),
      ...(guardrailId !== undefined ? { guardrailId } : {}),
      ...(reported.reasonCode !== undefined ? { reasonCode: reported.reasonCode } : {}),
      originalText: null,
      finalText: null,
      ...extra,
    };
    const effectiveAbort = abortSignal ?? this.resolveTurnEvidence?.().abortSignal;
    const cbPromise = Promise.resolve().then(() => this.options.onVerdict!(verdict));
    if (!effectiveAbort) {
      try {
        await cbPromise;
      } catch (error) {
        guardrailLog.warn('guardrail.verdict_callback_failed', listedErrorFields(error));
      }
      return;
    }
    if (effectiveAbort.aborted) {
      cbPromise.catch((error) => {
        guardrailLog.warn('guardrail.verdict_callback_failed', listedErrorFields(error));
      });
      return;
    }
    const VERDICT_ABORTED = Symbol('verdict-cb-aborted');
    let onAbort: (() => void) | undefined;
    try {
      const raced = await Promise.race([
        cbPromise,
        new Promise<typeof VERDICT_ABORTED>((resolve) => {
          onAbort = () => resolve(VERDICT_ABORTED);
          effectiveAbort.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
      if (raced === VERDICT_ABORTED) {
        cbPromise.catch((error) => {
          guardrailLog.warn('guardrail.verdict_callback_failed', listedErrorFields(error));
        });
      }
    } catch (error) {
      guardrailLog.warn('guardrail.verdict_callback_failed', listedErrorFields(error));
    } finally {
      if (onAbort) effectiveAbort.removeEventListener('abort', onAbort);
    }
  }

  /** The error a stop rejects with, or a stream yields. */
  stop(stage: 'input' | 'output', decided: Decided, usage?: TokenUsage): GuardrailStopError {
    this.report.result = 'stopped';
    const reported = toModerationEvaluation(decided.evaluation);
    const guardrailId = idOf(reported);
    return new GuardrailStopError({
      code: decided.unavailable ? 'GUARDRAIL_UNAVAILABLE' : reported.hold ? 'GUARDRAIL_HELD' : 'GUARDRAIL_BLOCKED',
      stage,
      report: this.report,
      ...(reported.reasonCode !== undefined ? { reasonCode: reported.reasonCode } : {}),
      ...(guardrailId !== undefined ? { guardrailId } : {}),
      ...(reported.hold ? { hold: reported.hold as GuardrailHold } : {}),
      ...(usage ? { usage } : {}),
    });
  }

  /** Whether a guard of the run judges the output stage. */
  get judgesOutput(): boolean {
    return this.outputGuards.length > 0;
  }

  /** Whether at least one output guard of the run applies to a turn with `userMessage`. */
  judgesOutputFor(userMessage: string | undefined): boolean {
    return this.outputGuards.some(
      (svc) => typeof svc.shouldEvaluateOutputForTurn !== 'function' || svc.shouldEvaluateOutputForTurn(userMessage),
    );
  }

  /** Inspect active enforcing output guards for `userMessage` to determine streaming preflight / micro-buffer eligibility. */
  inspectStreamingPreflight(userMessage: string | undefined): {
    activeEnforcingCount: number;
    allSupportPreflight: boolean;
    microBuffers: number[];
    requiresHoldOverflow: boolean;
  } {
    if (this.mode !== 'enforce') {
      return {
        activeEnforcingCount: 0,
        allSupportPreflight: true,
        microBuffers: [],
        requiresHoldOverflow: false,
      };
    }
    const active = this.outputGuards.filter(
      (svc) => typeof svc.shouldEvaluateOutputForTurn !== 'function' || svc.shouldEvaluateOutputForTurn(userMessage),
    );
    if (active.length === 0) {
      return {
        activeEnforcingCount: 0,
        allSupportPreflight: true,
        microBuffers: [],
        requiresHoldOverflow: false,
      };
    }
    const allSupportPreflight = active.every((svc) => typeof svc.preflightOutput === 'function');
    const microBuffers = active
      .map((svc) => svc.config?.microBufferMs)
      .filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0);
    const requiresHoldOverflow = active.some(
      (svc) => svc.config?.microBufferOverflow === 'hold' || svc.config?.failClosed === true,
    );
    return {
      activeEnforcingCount: active.length,
      allSupportPreflight,
      microBuffers,
      requiresHoldOverflow,
    };
  }

  /** Start concurrent Stage-A `preflightOutput()` across all preflight-capable active output guards in this run. */
  startPreflight(
    evidence: OutputGuardrailEvidence,
    abortSignal: AbortSignal | undefined,
    trackTask: <T>(p: Promise<T>) => Promise<T>,
  ): ReadonlyMap<IGuardrailService, GuardrailPreflightEntryState> {
    const entries = new Map<IGuardrailService, GuardrailPreflightEntryState>();
    const active =
      'userMessage' in evidence
        ? this.outputGuards.filter(
            (svc) =>
              typeof svc.shouldEvaluateOutputForTurn !== 'function' ||
              svc.shouldEvaluateOutputForTurn(evidence.userMessage),
          )
        : this.outputGuards;

    const entryDigest = computePreflightEvidenceDigest(
      evidence.memoryContext,
      evidence.ragSources,
      evidence.recentHistory,
    );
    for (const svc of active) {
      if (typeof svc.preflightOutput !== 'function') continue;
      let handle: unknown;
      let failureBlock: GuardrailEvaluationResult | undefined;
      let failedOpen = false;
      const closed = svc.config?.failClosed === true;
      const timeoutMs = svc.config?.timeoutMs;
      const isBuiltInPremise = unwrapGuardrailService(svc) instanceof PremiseContradictionGuardrail;
      const postCancelDrainGraceMs = isBuiltInPremise ? 150 : 30;

      const decisionPromise = trackTask(
        (async (): Promise<'release' | 'hold'> => {
          const deadline = timeoutMs && timeoutMs > 0 ? new AbortController() : undefined;
          const { signal, cleanup } = combineAbortSignals(deadline?.signal, abortSignal);
          let timer: ReturnType<typeof setTimeout> | undefined;
          let onCallerAbort: (() => void) | undefined;
          try {
            const callPromise = svc.preflightOutput!({
              context: this.context,
              ...(evidence.userMessage !== undefined ? { userMessage: evidence.userMessage } : {}),
              ...(evidence.memoryContext !== undefined ? { memoryContext: evidence.memoryContext } : {}),
              ...(evidence.ragSources !== undefined ? { ragSources: evidence.ragSources } : {}),
              ...(evidence.recentHistory !== undefined ? { recentHistory: evidence.recentHistory } : {}),
              ...(evidence.structured !== undefined ? { structured: evidence.structured } : {}),
              ...(evidence.lookupMemory !== undefined ? { lookupMemory: evidence.lookupMemory } : {}),
              ...(signal ? { deadlineSignal: signal } : {}),
            });

            const abortCompetitor: Array<Promise<typeof PREFLIGHT_ABORTED>> = abortSignal
              ? [
                  abortSignal.aborted
                    ? Promise.resolve(PREFLIGHT_ABORTED)
                    : new Promise<typeof PREFLIGHT_ABORTED>((resolve) => {
                        onCallerAbort = () => resolve(PREFLIGHT_ABORTED);
                        abortSignal.addEventListener('abort', onCallerAbort, { once: true });
                      }),
                ]
              : [];
            const timeoutCompetitor: Array<Promise<typeof PREFLIGHT_TIMEOUT>> =
              timeoutMs && timeoutMs > 0
                ? [
                    new Promise<typeof PREFLIGHT_TIMEOUT>((resolve) => {
                      timer = setTimeout(() => {
                        resolve(PREFLIGHT_TIMEOUT);
                        deadline?.abort();
                      }, timeoutMs);
                    }),
                  ]
                : [];

            const raw:
              | GuardrailOutputPreflightResult
              | null
              | typeof PREFLIGHT_TIMEOUT
              | typeof PREFLIGHT_ABORTED =
              abortCompetitor.length > 0 || timeoutCompetitor.length > 0
                ? await Promise.race([callPromise, ...timeoutCompetitor, ...abortCompetitor])
                : await callPromise;

            const trackDetachedVerifierDrain = (): void => {
              let graceTimer: ReturnType<typeof setTimeout> | undefined;
              void trackTask(
                Promise.race([
                  callPromise.then(
                    () => undefined,
                    () => undefined,
                  ),
                  new Promise<void>((resolve) => {
                    graceTimer = setTimeout(resolve, postCancelDrainGraceMs);
                    graceTimer.unref?.();
                  }),
                ]).finally(() => {
                  if (graceTimer !== undefined) clearTimeout(graceTimer);
                }),
              );
            };

            if (raw === PREFLIGHT_ABORTED) {
              trackDetachedVerifierDrain();
              return closed ? 'hold' : 'release';
            }

            if (raw === PREFLIGHT_TIMEOUT) {
              trackDetachedVerifierDrain();
              guardrailLog.warn('guardrail.failed', {
                guardrailId: safeWord(svc.id),
                stage: 'output',
                posture: closed ? 'closed' : 'open',
                cause: 'timeout',
              });
              if (closed) {
                failureBlock = markGuardFailure({
                  action: GuardrailAction.BLOCK,
                  reason: 'Guardrail evaluation timed out',
                  reasonCode: 'GUARDRAIL_ERROR',
                  metadata: { failClosed: true, cause: 'timeout', ...(svc.id ? { guardrailId: svc.id } : {}) },
                });
                return 'hold';
              }
              failedOpen = true;
              return 'release';
            }

            const validated = settledPreflight(raw, svc.id, closed);
            if (!validated) return 'release';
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
            guardrailLog.warn('guardrail.failed', {
              guardrailId: safeWord(svc.id),
              stage: 'output',
              posture: closed ? 'closed' : 'open',
              cause: 'error',
              ...listedErrorFields(error),
            });
            if (closed) {
              failureBlock = markGuardFailure({
                action: GuardrailAction.BLOCK,
                reason: 'Guardrail evaluation threw an error',
                reasonCode: 'GUARDRAIL_ERROR',
                metadata: { failClosed: true, cause: 'error', ...(svc.id ? { guardrailId: svc.id } : {}) },
              });
              return 'hold';
            }
            failedOpen = true;
            return 'release';
          } finally {
            if (timer !== undefined) clearTimeout(timer);
            if (onCallerAbort && abortSignal) abortSignal.removeEventListener('abort', onCallerAbort);
            cleanup();
          }
        })(),
      );

      entries.set(svc, {
        digest: entryDigest,
        decisionPromise,
        getHandle: () => handle,
        getFailureBlock: () => failureBlock,
        isFailedOpen: () => failedOpen,
      });
    }

    return entries;
  }

  /** Whether a guard of the run judges tool calls. */
  get judgesToolCalls(): boolean {
    return this.toolGuards.length > 0;
  }

  /** The stop of a reply a guard rewrote where the rewrite cannot be delivered: the reply is withheld whole. */
  refuseRewrite(usage?: TokenUsage): GuardrailStopError {
    this.report.result = 'stopped';
    return new GuardrailStopError({ code: 'GUARDRAIL_BLOCKED', stage: 'output', report: this.report, ...(usage ? { usage } : {}) });
  }

  /** The input stage: once per call, before the first provider request. */
  async judgeInput(turn: UserTurn | undefined): Promise<{ kind: 'pass'; text?: string } | { kind: 'replaced'; text: string } | { kind: 'stopped'; error: GuardrailStopError }> {
    if (!turn || this.inputGuards.length === 0) {
      inputDecisions.set(this.report, 'passed');
      return { kind: 'pass' };
    }
    const input = {
      userId: this.context.userId,
      sessionId: this.context.sessionId,
      textInput: turn.text,
      ...(turn.images.length > 0 ? { visionInputs: turn.images } : {}),
    } as AgentOSInput;
    const outcome = await ParallelGuardrailDispatcher.evaluateInput(this.inputGuards, input, this.context);
    const evaluations = outcome.evaluations ?? [];
    this.report.input = evaluations.map(toModerationEvaluation);
    const decided = decide(evaluations);
    if (decided && decided.outcome !== 'flag') {
      await this.emit('input', decided.evaluation, GuardrailAction.BLOCK, decided.unavailable);
      if (this.mode === 'dryRun') return { kind: 'pass' };
      const replacement = decided.evaluation.replacementText;
      if (typeof replacement === 'string' && replacement.length > 0) {
        this.report.result = 'replaced';
        inputDecisions.set(this.report, 'replaced');
        return { kind: 'replaced', text: replacement };
      }
      inputDecisions.set(this.report, 'stopped');
      return { kind: 'stopped', error: this.stop('input', decided) };
    }
    // a sanitizer that removed the whole text (`modifiedText: null`) leaves the turn with no text, never the original
    const after = outcome.sanitizedInput.textInput;
    const rewritten = typeof after === 'string' ? after : '';
    const rewrite = rewritten !== turn.text ? evaluations.find((e) => e.action === GuardrailAction.SANITIZE) : undefined;
    if (rewrite) {
      await this.emit('input', rewrite, GuardrailAction.SANITIZE, false);
      if (this.mode === 'dryRun') return { kind: 'pass' };
      this.report.result = 'sanitized';
      inputDecisions.set(this.report, 'sanitized');
      return { kind: 'pass', text: rewritten };
    }
    if (decided) await this.emit('input', decided.evaluation, GuardrailAction.FLAG, false);
    inputDecisions.set(this.report, 'passed');
    return { kind: 'pass' };
  }

  /** The tool-call stage: one call, before any hook, as a chunk that holds that call alone under the run's own number. */
  async judgeToolCall(call: { name: string; args: unknown; step: number; index: number; registered: boolean }): Promise<ToolCallRefusal | null> {
    if (this.toolGuards.length === 0) return null;
    const toolCallId = `tc_${call.step + 1}_${call.index}`;
    const toolName = call.registered ? call.name : 'unregistered';
    const chunk = {
      type: AgentOSResponseChunkType.TOOL_CALL_REQUEST,
      streamId: this.streamId,
      gmiInstanceId: 'text-guardrails',
      personaId: this.context.personaId ?? 'text-guardrails',
      isFinal: false,
      timestamp: new Date().toISOString(),
      toolCalls: [{ id: toolCallId, name: call.name, arguments: (call.args ?? {}) as Record<string, unknown> }],
      executionMode: 'internal',
      requiresExternalToolResult: false,
    } as AgentOSToolCallRequestChunk;
    // The picker sees every evaluation that can end the call, a screen's BLOCK included, and picks in the moderation order.
    let all: readonly GuardrailEvaluationResult[] = [];
    const verdict = await ParallelGuardrailDispatcher.evaluateToolCall(
      this.toolGuards,
      this.context,
      chunk,
      undefined,
      (evaluations) => {
        all = evaluations;
        return blockOf(evaluations);
      },
      this.resolveTurnEvidence?.().abortSignal,
    );
    if (verdict.outcome === 'pass') all = verdict.evaluations;
    else if (all.length === 0) all = [verdict.evaluation];
    if (all.length === 0) return null;
    this.report.toolCalls.push({ toolCallId, toolName, evaluations: all.map(toModerationEvaluation) });
    const decided = decide(all);
    if (!decided) return null;
    const refused = decided.outcome !== 'flag';
    await this.emit('toolCall', decided.evaluation, refused ? GuardrailAction.BLOCK : GuardrailAction.FLAG, decided.unavailable, { toolCallId, toolName });
    if (!refused || this.mode === 'dryRun') return null;
    const reasonCode = toModerationEvaluation(decided.evaluation).reasonCode;
    return { error: TOOL_CALL_REFUSED, result: { refused: true, error: TOOL_CALL_REFUSED, ...(reasonCode !== undefined ? { reasonCode } : {}) } };
  }

  /**
   * The reply's parts as the caller may receive them. Text parts pass the output guards (held until the final guards
   * have judged the whole reply when `hold`); every other part passes as it came; the source's own error part is not
   * passed on but reported by `end()`. `end()` is read after `parts` has ended.
   */
  guardOutput(
    source: AsyncIterable<StreamPart>,
    hold: boolean,
    evidence?: OutputGuardrailEvidence,
    guardOptions?: { disableMicroBufferEarlyRelease?: boolean },
  ): {
    parts: AsyncGenerator<StreamPart, void, undefined>;
    end(): OutputEnd;
    evaluations(): readonly GuardrailEvaluationResult[];
    isSourceDetached(): boolean;
  } {
    let end: OutputEnd = { kind: 'passed' };
    let finalEvaluations: readonly GuardrailEvaluationResult[] = [];
    let sourceDetached = false;
    let readCancelled = false;
    const cancelListeners = new Set<() => void>();
    const cancelPendingRead = (): void => {
      if (readCancelled) return;
      readCancelled = true;
      for (const fn of [...cancelListeners]) {
        cancelListeners.delete(fn);
        fn();
      }
    };
    const raceWithCancel = async <T>(
      work: Promise<T>,
    ): Promise<{ kind: 'cancelled' } | { kind: 'ok'; value: T }> => {
      if (readCancelled) return { kind: 'cancelled' };
      let onCancel: (() => void) | undefined;
      try {
        return await Promise.race([
          work.then((value) => ({ kind: 'ok' as const, value })),
          new Promise<{ kind: 'cancelled' }>((resolve) => {
            onCancel = () => resolve({ kind: 'cancelled' });
            cancelListeners.add(onCancel);
          }),
        ]);
      } finally {
        if (onCancel) cancelListeners.delete(onCancel);
      }
    };
    const { mode, report, context, streamId, outputGuards } = this;
    const preflightEntries = evidence?.preflightSession?.entriesByRun.get(this);
    const activeOutputGuards =
      evidence !== undefined && 'userMessage' in evidence
        ? outputGuards.filter(
            (svc) => typeof svc.shouldEvaluateOutputForTurn !== 'function' || svc.shouldEvaluateOutputForTurn(evidence.userMessage),
          )
        : outputGuards;
    const emit = this.emit.bind(this);
    const base = { streamId: this.streamId, gmiInstanceId: 'text-guardrails', personaId: this.context.personaId ?? 'text-guardrails' };
    async function* parts(): AsyncGenerator<StreamPart, void, undefined> {
      let original = '';
      let failed: Error | undefined;
      async function* chunks(): AsyncGenerator<AgentOSResponse, void, undefined> {
        let announcedMemory = typeof evidence?.memoryContext === 'string' && evidence.memoryContext.length > 0;
        let announcedHistory = Array.isArray(evidence?.recentHistory) && evidence.recentHistory.length > 0;
        const maybeAnnounceEvidence = (): AgentOSResponse | undefined => {
          // Skip internal evidence announcements when no output guard will consume them.
          if (activeOutputGuards.length === 0) return undefined;
          const updates: Record<string, unknown> = {};
          if (!announcedMemory && evidence?.getMemoryContext) {
            const mem = evidence.getMemoryContext();
            if (typeof mem === 'string' && mem.length > 0) {
              announcedMemory = true;
              updates.__guardrailMemoryContext = mem;
            }
          }
          if (!announcedHistory && evidence?.getRecentHistory) {
            const hist = evidence.getRecentHistory();
            if (Array.isArray(hist) && hist.length > 0) {
              announcedHistory = true;
              updates.__guardrailRecentHistory = hist;
            }
          }
          if (Object.keys(updates).length > 0) {
            return { ...base, type: AgentOSResponseChunkType.METADATA_UPDATE, isFinal: false, timestamp: new Date().toISOString(), updates } as AgentOSResponse;
          }
          return undefined;
        };

        const sourceIterator = source[Symbol.asyncIterator]();
        let pendingSourceNext: Promise<IteratorResult<StreamPart>> | undefined;
        let pendingSourceNextSettled = false;
        let sourceDone = false;
        let checkedEarlySignal = !evidence?.earlyEvidenceReady;

        const takeSourceNext = (): Promise<IteratorResult<StreamPart>> => {
          if (!pendingSourceNext) {
            pendingSourceNextSettled = false;
            pendingSourceNext = sourceIterator.next().then(
              (res) => {
                pendingSourceNextSettled = true;
                return res;
              },
              (err) => {
                pendingSourceNextSettled = true;
                throw err;
              },
            );
          }
          return pendingSourceNext;
        };

        try {
          while (true) {
            if (!checkedEarlySignal && evidence?.earlyEvidenceReady) {
              checkedEarlySignal = true;
              const firstRace = await raceWithCancel(
                Promise.race([
                  takeSourceNext().then((res) => ({ kind: 'part' as const, res })),
                  evidence.earlyEvidenceReady.then(() => ({ kind: 'early' as const })),
                ]),
              );
              if (firstRace.kind === 'cancelled') {
                break;
              }
              if (firstRace.value.kind === 'early') {
                const earlyEvChunk = maybeAnnounceEvidence();
                if (earlyEvChunk) yield earlyEvChunk;
              }
            }

            const racedStep = await raceWithCancel(takeSourceNext());
            if (racedStep.kind === 'cancelled') {
              break;
            }
            const nextStep = racedStep.value;
            pendingSourceNext = undefined;
            pendingSourceNextSettled = false;
            if (nextStep.done) {
              sourceDone = true;
              break;
            }
            const part = nextStep.value;
            const evChunk = maybeAnnounceEvidence();
            if (evChunk) yield evChunk;
            const timestamp = new Date().toISOString();
            if (part.type === 'text') {
              original += part.text;
              yield { ...base, type: AgentOSResponseChunkType.TEXT_DELTA, isFinal: false, timestamp, textDelta: part.text } as AgentOSResponse;
            } else if (part.type === 'error') {
              failed = part.error;
              return; // no final chunk: text the guards held is dropped unjudged
            } else {
              yield { ...base, type: AgentOSResponseChunkType.METADATA_UPDATE, isFinal: false, timestamp, updates: { streamPart: part } } as AgentOSResponse;
            }
          }
        } finally {
          if (!sourceDone) {
            if (pendingSourceNext && !pendingSourceNextSettled) {
              await Promise.race([pendingSourceNext.catch(() => undefined), Promise.resolve()]);
            }
            if (pendingSourceNext && !pendingSourceNextSettled) {
              sourceDetached = true;
              pendingSourceNext.catch(() => undefined);
              void Promise.resolve(sourceIterator.return?.()).catch(() => undefined);
            } else {
              if (pendingSourceNext) {
                pendingSourceNext.catch(() => undefined);
              }
              await sourceIterator.return?.();
            }
          } else if (pendingSourceNext) {
            pendingSourceNext.catch(() => undefined);
          }
        }

        // A reader leaving the source ends it without a final reply to judge.
        if (original.length > 0 && !readerLeft(evidence?.abortSignal)) {
          const evChunk = maybeAnnounceEvidence();
          if (evChunk) yield evChunk;
          yield { ...base, type: AgentOSResponseChunkType.FINAL_RESPONSE, isFinal: true, timestamp: new Date().toISOString(), finalResponseText: original } as AgentOSResponse;
        }
      }
      if (activeOutputGuards.length === 0) {
        for await (const chunk of chunks()) {
          if (chunk.type === AgentOSResponseChunkType.TEXT_DELTA) {
            yield { type: 'text', text: (chunk as AgentOSTextDeltaChunk).textDelta };
          } else if (chunk.type === AgentOSResponseChunkType.METADATA_UPDATE) {
            const part = (chunk as AgentOSMetadataUpdateChunk).updates?.streamPart as StreamPart | undefined;
            if (part) yield part;
          }
        }
        if (failed) end = { kind: 'failed', error: failed };
        return;
      }

      let verdict: GuardrailOutputVerdict | undefined;
      let blocked: GuardrailEvaluationResult | undefined;
      const phase: GuardrailEvaluationResult[] = [];
      const attached: GuardrailEvaluationResult[] = [];
      let replacement: string | undefined;
      let rewritten: string | undefined;
      // the text as it went out, which a sanitizer of the streamed deltas may have changed
      let out = '';
      let finished = false;
      // The report and the verdict are settled before the text that follows from them goes out, so a reader that stops
      // after that text still finds them.
      const finish = async (): Promise<void> => {
        if (finished) return;
        finished = true;
        const allEvals = blocked ? [...attached, ...phase] : (verdict?.evaluations ? [...verdict.evaluations] : attached);
        finalEvaluations = allEvals;
        // what every guard answered: the evaluations carried by the chunks that went out, then the phase that decided a
        // block. The stand-in of a closed guard that the leaving reader cut short keeps its text back and is no answer.
        const cutShort = (evaluation: GuardrailEvaluationResult): boolean => readerLeft(evidence?.abortSignal) && isGuardFailure(evaluation);
        report.output.push(...(blocked ? [...attached, ...phase] : attached).filter((e) => !cutShort(e)).map(toModerationEvaluation));
        const judged = verdict?.originalText ?? null;
        if (blocked) {
          const decided = decide(phase) as Decided;
          if (!cutShort(decided.evaluation)) {
            await emit('output', blocked, GuardrailAction.BLOCK, decided.unavailable, { originalText: judged, finalText: replacement ?? null }, evidence?.abortSignal);
          }
          end = replacement !== undefined ? { kind: 'replaced' } : { kind: 'stopped', decided };
        } else if (verdict?.action === GuardrailAction.SANITIZE) {
          const rewrite = attached.find((e) => e.action === GuardrailAction.SANITIZE);
          const reportedFinalText =
            mode === 'dryRun' || rewritten !== undefined
              ? verdict.finalText
              : out.length > 0
                ? out
                : evidence?.alreadyStreamed
                  ? judged
                  : null;
          if (rewrite) await emit('output', rewrite, GuardrailAction.SANITIZE, false, { originalText: judged, finalText: reportedFinalText, ...(rewritten === undefined ? { enforced: false } : {}) }, evidence?.abortSignal);
          if (rewritten !== undefined) end = { kind: 'sanitized' };
        } else if (!failed && out !== original && attached.some((e) => e.action === GuardrailAction.SANITIZE)) {
          // a sanitizer rewrote the streamed deltas and the final guards passed: the reply is what went out
          const rewrite = attached.find((e) => e.action === GuardrailAction.SANITIZE) as GuardrailEvaluationResult;
          await emit('output', rewrite, GuardrailAction.SANITIZE, false, { originalText: original, finalText: out }, evidence?.abortSignal);
          end = { kind: 'sanitized' };
        } else {
          const flagged = decide(attached);
          if (flagged) await emit('output', flagged.evaluation, GuardrailAction.FLAG, false, { originalText: judged, finalText: judged }, evidence?.abortSignal);
        }
        if (mode === 'enforce' && (end.kind === 'replaced' || end.kind === 'sanitized')) report.result = end.kind;
      };
      const guarded = wrapOutputGuardrails(activeOutputGuards, context, chunks(), {
        streamId,
        holdUntilFinal: hold,
        ...(guardOptions?.disableMicroBufferEarlyRelease ? { disableMicroBufferEarlyRelease: true } : {}),
        onCancelPendingRead: cancelPendingRead,
        ...(evidence?.userMessage !== undefined ? { userMessage: evidence.userMessage } : {}),
        ...(evidence?.memoryContext !== undefined ? { memoryContext: evidence.memoryContext } : {}),
        ...(evidence?.ragSources !== undefined ? { ragSources: evidence.ragSources } : {}),
        ...(evidence?.recentHistory !== undefined ? { recentHistory: evidence.recentHistory } : {}),
        ...(evidence?.structured !== undefined ? { structured: evidence.structured } : {}),
        ...(evidence?.lookupMemory !== undefined ? { lookupMemory: evidence.lookupMemory } : {}),
        ...(evidence?.alreadyStreamed ? { alreadyStreamed: true } : {}),
        ...(evidence?.microBufferExceeded ? { microBufferExceeded: true } : {}),
        ...(preflightEntries ? { preflightEntries } : {}),
        ...(evidence?.abortSignal !== undefined ? { abortSignal: evidence.abortSignal } : {}),
        onVerdict: (v) => { verdict = v; },
        pickBlock: (evaluations) => {
          const block = blockOf(evaluations);
          if (block) { blocked = block; phase.push(...evaluations); }
          return block;
        },
      });
      for await (const chunk of guarded) {
        const entries = (chunk.metadata?.guardrail as { output?: unknown } | undefined)?.output;
        if (Array.isArray(entries) && !blocked) attached.push(...(entries as GuardrailEvaluationResult[]));
        if (chunk.type === AgentOSResponseChunkType.TEXT_DELTA) {
          const delta = (chunk as AgentOSTextDeltaChunk).textDelta;
          out += delta;
          yield { type: 'text', text: delta };
          continue;
        }
        if (chunk.type === AgentOSResponseChunkType.METADATA_UPDATE) {
          const part = (chunk as AgentOSMetadataUpdateChunk).updates?.streamPart as StreamPart | undefined;
          if (part) yield part;
          continue;
        }
        if (chunk.type !== AgentOSResponseChunkType.FINAL_RESPONSE) continue; // the error chunk of a block: the dispatcher ends the stream after it
        const finalText = (chunk as AgentOSFinalResponseChunk).finalResponseText ?? '';
        if (blocked) {
          // a block that carries a fixed reply; in stream mode (or after early micro-buffer flush) the text is already out and nothing can take its place
          if (hold && out.length === 0 && !evidence?.alreadyStreamed) {
            replacement = finalText;
            await finish();
            if (mode === 'enforce') yield { type: 'text', text: finalText };
          }
        } else if (verdict?.action === GuardrailAction.SANITIZE) {
          // the held deltas were dropped; the rewritten reply is one part. In stream mode the original is already out.
          if (hold && out.length === 0 && !evidence?.alreadyStreamed) {
            rewritten = finalText;
            await finish();
            if (mode === 'enforce') yield { type: 'text', text: finalText };
          }
        }
      }

      await finish();
      if (failed) end = { kind: 'failed', error: failed };
    }
    return {
      parts: parts(),
      end: () => end,
      evaluations: () => finalEvaluations,
      isSourceDetached: () => sourceDetached,
    };
  }

  /** The output guards over the model's refusal message, as over a whole reply; one judgement per message. */
  judgeRefusalMessage(
    message: string,
    evidence?: OutputGuardrailEvidence,
  ): Promise<{ end: OutputEnd; text: string; evaluations: readonly GuardrailEvaluationResult[] }> {
    if (this.refusalJudged?.message !== message) {
      this.refusalJudged = { message, judged: this.judgeReply(message, evidence ?? this.resolveTurnEvidence?.()) };
    }
    return this.refusalJudged.judged;
  }

  async judgeRefusal(message: string): Promise<boolean> {
    if (this.mode === 'dryRun') return false;
    return (await this.judgeRefusalMessage(message, this.resolveTurnEvidence?.())).end.kind === 'stopped';
  }

  /** The output guards over one whole reply: how it ended, and the text the guards deliver. */
  async judgeReply(
    text: string,
    evidence?: OutputGuardrailEvidence,
  ): Promise<{ end: OutputEnd; text: string; evaluations: readonly GuardrailEvaluationResult[] }> {
    const one = (async function* (): AsyncGenerator<StreamPart, void, undefined> { yield { type: 'text', text }; })();
    const out = this.guardOutput(one, true, evidence, { disableMicroBufferEarlyRelease: true });
    let delivered = '';
    for await (const part of out.parts) if (part.type === 'text') delivered += part.text;
    return { end: out.end(), text: delivered, evaluations: out.evaluations() };
  }
}

/** What the input stage decided for one turn of the GMI runtime, with the run's report. */
export type TurnInputJudgement =
  /** `text`: the turn's text as a guard rewrote it; unset when the turn goes as given. */
  | { kind: 'pass'; text?: string; report: TextGuardrailReport | undefined }
  /** `text`: the reply that takes the turn's place, with no model call. */
  | { kind: 'replaced'; text: string; report: TextGuardrailReport | undefined }
  | { kind: 'stopped'; error: GuardrailStopError; report: TextGuardrailReport | undefined };

/** The refusal of a `guards` the GMI runtime does not enforce. */
const GMI_GUARDS_REFUSAL = "gmi(): the per-call option 'guards' is not supported on the GMI path unless its stages are ['input'].";

/**
 * @internal Throws the GMI runtime's refusal unless `guards` is unset or names its stages and every one is `'input'`:
 * the input stage is the only one enforced on that runtime, and an unset `stages` means every stage.
 */
export function assertTurnInputGuards(guards: unknown): void {
  if (guards === undefined) return;
  const stages = typeof guards === 'object' && guards !== null ? (guards as { stages?: unknown }).stages : undefined;
  // A spread reads a sparse array's holes as undefined, which some() alone would skip.
  if (!Array.isArray(stages) || stages.length === 0 || [...stages].some((stage) => stage !== 'input')) throw new Error(GMI_GUARDS_REFUSAL);
}

/**
 * The input stage of `guards` over one user turn of the GMI runtime, before any model call: the turn's text and its
 * images, judged once, as `generateText()` judges its own user turn.
 *
 * @throws The GMI runtime's refusal when `guards.stages` is unset or holds anything but `'input'`, and the error
 *   `generateText()` gives for a `mode` or `services` it cannot take.
 */
export async function judgeTurnInput(guards: NonNullable<GenerateTextOptions['guards']>, input: MessageContent): Promise<TurnInputJudgement> {
  assertTurnInputGuards(guards);
  const run = new GuardRun(guards);
  const judged = await run.judgeInput({ text: textOf(input), images: imagesOf(input) });
  return { ...judged, report: run.report };
}

/** What the output stage decided for one piece of text a GMI turn is about to deliver and keep. */
export type TurnReplyJudgement =
  /** `text`: the text as a guard rewrote or replaced it; unset when it goes as the model wrote it. */
  | { kind: 'pass'; text?: string; premiseGuardOutcome?: TurnPremiseGuardOutcome }
  | { kind: 'stopped'; error: GuardrailStopError };

/**
 * The guards of one turn of the GMI runtime: every guard set that applies to it (the agent's own, from its extension
 * packs, then the call's `guards`), each a run of its own, judged in that order at every stage.
 */
export interface TurnGuards {
  /** The report the turn's result carries: the last set's (the call's own `guards` when it gave any, else the agent's). */
  readonly report: TextGuardrailReport;
  /** Whether a set enforces an output stage: the turn then holds each step's text until the guards have judged it. */
  readonly holdsOutput: boolean;
  /** Whether a set judges the output stage, enforced or in a dry run. */
  readonly judgesOutput: boolean;
  /** Whether a set enforces an output stage that applies to a turn with `userMessage`. */
  holdsOutputFor?(userMessage: string | undefined): boolean;
  /** Whether a set judges the output stage for a turn with `userMessage`, enforced or in a dry run. */
  judgesOutputFor?(userMessage: string | undefined): boolean;
  /** Inspects whether all active enforcing output guards support concurrent `preflightOutput()` + ~500 ms micro-buffering. */
  supportsStreamingPreflightFor?(
    userMessage: string | undefined,
  ): { supported: boolean; microBufferMs: number; microBufferOverflow: 'flush_and_flag' | 'hold' };
  /** Starts concurrent Stage-A `preflightOutput()` across all active preflight-capable output guards. */
  startPreflight?(evidence: OutputGuardrailEvidence): TurnPreflightSession;
  /** Immediately aborts any still-in-flight detached preflight tasks (e.g. on consumer `break`). */
  abortPending?(): void;
  /** Awaits settlement of all detached Stage-A / Stage-B tasks and their ledger writes before turn lock release. */
  drainPending?(): Promise<void>;
  /** Whether a set judges tool calls. */
  readonly judgesToolCalls: boolean;
  /** The input stage over the turn's own user message, once, before any model call. */
  judgeInput(input: MessageContent): Promise<TurnInputJudgement>;
  /** The tool-call stage over one call, before any hook. Null lets the call run. */
  judgeToolCall(call: { name: string; args: unknown; step: number; index: number; registered: boolean }): Promise<ToolCallRefusal | null>;
  /**
   * The output stage over one piece of text the model wrote (a step's text, or its refusal message). `rewritable`
   * false means the text cannot be delivered rewritten (a schema answer, a refusal message): a guard's rewrite then
   * stops the turn. `usage` is what the turn had spent, which a stop's error carries. `evidence` threads the turn's
   * user message, assembled memory context, and bounded recent history to output guardrails.
   */
  judgeReply(text: string, rewritable: boolean, usage?: TokenUsage, evidence?: OutputGuardrailEvidence): Promise<TurnReplyJudgement>;
}

/** The stages a `guards` option can name. */
const GUARD_STAGES: ReadonlySet<unknown> = new Set(['input', 'toolCalls', 'output']);

/**
 * @internal Throws unless the GMI runtime can enforce `guards` as given: `stages`, when set, must be a list of at
 * least one known stage, and `output: 'stream'` is refused when the output stage runs, since that runtime holds each
 * step's text until its guards have judged it.
 *
 * @throws {Error} For a `stages` that names no stage or an unknown one.
 * @throws {AgentOptionUnsupportedError} For `output: 'stream'` with the output stage on.
 */
export function assertTurnGuards(guards: unknown): void {
  if (guards === undefined) return;
  const given = (typeof guards === 'object' && guards !== null ? guards : {}) as { stages?: unknown; output?: unknown };
  const stages = given.stages;
  if (stages !== undefined) {
    // A spread reads a sparse array's holes as undefined, which every() alone would skip.
    if (!Array.isArray(stages) || stages.length === 0 || ![...stages].every((stage) => GUARD_STAGES.has(stage))) {
      throw new Error("gmi(): the per-call option 'guards' needs stages to be unset or a list of 'input', 'toolCalls' and 'output'.");
    }
  }
  const judgesOutput = stages === undefined || (stages as unknown[]).includes('output');
  if (given.output === 'stream' && judgesOutput) {
    const howTo = "leave guards.output unset: the GMI path holds each step's text until its output guards have judged it. streamText() and agent() on its default runtime deliver text before the final verdict.";
    throw new AgentOptionUnsupportedError({
      message: `gmi(): the per-call option 'guards' with output: 'stream' is not available on the GMI path; ${howTo}`,
      option: 'guards.output',
      runtime: 'gmi',
      supportedOn: ['legacy'],
      howTo,
    });
  }
}

/**
 * The guards of one GMI turn, from the guard sets that apply to it, in order. Each set is one run, as
 * `generateText()` makes one for its `guards`: the same dispatchers judge each stage.
 *
 * @param sets - At least one guard set: the agent's, then the call's own when it gave one.
 * @throws The error `generateText()` gives for a `mode` or `services` it cannot take.
 */
export function beginTurnGuards(sets: ReadonlyArray<NonNullable<GenerateTextOptions['guards']>>): TurnGuards {
  const runs = sets.map((set) => new GuardRun(set as TextGuardrailOptions));
  const last = runs[runs.length - 1];
  // The strongest change any set made to any of the turn's replies: a later step a set only rewrote never makes the
  // report forget an earlier step another set replaced.
  let outputChange: 'sanitized' | 'replaced' | undefined;
  const pendingTasks = new Set<Promise<unknown>>();
  const preflightControllers = new Set<AbortController>();
  const trackTask = <T>(p: Promise<T>): Promise<T> => {
    const tracked = p.finally(() => {
      pendingTasks.delete(tracked);
    });
    pendingTasks.add(tracked);
    return tracked;
  };
  return {
    report: last.report,
    holdsOutput: runs.some((run) => run.mode === 'enforce' && run.judgesOutput),
    judgesOutput: runs.some((run) => run.judgesOutput),
    holdsOutputFor: (userMessage) => runs.some((run) => run.mode === 'enforce' && run.judgesOutputFor(userMessage)),
    judgesOutputFor: (userMessage) => runs.some((run) => run.judgesOutputFor(userMessage)),
    supportsStreamingPreflightFor(userMessage) {
      let totalEnforcing = 0;
      let allSupport = true;
      const microBuffers: number[] = [];
      let holdOverflow = false;
      for (const run of runs) {
        const info = run.inspectStreamingPreflight(userMessage);
        totalEnforcing += info.activeEnforcingCount;
        if (!info.allSupportPreflight) allSupport = false;
        microBuffers.push(...info.microBuffers);
        if (info.requiresHoldOverflow) holdOverflow = true;
      }
      const minBuffer =
        microBuffers.length > 0 ? Math.floor(Math.min(...microBuffers)) : 500;
      return {
        supported: totalEnforcing > 0 && allSupport,
        microBufferMs: minBuffer,
        microBufferOverflow: holdOverflow ? 'hold' : 'flush_and_flag',
      };
    },
    startPreflight(evidence) {
      const controller = new AbortController();
      preflightControllers.add(controller);
      const { signal, cleanup } = combineAbortSignals(evidence.abortSignal, controller.signal);
      const entriesByRun = new Map<object, ReadonlyMap<IGuardrailService, GuardrailPreflightEntryState>>();
      const enforcingPromises: Array<Promise<'release' | 'hold'>> = [];
      const allPromises: Array<Promise<'release' | 'hold'>> = [];

      for (const run of runs) {
        const runEntries = run.startPreflight(evidence, signal, trackTask);
        if (runEntries.size > 0) {
          entriesByRun.set(run, runEntries);
          for (const entry of runEntries.values()) {
            allPromises.push(entry.decisionPromise);
            if (run.mode === 'enforce') {
              enforcingPromises.push(entry.decisionPromise);
            }
          }
        }
      }

      void Promise.allSettled(allPromises).finally(() => {
        preflightControllers.delete(controller);
        cleanup();
      });

      let settledVal: 'release' | 'hold' | undefined;
      const decisionPromise: Promise<'release' | 'hold'> =
        enforcingPromises.length === 0
          ? Promise.resolve('release')
          : new Promise<'release' | 'hold'>((resolve) => {
              let remaining = enforcingPromises.length;
              let done = false;
              for (const p of enforcingPromises) {
                void p.then((d) => {
                  if (done) return;
                  if (d === 'hold') {
                    done = true;
                    resolve('hold');
                    return;
                  }
                  remaining -= 1;
                  if (remaining <= 0) {
                    done = true;
                    resolve('release');
                  }
                });
              }
            });

      void decisionPromise.then((d) => {
        settledVal = d;
      });

      return {
        decisionPromise,
        settledDecision: () => settledVal,
        entriesByRun,
      };
    },
    abortPending() {
      for (const c of preflightControllers) {
        c.abort();
      }
      preflightControllers.clear();
    },
    async drainPending() {
      while (pendingTasks.size > 0) {
        await Promise.allSettled([...pendingTasks]);
      }
    },
    judgesToolCalls: runs.some((run) => run.judgesToolCalls),
    async judgeInput(input) {
      const images = imagesOf(input);
      let text = textOf(input);
      let rewritten: string | undefined;
      for (const run of runs) {
        const judged = await run.judgeInput({ text, images });
        // A set that stops or replaces the turn ends it: the sets after it judge nothing, and the report is its own.
        if (judged.kind !== 'pass') return { ...judged, report: run.report };
        if (judged.text !== undefined) {
          text = judged.text;
          rewritten = judged.text;
        }
      }
      // The report the result carries says what the sets together did with the turn's text.
      inputDecisions.set(last.report, rewritten !== undefined ? 'sanitized' : 'passed');
      if (rewritten !== undefined && last.report.result === 'passed') last.report.result = 'sanitized';
      return { kind: 'pass', ...(rewritten !== undefined ? { text: rewritten } : {}), report: last.report };
    },
    async judgeToolCall(call) {
      for (const run of runs) {
        const refusal = await run.judgeToolCall(call);
        if (refusal) return refusal;
      }
      return null;
    },
    async judgeReply(text, rewritable, usage, evidence) {
      return trackTask(
        (async (): Promise<TurnReplyJudgement> => {
          let current = text;
          // What the sets did to the reply: a replacement outranks a rewrite, so the report never calls a reply another
          // set replaced merely sanitized.
          let changed: 'sanitized' | 'replaced' | undefined;
          let premiseGuardOutcome: TurnPremiseGuardOutcome | undefined;
          for (const run of runs) {
            const applicable =
              evidence !== undefined && 'userMessage' in evidence
                ? run.judgesOutputFor(evidence.userMessage)
                : run.judgesOutput;
            if (!applicable) continue;
            const judged = await run.judgeReply(current, evidence);
            // A dry run reports and changes nothing.
            if (run.mode === 'dryRun') continue;
            for (const ev of judged.evaluations) {
              const extracted = extractPremiseGuardOutcome(ev);
              premiseGuardOutcome = mergePremiseGuardOutcome(premiseGuardOutcome, extracted);
            }
            if (judged.end.kind === 'stopped') return { kind: 'stopped', error: run.stop('output', judged.end.decided, usage) };
            if (judged.end.kind === 'failed') throw judged.end.error;
            if (judged.end.kind === 'replaced' || judged.end.kind === 'sanitized') {
              if (!rewritable) return { kind: 'stopped', error: run.refuseRewrite(usage) };
              current = judged.text;
              if (changed !== 'replaced') changed = judged.end.kind;
            }
          }
          if (changed === 'replaced' || (changed === 'sanitized' && outputChange === undefined)) outputChange = changed;
          if (outputChange && (last.report.result === 'passed' || (outputChange === 'replaced' && last.report.result === 'sanitized'))) {
            last.report.result = outputChange;
          }
          return {
            kind: 'pass',
            ...(changed ? { text: current } : {}),
            ...(premiseGuardOutcome ? { premiseGuardOutcome } : {}),
          };
        })(),
      );
    },
  };
}

/** generateText() with `guards`: the input stage, the call itself with the run handle in place of the option, the output stage. */
export async function guardedGenerateText(opts: GenerateTextOptions, inner: (opts: GenerateTextOptions) => Promise<GenerateTextResult>): Promise<GenerateTextResult> {
  const run = new GuardRun(opts.guards as TextGuardrailOptions);
  const turn = userTurnOf(opts);
  const input = await run.judgeInput(turn);
  // a caller's abort while the guards judged the prompt ends the call, before a replacement or any request
  opts.abortSignal?.throwIfAborted();
  if (input.kind === 'stopped') throw input.error;
  if (input.kind === 'replaced') {
    // no request was made: nothing was spent and nothing of the refused turn goes into a history
    return { transcriptDelta: [], provider: opts.provider ?? '', model: opts.model ?? '', text: input.text, usage: { ...NO_USAGE }, toolCalls: [], finishReason: 'stop', guardReport: run.report };
  }
  const effectiveUserMessage = input.text ?? turn?.text ?? '';
  const initialRecentHistory = priorHistoryOf(opts);
  const isStructuredCall = Boolean(opts._schemaInstruction || opts.responseFormat || opts._responseFormat);
  const currentOutputEvidence = (): OutputGuardrailEvidence => {
    const mem = opts.__memoryContext?.();
    return {
      userMessage: effectiveUserMessage,
      ...(mem !== undefined ? { memoryContext: mem } : {}),
      ...(initialRecentHistory.length > 0 ? { recentHistory: initialRecentHistory } : {}),
      ...(isStructuredCall ? { structured: true } : {}),
      ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
    };
  };
  run.setTurnEvidence(currentOutputEvidence);
  const result = await inner({ ...(input.text !== undefined ? withTurnText(opts, input.text) : opts), guards: undefined, __guardRun: run });
  const outputEvidence = currentOutputEvidence();
  const judged = await run.judgeReply(result.text, outputEvidence);
  // a caller's abort while the guards judged the reply ends the call, as it does while they judge a tool call
  opts.abortSignal?.throwIfAborted();
  // the model's refusal message is text the model wrote: the output guards judge it as they judge the reply
  const refusal = result.refusal ? await run.judgeRefusalMessage(result.refusal, outputEvidence) : undefined;
  if (refusal) opts.abortSignal?.throwIfAborted();
  if (run.mode === 'dryRun') return { ...result, guardReport: run.report };
  if (judged.end.kind === 'stopped') throw run.stop('output', judged.end.decided, result.usage);
  if (refusal && refusal.end.kind === 'stopped') throw run.stop('output', refusal.end.decided, result.usage);
  const delivered: GenerateTextResult = { ...result, guardReport: run.report };
  const replyEnd = judged.end.kind;
  if (replyEnd === 'replaced' || replyEnd === 'sanitized') {
    run.report.result = replyEnd;
    delivered.text = judged.text;
    delivered.transcriptDelta = deliveredDelta(result.transcriptDelta, judged.text);
  }
  const refusalEnd = refusal ? refusal.end.kind : undefined;
  if (refusal && (refusalEnd === 'replaced' || refusalEnd === 'sanitized')) {
    run.report.result = refusalEnd;
    // a rewrite that leaves nothing of the message leaves an empty one: the field is what says the model refused
    delivered.refusal = refusal.text;
  }
  return delivered;
}

/**
 * streamText() with `guards`: the same three stages over a stream. `text` resolves as the same call without guards
 * resolves it when the guards changed nothing (a dry run, a reply they passed), else with what was delivered and
 * nothing else.
 */
export function guardedStreamText(opts: GenerateTextOptions, inner: (opts: GenerateTextOptions) => StreamTextResult): StreamTextResult {
  const stop = streamStop(opts.abortSignal);
  opts = { ...opts, abortSignal: stop.signal };
  const guards = opts.guards as TextGuardrailOptions;
  const hold = guards.output !== 'stream';
  const text = deferred<string>();
  const finishReason = deferred<StreamFinishReason>();
  const refusal = deferred<string | undefined>();
  const guardReport = deferred<TextGuardrailReport | undefined>();
  const usage = deferred<TokenUsage>();
  const toolCalls = deferred<ToolCallRecord[]>();
  const provider = deferred<string>();
  const model = deferred<string>();
  const responseModel = deferred<string | undefined>();
  const serviceTier = deferred<string | undefined>();
  const fallback = deferred<FallbackSignal | undefined>();
  const cacheDiagnostics = deferred<CacheDiagnostics | null>();
  const providerMessageId = deferred<string | null>();

  // The text that reached the reader.
  let delivered = '';
  async function* runGuarded(): AsyncGenerator<StreamPart> {
    let run: GuardRun | undefined;
    let source: StreamTextResult | undefined;
    // the model's refusal message as the output guards deliver it
    let deliveredRefusal: string | undefined;
    let finish: StreamFinishReason | undefined;
    let guardOut: ReturnType<GuardRun['guardOutput']> | undefined;
    try {
      run = new GuardRun(guards);
      const turn = userTurnOf(opts);
      const input = await run.judgeInput(turn);
      // a caller's abort while the guards judged the prompt ends the stream with the reason, before any text or request
      opts.abortSignal?.throwIfAborted();
      if (input.kind === 'stopped') {
        finish = 'error';
        yield { type: 'error', error: input.error };
        return;
      }
      if (input.kind === 'replaced') {
        finish = 'stop';
        delivered = input.text;
        yield { type: 'text', text: input.text };
        return;
      }
      const effectiveUserMessage = input.text ?? turn?.text ?? '';
      const initialRecentHistory = priorHistoryOf(opts);
      const isStructuredCall = Boolean(opts._schemaInstruction || opts.responseFormat || opts._responseFormat);
      let loadedHistory: ReadonlyArray<{ role: string; content: string }> | undefined;
      const wrappedHistoryAtStart = opts.__historyAtStart
        ? async () => {
            const history = await opts.__historyAtStart!();
            loadedHistory = historyFromMessages(history);
            return history;
          }
        : undefined;
      const resolvedRecentHistory = (): ReadonlyArray<{ role: string; content: string }> | undefined => {
        if (loadedHistory && loadedHistory.length > 0) return loadedHistory;
        return initialRecentHistory.length > 0 ? initialRecentHistory : undefined;
      };
      const currentOutputEvidence = (): OutputGuardrailEvidence => {
        const mem = opts.__memoryContext?.();
        const hist = resolvedRecentHistory();
        return {
          userMessage: effectiveUserMessage,
          ...(mem !== undefined ? { memoryContext: mem } : {}),
          ...(opts.__memoryContext ? { getMemoryContext: opts.__memoryContext } : {}),
          ...(hist ? { recentHistory: hist } : {}),
          ...(wrappedHistoryAtStart ? { getRecentHistory: resolvedRecentHistory } : {}),
          ...(isStructuredCall ? { structured: true } : {}),
          ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
        };
      };
      run.setTurnEvidence(currentOutputEvidence);
      const earlyEvidence = deferred<void>();
      const priorOnBefore = opts.onBeforeGeneration;
      const wrappedOnBefore: GenerateTextOptions['onBeforeGeneration'] = async (ctx) => {
        const nextCtx = priorOnBefore ? ((await priorOnBefore(ctx)) ?? ctx) : ctx;
        earlyEvidence.resolve();
        return nextCtx;
      };
      const innerOpts: GenerateTextOptions = {
        ...(input.text !== undefined ? withTurnText(opts, input.text) : opts),
        ...(wrappedHistoryAtStart ? { __historyAtStart: wrappedHistoryAtStart } : {}),
        onBeforeGeneration: wrappedOnBefore,
        guards: undefined,
        __guardRun: run,
        // The guards read the inner stream; the call's own reader is this stream's.
        __onLeftUnread: undefined,
      };
      source = inner(innerOpts);
      // the call's routing settles as the inner stream routes, so a reader can await it while the reply is still open
      provider.resolve(source.provider);
      model.resolve(source.model);
      responseModel.resolve(source.responseModel);
      serviceTier.resolve(source.serviceTier);
      if (run.mode === 'dryRun') {
        // nothing is held and nothing is changed; the whole reply is judged once it has been delivered
        let whole = '';
        for await (const part of source.fullStream) {
          if (stop.left) return;
          if (part.type === 'text') {
            whole += part.text;
            delivered += part.text;
          }
          if (part.type === 'error') finish = 'error';
          yield part;
        }
        if (stop.left) return;
        if (finish !== 'error') {
          const dryEvidence = currentOutputEvidence();
          await run.judgeReply(whole, dryEvidence);
          // the refusal message is judged as the reply is, and delivered as it came
          deliveredRefusal = await source.refusal;
          if (deliveredRefusal) await run.judgeRefusalMessage(deliveredRefusal, dryEvidence);
        }
        // the call's own text (the last step's), as the same call without guards resolves it
        delivered = await source.text.catch(() => delivered);
        // a caller's abort while the guards judged the reply ends the stream with the reason, as generateText() rejects
        if (finish !== 'error') opts.abortSignal?.throwIfAborted();
        return;
      }
      const out = run.guardOutput(source.fullStream, hold, {
        ...currentOutputEvidence(),
        earlyEvidenceReady: earlyEvidence.promise,
      });
      guardOut = out;
      let inText = false;
      for await (const part of out.parts) {
        if (stop.left) return;
        // held text goes out only once the guards judged it: a caller's abort while they judged ends the stream before
        // the first piece, and is not checked again while the reader takes the rest
        if (hold && part.type === 'text' && !inText) opts.abortSignal?.throwIfAborted();
        inText = part.type === 'text';
        if (part.type === 'text') delivered += part.text;
        yield part;
      }
      // The source can end quietly while the guards still hold some text.
      // Only the text already released belongs to the reader.
      if (stop.left) return;
      const end = out.end();
      // a caller's abort while the guards judged a reply they refused, or could not judge, ends the stream with the
      // reason, as generateText() rejects with it
      if (end.kind === 'stopped' || end.kind === 'failed') opts.abortSignal?.throwIfAborted();
      if (end.kind === 'stopped') {
        finish = 'error';
        yield { type: 'error', error: run.stop('output', end.decided, await source.usage) };
      } else if (end.kind === 'failed') {
        finish = 'error';
        yield { type: 'error', error: end.error };
      } else if (end.kind !== 'passed') {
        run.report.result = end.kind;
      } else {
        // the guards changed nothing: text is the call's own (the last step's), as the same call without guards resolves it
        delivered = await source.text.catch(() => delivered);
      }
      // The model's refusal message is text the model wrote: the output guards judge it before the caller can read it.
      // The stream was read to its end, so the call's refusal promise has settled.
      const message = finish === undefined ? await source.refusal : undefined;
      // an empty refusal message has nothing to judge, and goes out as it came
      if (message === '') deliveredRefusal = message;
      if (message) {
        const judged = await run.judgeRefusalMessage(message, currentOutputEvidence());
        // a caller's abort while the guards judged the message ends the stream with the reason, whatever they
        // decided, as generateText() rejects with it: the message is never delivered after the abort
        opts.abortSignal?.throwIfAborted();
        if (judged.end.kind === 'stopped') {
          finish = 'error';
          yield { type: 'error', error: run.stop('output', judged.end.decided, await source.usage) };
        } else {
          const kind = judged.end.kind;
          if (kind === 'replaced' || kind === 'sanitized') run.report.result = kind;
          // a rewrite that leaves nothing of the message leaves an empty one: the promise is what says the model refused
          deliveredRefusal = judged.text;
        }
      }
    } catch (error) {
      if (stop.left) return;
      // a configuration error (a mode or a context field the guards cannot take), or a fault of the pipe itself
      finish = 'error';
      yield { type: 'error', error: error instanceof Error ? error : new Error(String(error)) };
    } finally {
      const detached = guardOut?.isSourceDetached() === true;
      text.resolve(delivered);
      guardReport.resolve(run?.report);
      finishReason.resolve(finish ?? (detached ? 'stop' : source?.finishReason ?? 'stop'));
      // the call's refusal message as the output guards delivered it, when the stream did not end on an error
      refusal.resolve(finish === undefined ? deliveredRefusal : undefined);
      usage.resolve(source && !detached ? source.usage : { ...NO_USAGE });
      toolCalls.resolve(source && !detached ? source.toolCalls : []);
      provider.resolve(source && !detached ? source.provider : '');
      model.resolve(source && !detached ? source.model : '');
      responseModel.resolve(source && !detached ? source.responseModel : undefined);
      serviceTier.resolve(source && !detached ? source.serviceTier : undefined);
      fallback.resolve(source && !detached ? source.fallback : undefined);
      cacheDiagnostics.resolve(source && !detached ? source.cacheDiagnostics : null);
      providerMessageId.resolve(source && !detached ? source.providerMessageId : null);
    }
  }

  const fullStream = interruptibleStream(runGuarded(), () => {
    if (stop.interrupt() && !delivered) opts.__onLeftUnread?.();
  }, stop.release);
  const textStream: AsyncIterable<string> = {
    [Symbol.asyncIterator]() {
      const all = fullStream[Symbol.asyncIterator]();
      return {
        async next() {
          for (;;) {
            const { value, done } = await all.next();
            if (done) return { value: undefined, done: true as const };
            if (value.type === 'text') return { value: value.text, done: false as const };
          }
        },
        async return() {
          await all.return?.(undefined);
          return { value: undefined, done: true as const };
        },
        async throw(error?: unknown) {
          await all.return?.(undefined);
          throw error;
        },
      };
    },
  };
  return {
    textStream,
    fullStream,
    text: text.promise,
    usage: usage.promise,
    responseModel: responseModel.promise,
    serviceTier: serviceTier.promise,
    toolCalls: toolCalls.promise,
    provider: provider.promise,
    model: model.promise,
    fallback: fallback.promise,
    finishReason: finishReason.promise,
    refusal: refusal.promise,
    cacheDiagnostics: cacheDiagnostics.promise,
    providerMessageId: providerMessageId.promise,
    guardReport: guardReport.promise,
  };
}
