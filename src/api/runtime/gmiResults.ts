/**
 * @file gmiResults.ts
 * Folds a GMI turn's output chunks into the result shapes of `generateText`
 * (`session.send()`) and `streamText` (`session.stream()`) on the GMI path
 * (`agent({ runtime: 'gmi' })`).
 *
 * The rules are streamText's: the turn's text is the latest step that produced
 * text; usage adds each step's STEP_FINISHED usage once (USAGE_UPDATE carries a
 * request's running total) plus the billed usage of attempts that failed, before
 * any output or after it; a run ends with its last step's own finish reason, or
 * as `'tool-calls'` when the step limit ran out with calls outstanding and no
 * text; an ERROR chunk ends it as `'error'` with the GMI's code.
 */
import { GMIError, GMIErrorCode } from '../../core/utils/errors.js';
import { normalizeFinishReason, type FinishReason } from '../../core/llm/providers/finish-reason.js';
import {
  GMIOutputChunkType,
  type GMIOutput,
  type GMIOutputChunk,
  type StepFinishedChunkPayload,
  type ToolCallRequest,
  type ToolResultChunkPayload,
} from '../../cognition/substrate/IGMI.js';
import { addModelUsage, type GenerateTextResult, type TokenUsage, type ToolCallRecord } from '../generateText.js';
import type { StreamPart, StreamTextResult } from '../streamText.js';
import { GMI_STREAM } from './streamBuffer.js';
import type { SessionTranscriptMessage } from '../sessionTranscript.js';
import type { MemoryRecallCapture } from '../../cognition/memory/retrieval/recall/capture.js';
import type { PromptHistoryOmission } from '../../core/llm/IPromptEngine.js';
import type { TextGuardrailReport } from './textGuardrails.js';
import { emptyMemoryWriteRecord, type MemoryShownItem, type MemoryWriteRecord } from './memoryWriteRecord.js';

/** The error a turn ended with, as the GMI reported it. */
export interface GmiTurnError {
  code?: string;
  message: string;
  details?: unknown;
}

/** An attempt that failed, before any output or after it, and was billed (reported on a USAGE_UPDATE with `metadata.attemptFailed`). */
export interface GmiFailedAttempt {
  providerId?: string;
  modelId?: string;
  usage: TokenUsage;
}

/**
 * Why a GMI's step ended. A schema tool supplies the answer itself, and a filter can still cut that answer short.
 *
 * @param calledTools - Whether the step asked for tools. Gemini ends such a step on `STOP`, as it ends an answer.
 */
export function gmiStepFinishReason(step: StepFinishedChunkPayload | undefined, calledTools = false): FinishReason {
  const asked = calledTools && step?.structuredOutput === undefined && !step?.refused;
  const reason = normalizeFinishReason(step?.finishReason, asked);
  return asked && reason === 'stop' ? 'tool-calls' : reason;
}

/**
 * Why a GMI's turn ended: out of steps when its last one asked for tools that nobody answers any more, whatever the
 * provider said of it, and otherwise for that step's own reason. A refusal cancels the tools its step had asked for.
 */
export function gmiTurnFinishReason(last: StepFinishedChunkPayload | undefined, calledTools: boolean): FinishReason {
  const open = calledTools && last?.structuredOutput === undefined && !last?.refused;
  return open ? 'tool-calls' : gmiStepFinishReason(last);
}

function emptyUsage(): TokenUsage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}

/** Adds one TokenUsage to another; an optional counter is added only when present. */
function addTokenUsage(target: TokenUsage, add: TokenUsage): void {
  target.promptTokens += add.promptTokens;
  target.completionTokens += add.completionTokens;
  target.totalTokens += add.totalTokens;
  if (add.costUSD !== undefined) target.costUSD = (target.costUSD ?? 0) + add.costUSD;
  if (add.cacheReadTokens !== undefined) target.cacheReadTokens = (target.cacheReadTokens ?? 0) + add.cacheReadTokens;
  if (add.cacheCreationTokens !== undefined) target.cacheCreationTokens = (target.cacheCreationTokens ?? 0) + add.cacheCreationTokens;
  if (add.cacheCreationExtendedTokens !== undefined) {
    target.cacheCreationExtendedTokens = (target.cacheCreationExtendedTokens ?? 0) + add.cacheCreationExtendedTokens;
  }
  if (add.inclusiveInputTokens !== undefined) target.inclusiveInputTokens = (target.inclusiveInputTokens ?? 0) + add.inclusiveInputTokens;
}

