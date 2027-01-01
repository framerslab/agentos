/**
 * @module api/runtime/runToolCall
 *
 * One tool call of the native loops of `generateText()` and `streamText()`: from the call the model made to what it is
 * told back. Both loops run their calls here, so a tool that works, fails, is refused or does not exist reads the same
 * to the model whichever function made the call. `__tests__/call-loop-contract.test.ts` compares the two.
 */
import { randomUUID } from 'node:crypto';

import { executeWithinLimit } from '../../core/tools/executeWithinLimit.js';
import type { ITool, ToolExecutionContext } from '../../core/tools/ITool.js';
import { createContentSafeConsole } from '../../core/logging/contentSafeConsole.js';
import type { GenerateTextOptions, ToolCallRecord } from '../generateText.js';
import { APPROVAL_GRANTED, askApprovalGate } from './approval-gate.js';
import type { SpendBudget } from './spendBudget.js';
import { markHookStop } from './callerStop.js';
import { isCallMask } from './pool/redact.js';

/** The function a call runs in. A tool reads it in its context, and a log line names it. */
export type ToolCallSource = 'generateText' | 'streamText';

const consoleOf = {
  generateText: createContentSafeConsole('generate_text'),
  streamText: createContentSafeConsole('stream_text'),
} as const satisfies Record<ToolCallSource, unknown>;

/** How a call's mask (an agency seat's) leaves what a tool returned. Without a mask each hands back what it is given. */
export interface ToolTextMask {
  /** A tool's error text: one redacted string for the record, the stream part and the turn alike. */
  error(text: string): string;
  /**
   * The turn of a tool that succeeded. Under an agency's mask the listed values alone are replaced, so a URL the tool
   * returns keeps its query and its credentials as the tool gave them; a bare mask is applied as it is.
   */
  output(text: string): string;
  /**
   * A tool's output as a value, before it is serialized. Under an agency's mask each string, and each number whose
   * digits hold a listed value, is replaced, so a secret JSON escaping would change (one with a quote or a backslash) is
   * masked whole, and the record and the stream part hold the masked output. A bare mask reads text only.
   */
  value(output: unknown): unknown;
}

/** The mask of a call, from its `__maskError`. */
export function toolTextMask(mask: GenerateTextOptions['__maskError']): ToolTextMask {
  const error = (text: string): string => {
    const masked = mask?.(text);
    return typeof masked === 'string' ? masked : text;
  };
  return {
    error,
    output: (text) => (isCallMask(mask) ? mask.text(text) : error(text)),
    value: (output) => (isCallMask(mask) ? mask.strings(output, true) : output),
  };
}

/** The context a tool runs with. */
function toolContext(
  source: ToolCallSource,
  runId: string,
  step: number,
  callId: string | undefined,
  callerUser: GenerateTextOptions['_callerUser'],
  budget?: SpendBudget,
): ToolExecutionContext {
  const providerUserId = callerUser?.providerUserId;
  return {
    gmiId: `${source}:${runId}`,
    personaId: `${source}:persona`,
    userContext: {
      // The session's user when an agent made the call; a direct call has none, and tools read `system` as no user.
      userId: callerUser?.userId ?? 'system',
      ...(callerUser ? { memorySubject: callerUser.subject } : {}),
      source,
    },
    correlationId: callId ?? `${source}:tool:${step + 1}:${randomUUID()}`,
    sessionData: { sessionId: callerUser?.sessionId ?? `${source}:${runId}`, source, stepIndex: step },
    ...(budget || providerUserId !== undefined ? {
      callerTurn: { ...(budget && { budget }), ...(providerUserId !== undefined && { providerUserId }) },
    } : {}),
  };
}

/**
 * A tool turn's JSON: the output's, else `absent`'s, for an output that is absent or that JSON leaves out (a function, a
 * symbol, a toJSON that returns nothing). A tool that succeeded with such an output is sent as one that returned
 * nothing, never as a failure. When the mask made a copy of the output, `returned` (the output as the tool gave it) is
 * written first: the copy reads a getter that throws as undefined, so an output no serializer can write fails the tool
 * here as it does without a mask.
 */
function turnJson(output: unknown, absent: unknown, returned: unknown): string {
  if (returned !== output && returned != null) JSON.stringify(returned);
  return (output == null ? undefined : (JSON.stringify(output) as string | undefined)) ?? (JSON.stringify(absent) as string | undefined) ?? '""';
}

/** A masked turn as the request carries it: the JSON it still is, else (a replacement inside what a class wrote through toJSON) the masked text as a JSON string. */
function asJson(masked: string, turn: string): string {
  if (masked === turn) return masked;
  try {
    JSON.parse(masked);
    return masked;
  } catch {
    return JSON.stringify(masked);
  }
}

/** A tool call to run, and the call it belongs to. */
export interface ToolCallRun {
  /** The tool call as the provider's answer holds it. */
  toolCall: unknown;
  /** Its place among the calls of its step. */
  index: number;
  /** The step's index in the whole call. */
  step: number;
  /** The tools of the step, by name. */
  tools: ReadonlyMap<string, ITool>;
  source: ToolCallSource;
  /** The id of the call's tool run: tools see one session across its steps and its fallback legs. */
  runId: string;
  /** The options of the call: its guards, hook, approval gate, signal and user. */
  opts: GenerateTextOptions;
  /** The same instance that checked the model call. */
  budget?: SpendBudget;
  mask: ToolTextMask;
  /** Called with the tool's name right before it runs: from then on the call has had its side effects. */
  onExecute?: (toolName: string) => void;
}