/** The message a failed tool result carries. */
export function toolErrorMessage(result: ToolResultChunkPayload): string {
  const details = result.errorDetails as { message?: unknown } | undefined;
  return typeof details?.message === 'string' && details.message ? details.message : 'Tool failed.';
}

/** Options for a {@link GmiTurnFolder}. */
export interface GmiTurnFolderOptions {
  /**
   * Whether the turn opted into cache diagnostics (`cacheDiagnostics` on the
   * call). The provider message id is reported only then, as generateText and
   * streamText report it: it is the thread key for the next request's diagnostics.
   */
  cacheDiagnostics?: boolean;
  /** Called when the turn's failure is first recorded, with whether the GMI had reached its commit point. */
  onFailure?: (committed: boolean) => void;
}

/**
 * Accumulates one turn's chunks. `push` every chunk in order; read the result
 * once the turn has ended (or at any point for a partial view).
 */
export class GmiTurnFolder {
  constructor(private readonly options: GmiTurnFolderOptions = {}) {}

  private committed = false;
  /** The STEP_FINISHED payloads, in order. */
  readonly steps: StepFinishedChunkPayload[] = [];
  /** Every requested call in order, with its result once the TOOL_RESULT arrived. */
  private readonly calls: Array<{ call: ToolCallRequest; result?: ToolResultChunkPayload }> = [];
  private readonly overrides = new Map<number, string>();
  /** The steps an output guard stopped: no result reports their text. */
  private readonly withheld = new Set<number>();
  private readonly failed: GmiFailedAttempt[] = [];
  private readonly priorUsage = emptyUsage();
  private failure: GmiTurnError | undefined;
  /** The provider and model the turn's first model call was routed to, and who waits for them. */
  private firstRoute: { providerId: string; modelId: string } | undefined;
  private readonly routeListeners: Array<(route: { providerId: string; modelId: string }) => void> = [];
  /** How many calls had been requested when the latest step finished: the calls after it belong to the next step. */
  private callsBeforeLastStep = 0;
  /** Whether the latest finished step requested tools (the GMI then runs them and goes on, unless the step limit ran out). */
  private lastStepCalledTools = false;
  /** The recall capture of the turn's memory assembly, from the GMI's output that ended the turn. */
  private memoryRecall: MemoryRecallCapture | undefined;
  private memoryShown: MemoryShownItem[] | undefined;
  /** The history the turn's requests left out, from the GMI's output that ended the turn. */
  private historyOmitted: PromptHistoryOmission | undefined;
  /** What the turn's input guards decided, when the turn carried `guards`: their report, and the reply that took the turn's place. */
  private inputGuards: { report: TextGuardrailReport | undefined; replacement?: string } | undefined;
  /** The record of the turn's memory writes, once the turn handed its two sides to the memory provider. */
  private memoryWrite: Promise<MemoryWriteRecord> | undefined;
  /** The record of the writes a souled agent's mind started as its GMI ended the turn, from the GMI's output. */
  private mindMemoryWrite: Promise<MemoryWriteRecord> | undefined;
  /** The reply as the GMI wrote it, which its memory files: its output's text, before any hook replaced a step's. */
  private gmiReplyText = '';

  push(chunk: GMIOutputChunk): void {
    switch (chunk.type) {
      case GMIOutputChunkType.STEP_FINISHED:
        this.steps.push(chunk.content as StepFinishedChunkPayload);
        this.lastStepCalledTools = this.calls.length > this.callsBeforeLastStep;
        this.callsBeforeLastStep = this.calls.length;
        break;
      case GMIOutputChunkType.TOOL_CALL_REQUEST:
        for (const call of (chunk.content as ToolCallRequest[]) ?? []) this.calls.push({ call });
        break;
      case GMIOutputChunkType.TOOL_RESULT: {
        const result = chunk.content as ToolResultChunkPayload;
        // The latest unanswered call with this id: providers may reuse ids across steps.
        for (let i = this.calls.length - 1; i >= 0; i--) {
          if (this.calls[i].call.id === result.toolCallId && !this.calls[i].result) {
            this.calls[i].result = result;
            break;
          }
        }
        break;
      }
      case GMIOutputChunkType.USAGE_UPDATE: {
        const meta = chunk.metadata as { attemptFailed?: boolean; providerId?: string; modelId?: string } | undefined;
        if (meta?.attemptFailed) {
          const usage = emptyUsage();
          addModelUsage(usage, chunk.content);
          this.failed.push({ providerId: meta.providerId, modelId: meta.modelId, usage });
        }
        break;
      }
      case GMIOutputChunkType.ERROR: {
        const details = chunk.errorDetails as { code?: unknown; details?: unknown } | undefined;
        const first = this.failure === undefined;
        this.failure = {
          code: typeof details?.code === 'string' ? details.code : undefined,
          message: String(chunk.content),
          details: details?.details,
        };
        if (first) this.options.onFailure?.(this.committed);
        break;
      }
      default:
        break;
    }
  }

  /** Records the GMI's decision to run after-turn work. Later failures keep their own error. */
  markCommitted(): void {
    this.committed = true;
  }

  /** Starts a repair, keeping the earlier attempt's usage for the turn's accounting. */
  startRepair(): void {
    addTokenUsage(this.priorUsage, this.usage());
    this.steps.length = 0;
    this.calls.length = 0;
    this.failed.length = 0;
    this.overrides.clear();
    this.callsBeforeLastStep = 0;
    this.lastStepCalledTools = false;
  }

  /** Records recall, history and the reply from the GMI's output that ended the turn. */
  finish(output: GMIOutput | undefined): void {
    this.memoryRecall = output?.memoryRecall;
    this.memoryShown = output?.memoryShown;
    this.historyOmitted = output?.historyOmitted ? { ...output.historyOmitted } : undefined;
    this.mindMemoryWrite = output?.memoryWrite;
    this.gmiReplyText = output?.responseText ?? '';
  }

  /**
   * The record of the writes a souled agent's mind started as its GMI ended the turn (`GMIOutput.memoryWrite`);
   * undefined when the GMI's output carried none.
   */
  mindWrite(): Promise<MemoryWriteRecord> | undefined {
    return this.mindMemoryWrite;
  }

  /**
   * The reply as the GMI's output wrote it (`GMIOutput.responseText`), the text its memory was handed to file; '' before
   * the turn ended or when it had none. {@link text} is the reply as the session keeps it, an `onAfterGeneration`
   * hook's replacement included.
   */
  gmiReply(): string {
    return this.gmiReplyText;
  }

  /** The recall capture of the GMI's output that ended the turn; undefined before the turn ended, or when it carried none. */
  recall(): MemoryRecallCapture | undefined {
    return this.memoryRecall;
  }

  /** The items shown on a turn with text capture, when any reached the model. */
  shown(): MemoryShownItem[] | undefined {
    return this.memoryShown;
  }

  /** Records the promise of the turn's memory writes, when the turn hands its sides to the memory provider. */
  wrote(record: Promise<MemoryWriteRecord>): void {
    this.memoryWrite = record;
  }

  /**
   * The record of the turn's memory writes: the promise the turn recorded, which never rejects, or a record with no
   * entry for a turn that handed nothing to the memory provider (it failed, was stopped, or a guard replaced it).
   */
  written(): Promise<MemoryWriteRecord> {
    return this.memoryWrite ?? Promise.resolve(emptyMemoryWriteRecord());
  }

  /** The history the turn's requests left out, from the GMI's output that ended the turn; undefined when they left none out. */
  omittedHistory(): PromptHistoryOmission | undefined {
    return this.historyOmitted;
  }

  /**
   * Records what the turn's input guards decided: their report, which the result carries, and, when they replaced the
   * turn, the reply that takes its place with no model call.
   */
  guarded(report: TextGuardrailReport | undefined, replacement?: string): void {
    this.inputGuards = { report, ...(replacement !== undefined ? { replacement } : {}) };
  }

  /** Whether the turn carried `guards`, and the report they made. */
  guards(): { report: TextGuardrailReport | undefined } | undefined {
    return this.inputGuards ? { report: this.inputGuards.report } : undefined;
  }

  /** Marks the turn failed by a thrown error (the turn's generator itself threw). An ERROR chunk already seen wins. */
  fail(error: unknown): void {
    if (this.failure !== undefined) return;
    this.failure = {
      code: error instanceof GMIError ? String(error.code) : undefined,
      message: error instanceof Error ? error.message : String(error),
      details: error instanceof GMIError ? error.details : undefined,
    };
    this.options.onFailure?.(this.committed);
  }