/** What became of a tool call. */
export interface ToolCallOutcome {
  /** The entry of the result's `toolCalls`. */
  record: ToolCallRecord;
  /** What the model's next step reads. */
  message: { role: 'tool'; tool_call_id: string; content: string };
  /** What a stream shows as the call's result. */
  result: unknown;
}

/** A call the guards let through, shown before it runs. */
export interface ToolCallShown {
  type: 'tool-call';
  toolName: string;
  args: unknown;
}

/**
 * Runs one tool call, and yields it once the guards have let it through, so a stream can show it before it runs.
 *
 * The order is: the arguments are parsed; the guards judge them as the model sent them; a tool that does not exist ends
 * the call, with nobody asked about it; `onBeforeToolExecution` may skip the call or change its arguments; the approval
 * gate is asked about the arguments the hook left; the tool runs. Every way out answers the model with JSON. A call that
 * failed says `{"error": ...}`, so it never reads as a tool that returned nothing; a tool that fails with an output of its
 * own (a refusal's details) is told by that output, and the record holds the error.
 *
 * @throws What the caller stops the call with: its signal's reason, or a hook's error under `hookErrors: 'throw'`.
 */
export async function* runToolCall(run: ToolCallRun): AsyncGenerator<ToolCallShown, ToolCallOutcome, undefined> {
  const { index, step, tools, source, opts, mask } = run;
  const call = run.toolCall as { id?: string; name?: string; function?: { name?: string; arguments?: unknown } };
  const name = call.function?.name ?? call.name ?? '';
  const id = call.id ?? '';
  const written = call.function?.arguments ?? '{}';
  const record: ToolCallRecord = { name, args: written };
  const outcome = (content: string, result: unknown): ToolCallOutcome => ({ record, message: { role: 'tool', tool_call_id: id, content }, result });
  const answer = (told: Record<string, unknown>): ToolCallOutcome => outcome(JSON.stringify(told), told);
  const failed = (error: string): ToolCallOutcome => {
    // A failure with no reason, or a blank one, still reads as a failure.
    record.error = error.trim() ? error : 'Tool execution failed.';
    return answer({ error: record.error });
  };

  let args: unknown;
  try {
    args = typeof written === 'string' ? JSON.parse(written) : written;
  } catch {
    return failed(`Tool "${name}" arguments were not valid JSON.`);
  }
  record.args = args;

  const tool = tools.get(name);
  if (opts.__guardRun) {
    const refusal = await opts.__guardRun.judgeToolCall({ name, args, step, index, registered: tool !== undefined });
    // The caller stopped while the guards were judging: no hook and no tool runs.
    opts.abortSignal?.throwIfAborted();
    if (refusal) {
      // A refused call is shown by its result alone, as a call with bad arguments is.
      record.error = refusal.error;
      return outcome(JSON.stringify(refusal.result), refusal.result);
    }
  }
  yield { type: 'tool-call', toolName: name, args };

  if (!tool) return failed(`Tool "${name}" not found.`);

  if (opts.onBeforeToolExecution) {
    try {
      const hooked = await opts.onBeforeToolExecution({ name, args: args as Record<string, unknown>, id, step });
      if (hooked === null) {
        record.error = 'Skipped by onBeforeToolExecution hook';
        return answer({ skipped: true });
      }
      args = hooked.args;
    } catch (hookErr) {
      if (opts.hookErrors === 'throw') throw markHookStop(hookErr);
      consoleOf[source].warn('[agentos] onBeforeToolExecution hook error:', hookErr);
    }
  }

  // The approval of an agency (`hitl.approvals.beforeTool`). Anything but the exact approval skips the tool.
  if (opts.__approvalGate) {
    const verdict = await askApprovalGate(opts.__approvalGate, { name, args: (args ?? {}) as Record<string, unknown>, id, step });
    if (verdict !== APPROVAL_GRANTED) {
      record.error = `Skipped: ${verdict.reason}`;
      return answer({ skipped: true, reason: verdict.reason });
    }
  }

  // The call was stopped while its hook or its approval was waited for: the tool does not start.
  opts.abortSignal?.throwIfAborted();
  try {
    run.onExecute?.(name);
    const returned = await executeWithinLimit(tool, args, toolContext(source, run.runId, step, id || undefined, opts._callerUser, run.budget), name);
    // One masked output serves the record, the stream part and the turn, so the next request carries no credential of the
    // call. The output is masked as a value before it is serialized, then the whole turn as text: a success by the listed
    // values alone, a failure by the error mask, URL patterns included. An output no serializer can write fails here,
    // masked or not.
    const error = typeof returned.error === 'string' ? mask.error(returned.error) : returned.error;
    const output = mask.value(returned.output);
    record.error = returned.success ? undefined : (error || 'Tool execution failed.');
    let turn: string;
    try {
      turn = turnJson(output, returned.success ? (error ?? '') : { error: record.error }, returned.output);
    } catch (unwritable) {
      // A tool that failed is told by its own reason, not by what is wrong with its output.
      if (record.error !== undefined) return failed(record.error);
      throw unwritable;
    }
    const sent = asJson(returned.success ? mask.output(turn) : mask.error(turn), turn);
    const told = sent === turn ? output : JSON.parse(sent);
    // The record holds the output as it was told, never one that could not be written.
    record.result = output == null ? output : told;
    return outcome(sent, told ?? { error: record.error ?? error });
  } catch (err) {
    return failed(mask.error((err as { message?: string } | undefined)?.message ?? String(err)));
  }
}

/** What became of a tool call, for a caller with nobody to show it to while it runs. */
export async function toolCallOutcome(run: ToolCallRun): Promise<ToolCallOutcome> {
  const running = runToolCall(run);
  for (;;) {
    const next = await running.next();
    if (next.done) return next.value;
  }
}