  /**
   * Records a model call's route (its provider and model, once the hop is
   * resolved). The first one is the turn's route, as streamText reports it:
   * listeners hear it at once, before any chunk of the call arrives.
   */
  route(providerId: string, modelId: string): void {
    if (this.firstRoute) return;
    this.firstRoute = { providerId, modelId };
    for (const listener of this.routeListeners.splice(0)) listener(this.firstRoute);
  }

  /** The turn's first route, once it is known. */
  routed(): { providerId: string; modelId: string } | undefined {
    return this.firstRoute;
  }

  /** Calls `listener` with the turn's first route as soon as it is known (at once when it already is). */
  onRoute(listener: (route: { providerId: string; modelId: string }) => void): void {
    if (this.firstRoute) listener(this.firstRoute);
    else this.routeListeners.push(listener);
  }

  /** Replaces a step's text (`onAfterGeneration`), in the result and in what the session stores. */
  overrideStepText(stepIndex: number, text: string): void {
    this.overrides.set(stepIndex, text);
  }

  /**
   * Withholds a step an output guard stopped: its text (and a schema answer's JSON) is reported as empty from then
   * on, so a result resolved after the stop (a stream's `text`) carries none of it. The step still counts toward the
   * turn's usage.
   */
  withholdStep(stepIndex: number): void {
    this.withheld.add(stepIndex);
  }

  /**
   * A step's text as the result reports it: empty for a step an output guard stopped, else a schema answer as its
   * JSON string, else the hook's replacement, else the step's own text.
   */
  stepText(step: StepFinishedChunkPayload): string {
    if (this.withheld.has(step.stepIndex)) return '';
    if (step.structuredOutput !== undefined) return JSON.stringify(step.structuredOutput);
    return this.overrides.get(step.stepIndex) ?? step.text;
  }

  /** The latest step that produced text, streamText's rule; the input guards' replacement for a turn they replaced. */
  text(): string {
    for (let i = this.steps.length - 1; i >= 0; i--) {
      const t = this.stepText(this.steps[i]);
      if (t) return t;
    }
    return this.inputGuards?.replacement ?? '';
  }

  /**
   * The model's refusal message when the last step refused (possibly the empty string), else undefined: the
   * `refusal` that `generateText` and `streamText` report. Read from the step's `refused` flag.
   */
  refusal(): string | undefined {
    const last = this.steps.at(-1);
    return last?.refused === true ? last.refusal ?? '' : undefined;
  }

  /**
   * The text a result reports: a refused last step's own text (the hook's replacement, else the step's text, never
   * its lifted value, which is no answer), as generateText keeps only the text written beside the refusal in the
   * same reply; else {@link text}.
   */
  replyText(): string {
    const last = this.steps.at(-1);
    if (last?.refused === true) return this.withheld.has(last.stepIndex) ? '' : this.overrides.get(last.stepIndex) ?? last.text;
    return this.text();
  }

  /** Each step's usage in this attempt, plus its billed provider failures. */
  usage(): TokenUsage {
    const total = emptyUsage();
    for (const step of this.steps) addModelUsage(total, step.usage);
    for (const attempt of this.failed) addTokenUsage(total, attempt.usage);
    return total;
  }

  /** The whole turn's usage, including completed schema attempts. */
  totalUsage(): TokenUsage {
    const total = this.usage();
    addTokenUsage(total, this.priorUsage);
    return total;
  }

  /** The billed attempts that failed, in order. */
  failedAttempts(): GmiFailedAttempt[] {
    return this.failed.map((a) => ({ ...a, usage: { ...a.usage } }));
  }

  /** Every call the model requested, with its result or error. */
  toolCalls(): ToolCallRecord[] {
    return this.calls.map(({ call, result }) => {
      const record: ToolCallRecord = { name: call.name, args: call.arguments };
      if (result?.isError) record.error = toolErrorMessage(result);
      else if (result) record.result = result.result;
      return record;
    });
  }

  /** The last step's provider message id when the turn opted into cache diagnostics (null when the provider sent none); null otherwise. */
  providerMessageId(): string | null {
    return this.options.cacheDiagnostics ? this.steps.at(-1)?.providerMessageId ?? null : null;
  }

  /** The latest schema answer a step carried, if any. */
  structuredOutput(): unknown {
    for (let i = this.steps.length - 1; i >= 0; i--) {
      if (this.steps[i].structuredOutput !== undefined) return this.steps[i].structuredOutput;
    }
    return undefined;
  }

  error(): GmiTurnError | undefined {
    return this.failure;
  }

  /**
   * How the run ended, by streamText's rules: the last step's own reason when
   * that step requested no tools; when it did, the step limit ran out, and the
   * run ended as 'tool-calls', whatever text the step wrote beside them.
   *
   * @param options.ignoreFailure - Report the finished steps even when the turn
   *   failed: for a stream its consumer abandoned, whose turn ends with the
   *   abort that the abandonment caused.
   */
  finishReason(options: { ignoreFailure?: boolean } = {}): GenerateTextResult['finishReason'] {
    if (this.failure && !options.ignoreFailure) return 'error';
    return gmiTurnFinishReason(this.steps.at(-1), this.lastStepCalledTools);
  }

  /** The error the turn ended with, as a GMIError keeping the GMI's code. */
  toError(): GMIError | undefined {
    if (!this.failure) return undefined;
    return new GMIError(this.failure.message, this.failure.code ?? GMIErrorCode.GMI_PROCESSING_ERROR, this.failure.details);
  }

  /**
   * The turn as `generateText` reports a run: provider, model and response
   * metadata from the last step, the text, the refusal message when the last
   * step refused, the usage, the tool calls and the finish reason.
   *
   * @param transcriptDelta - The messages the turn added to the session store.
   */
  toGenerateTextResult(transcriptDelta?: SessionTranscriptMessage[]): GenerateTextResult {
    const last = this.steps.at(-1);
    const refusal = this.refusal();
    return {
      provider: last?.providerId ?? '',
      model: last?.modelId ?? '',
      ...(last?.responseModel ? { responseModel: last.responseModel } : {}),
      ...(last?.serviceTier ? { serviceTier: last.serviceTier } : {}),
      ...(this.options.cacheDiagnostics ? { providerMessageId: this.providerMessageId() } : {}),
      ...(last?.cacheDiagnostics !== undefined ? { cacheDiagnostics: last.cacheDiagnostics as GenerateTextResult['cacheDiagnostics'] } : {}),
      text: this.replyText(),
      ...(refusal !== undefined ? { refusal } : {}),
      usage: this.usage(),
      toolCalls: this.toolCalls(),
      finishReason: this.finishReason(),
      ...(transcriptDelta ? { transcriptDelta } : {}),
      ...(this.memoryRecall ? { memoryRecall: this.memoryRecall } : {}),
      ...(this.memoryShown ? { memoryShown: this.memoryShown } : {}),
      ...(this.historyOmitted ? { historyOmitted: this.historyOmitted } : {}),
      ...(this.inputGuards ? { guardReport: this.inputGuards.report } : {}),
    };
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Options for {@link streamFromGmiTurn}. */
export interface GmiStreamOptions {
  /**
   * A folder the turn already pushes every chunk into (the session's, which
   * carries the `onAfterGeneration` replacements). Without one, the stream
   * folds the chunks itself.
   */
  folder?: GmiTurnFolder;
  /**
   * Stops the turn. Called once when the consumer stops reading `textStream` or
   * `fullStream` before the turn ended. Returns false when the caller stopped it first.
   */
  stop?: () => boolean | void;
  /**
   * The error the stream's `error` part carries in place of the turn's when the
   * caller's signal stopped the turn (its reason); undefined to keep the turn's
   * error. Read when the part is made, so the caller decides the stop when the
   * turn's failure is recorded (`GmiTurnFolderOptions.onFailure`).
   */
  stoppedBy?: () => Error | undefined;
  /** True when the turn carries `guards`: the result then has `guardReport`, which resolves when the turn ends. */
  guarded?: boolean;
  /** True when the host opted in to the stream result's `memoryShown` promise. */
  captureMemoryText?: boolean;
  /**
   * True for a session turn whose memory provider observes it: the result then has `memoryWrite`, which settles once
   * the turn has ended and its memory writes have.
   */
  observed?: boolean;
}

/**
 * A `StreamTextResult` over a GMI turn. The turn is drained eagerly, so every
 * promise settles whether the caller iterates, stops iterating early, or never
 * iterates; `textStream` and `fullStream` replay what arrived and wait for more.
 * A caller that stops iterating either one before the turn ended stops the turn
 * through `options.stop`; the promises then settle once the turn has ended, with
 * the text delivered so far and, as streamText reports an abandoned stream, the
 * finish reason of the latest finished step.
 *
 * `textStream` yields every TEXT_DELTA as it arrives. `fullStream` maps
 * TEXT_DELTA to `text`, TOOL_CALL_REQUEST to `tool-call`, TOOL_RESULT to
 * `tool-result` and ERROR (or a thrown error) to a final `error` part, whose
 * error is `options.stoppedBy`'s when it gives one. `text`
 * is the latest step's text (a refused last step's own text); after an error it is the text the failed step
 * delivered, as streamText resolves it. `refusal` is the refused last step's message, undefined when the last step
 * did not refuse or the turn ended on an error. `memoryRecall` is the recall capture of
 * the GMI's output that ended the turn (`GmiTurnFolder.finish`), undefined when
 * the turn stopped before it returned one; `historyOmitted` is that output's
 * report of the history the turn's requests left out, undefined likewise or
 * when they left none out. With `options.observed`, `memoryWrite` is the
 * record of the turn's memory writes (`GmiTurnFolder.written`), which settles
 * after the turn has ended and the writes have, with no entry for a turn that
 * failed or was stopped.
 *
 * @param turn - The turn's chunks.
 * @param options - A caller-owned folder; see {@link GmiStreamOptions}.
 */
export function streamFromGmiTurn(turn: AsyncIterable<GMIOutputChunk>, options: GmiStreamOptions = {}): StreamTextResult {
  const folder = options.folder ?? new GmiTurnFolder();
  const foldHere = !options.folder;
  const texts: string[] = [];
  const parts: StreamPart[] = [];
  let done = false;
  // A consumer that stops reading stops the turn. The abort that follows ends the
  // turn with an error that consumer does not get, and one that reads the other
  // stream does; an error that arrived before the consumer stopped is the turn's own.
  let abandoned = false;
  let waiters: Array<() => void> = [];
  const wake = (): void => {
    const pending = waiters;
    waiters = [];
    pending.forEach((w) => w());
  };
  const p = {
    text: deferred<string>(),
    refusal: deferred<string | undefined>(),
    usage: deferred<TokenUsage>(),
    toolCalls: deferred<ToolCallRecord[]>(),
    provider: deferred<string>(),
    model: deferred<string>(),
    finishReason: deferred<GenerateTextResult['finishReason']>(),
    responseModel: deferred<string | undefined>(),
    serviceTier: deferred<string | undefined>(),
    cacheDiagnostics: deferred<Awaited<StreamTextResult['cacheDiagnostics']>>(),
    providerMessageId: deferred<string | null>(),
    memoryRecall: deferred<MemoryRecallCapture | undefined>(),
    memoryShown: options.captureMemoryText ? deferred<MemoryShownItem[]>() : undefined,
    historyOmitted: deferred<PromptHistoryOmission | undefined>(),
    guardReport: deferred<TextGuardrailReport | undefined>(),
    memoryWrite: deferred<MemoryWriteRecord>(),
  };
  // Provider and model resolve once the turn's model call is routed, as streamText's do.
  folder.onRoute(({ providerId, modelId }) => {
    p.provider.resolve(providerId);
    p.model.resolve(modelId);
  });

  void (async () => {
    // The text the step in progress has delivered; reset at each step boundary.
    let stepDelivered = '';
    try {
      for await (const chunk of turn) {
        if (foldHere) folder.push(chunk);
        switch (chunk.type) {
          case GMIOutputChunkType.TEXT_DELTA: {
            const text = String(chunk.content ?? '');
            stepDelivered += text;
            texts.push(text);
            parts.push({ type: 'text', text });
            break;
          }
          case GMIOutputChunkType.STEP_FINISHED:
            stepDelivered = '';
            break;
          case GMIOutputChunkType.TOOL_CALL_REQUEST:
            for (const call of (chunk.content as ToolCallRequest[]) ?? []) parts.push({ type: 'tool-call', toolName: call.name, args: call.arguments });
            break;
          case GMIOutputChunkType.TOOL_RESULT: {
            const r = chunk.content as ToolResultChunkPayload;
            parts.push({ type: 'tool-result', toolName: r.name, result: r.isError ? { error: toolErrorMessage(r) } : r.result });
            break;
          }
          case GMIOutputChunkType.ERROR:
            parts.push({ type: 'error', error: options.stoppedBy?.() ?? folder.toError() ?? new Error(String(chunk.content)) });
            break;
          default:
            break;
        }
        wake();
      }
    } catch (error) {
      folder.fail(error);
      parts.push({ type: 'error', error: options.stoppedBy?.() ?? (error instanceof Error ? error : new Error(String(error))) });
    } finally {
      const last = folder.steps.at(-1);
      p.text.resolve(folder.error() && stepDelivered ? stepDelivered : folder.replyText());
      // As streamText's: the last step's refusal message, undefined when the turn ended on an error.
      p.refusal.resolve(folder.error() ? undefined : folder.refusal());
      p.usage.resolve(folder.usage());
      p.toolCalls.resolve(folder.toolCalls());
      // Already resolved when the turn was routed; '' when it failed before routing.
      p.provider.resolve(folder.routed()?.providerId ?? last?.providerId ?? '');
      p.model.resolve(folder.routed()?.modelId ?? last?.modelId ?? '');
      p.finishReason.resolve(folder.finishReason({ ignoreFailure: abandoned }));
      p.responseModel.resolve(last?.responseModel);
      p.serviceTier.resolve(last?.serviceTier);
      p.cacheDiagnostics.resolve((last?.cacheDiagnostics as Awaited<StreamTextResult['cacheDiagnostics']> | undefined) ?? null);
      p.providerMessageId.resolve(folder.providerMessageId());
      // The GMI's output reaches the folder when its generator returns, before the turn's chunks end.
      p.memoryRecall.resolve(folder.recall());
      p.memoryShown?.resolve(folder.shown() ?? []);
      p.historyOmitted.resolve(folder.omittedHistory());
      p.guardReport.resolve(folder.guards()?.report);
      // The turn handed its sides to the memory provider before its chunks ended; the record settles when they do.
      p.memoryWrite.resolve(folder.written());
      done = true;
      wake();
    }
  })();

  function replay<T>(buffer: T[]): AsyncIterable<T> {
    return {
      [Symbol.asyncIterator]() {
        let i = 0;
        let closed = false;
        const close = () => {
          if (closed) return;
          closed = true;
          // When the caller aborted first, let the outstanding read get its error.
          if (!done && !abandoned && !folder.error()) abandoned = options.stop?.() !== false;
          if (abandoned) wake();
        };
        return {
          async next(): Promise<IteratorResult<T>> {
            if (closed) return { value: undefined, done: true };
            for (;;) {
              if (i < buffer.length) return { value: buffer[i++], done: false };
              if (done) break;
              await new Promise<void>((resolve) => waiters.push(resolve));
              if (closed && abandoned) break;
            }
            return { value: undefined, done: true };
          },
          async return(): Promise<IteratorResult<T>> {
            close();
            return { value: undefined, done: true };
          },
          async throw(error?: unknown): Promise<IteratorResult<T>> {
            close();
            throw error;
          },
        };
      },
    };
  }

  const result: StreamTextResult = {
    textStream: replay(texts),
    fullStream: replay(parts),
    text: p.text.promise,
    refusal: p.refusal.promise,
    usage: p.usage.promise,
    toolCalls: p.toolCalls.promise,
    provider: p.provider.promise,
    model: p.model.promise,
    finishReason: p.finishReason.promise,
    responseModel: p.responseModel.promise,
    serviceTier: p.serviceTier.promise,
    cacheDiagnostics: p.cacheDiagnostics.promise,
    providerMessageId: p.providerMessageId.promise,
    memoryRecall: p.memoryRecall.promise,
    ...(p.memoryShown ? { memoryShown: p.memoryShown.promise } : {}),
    historyOmitted: p.historyOmitted.promise,
    ...(options.guarded ? { guardReport: p.guardReport.promise } : {}),
    ...(options.observed ? { memoryWrite: p.memoryWrite.promise } : {}),
  };
  return Object.defineProperty(result, GMI_STREAM, { value: true });
}
