import { randomUUID } from 'node:crypto';

import type { ITool } from '../../../core/tools/ITool';
import type { GenerateTextOptions, ToolCallRecord } from '../../generateText.js';
import { toolCallOutcome, toolTextMask, type ToolCallOutcome, type ToolCallSource, type ToolTextMask } from '../runToolCall.js';
import { renderToolSystemBlock } from './renderer';
import { parseToolCalls } from './parser';

export interface EmulatedLoopMessage { role: string; content: string; }

/**
 * One parsed call, as the native tool loops record it: `args` are the arguments the model sent, before
 * `onBeforeToolExecution`, so a value a hook adds (a credential) never lands in the result.
 */
export type EmulatedToolCallRecord = ToolCallRecord;

/** The call the loop's tools run for: what the native loops hand `runToolCall()`. */
export interface EmulatedLoopCall {
  /** The function the loop runs in; a tool reads it in its context. */
  source: ToolCallSource;
  /** The id of the call's tool run: tools see one session across its steps. */
  runId: string;
  /** The options of the call: its guards, hook, approval gate, signal and user. */
  opts: GenerateTextOptions;
  /** The call's mask (an agency seat's), for what a tool returns. */
  mask: ToolTextMask;
  /** The steps the call ran before this loop (a continuation's shim starts after the rounds before it). */
  stepOffset?: number;
  /** Called with the tool's name right before a parsed call runs it, for example to refuse a failover that would run it again. */
  onExecute?: (toolName: string) => void;
}

export interface RunEmulatedToolLoopOptions {
  tools: ITool[];
  /**
   * Reads the tool table again before each later round. A table whose names
   * changed since the last read (a hierarchical manager's `spawn_specialist`
   * adds `delegate_to_<role>`) is rendered into the tool block again and its
   * tools run; one whose names are unchanged keeps the tools of the last read.
   */
  currentTools?: () => ITool[];
  messages: EmulatedLoopMessage[];
  /**
   * Buffered model call. Returns the full assistant text + usage, the
   * provider's finish reason, and the model's refusal message when the reply
   * holds one.
   */
  callModel: (messages: EmulatedLoopMessage[]) => Promise<{ text: string; usage?: { totalTokens?: number }; finishReason?: string | null; refusal?: string }>;
  maxRoundtrips: number;
  /**
   * The call the tools run for. Each parsed call goes through `runToolCall()`, as a native one does: the guards, a
   * tool that does not exist, `onBeforeToolExecution`, the approval gate, the tool with its execution context, the
   * mask. Left out, the tools run for a call with no options.
   */
  call?: EmulatedLoopCall;
}

/**
 * A call's `<tool_response>` block: its output, or the error its record holds, with a guard's reason code when the
 * guards refused it. The whole block then passes the call's mask, a successful output included: a tool that returns a
 * credential of the call would otherwise send it to the provider. A success takes the output mask (the listed values
 * alone), a failure the error mask.
 */
function toolResponse({ record, result, message }: ToolCallOutcome, mask: ToolTextMask): string {
  if (record.error === undefined) {
    // The output was written as JSON once, inside the call, where one that cannot be written fails the tool alone.
    const output = record.result == null ? 'null' : message.content;
    return mask.output(`<tool_response>{"name":${JSON.stringify(record.name)},"output":${output}}</tool_response>`);
  }
  const code = record.result === undefined ? (result as { reasonCode?: unknown } | null | undefined)?.reasonCode : undefined;
  const error = typeof code === 'string' && code ? `${record.error} Code: ${code}.` : record.error;
  return mask.error(`<tool_response>${JSON.stringify({ name: record.name, error })}</tool_response>`);
}

export interface EmulatedToolLoopResult {
  text: string;
  toolCalls: EmulatedToolCallRecord[];
  finishReason: 'stop' | 'tool-calls';
  /**
   * Set when the output cap cut off the reply that ended the loop (the
   * provider's finish reason `length`), a refused one included. `finishReason`
   * is `stop` then, and the caller reports the cut.
   */
  cut?: true;
  /**
   * The model's refusal message when the reply that ended the loop held one
   * (an empty one included), or the piece of it the output cap cut off.
   */
  refusal?: string;
  totalTokens: number;
}

/**
 * Buffered prompt-based tool loop. Renders the tool system block, then on each
 * roundtrip calls the model (buffered), parses <tool_call> blocks, executes the
 * matched tools, appends <tool_response> blocks, and repeats until the model
 * replies with no tool calls or maxRoundtrips is hit. The calls of one turn run
 * side by side, each with an id of its own, and are recorded in the order the
 * model wrote them. A reply that holds the
 * model's refusal message ends the loop with the message in `refusal`, and the
 * tool calls beside it, if any, are not run. A reply the output cap cut off
 * and that calls no tool ends it with `cut` set.
 */
export async function runEmulatedToolLoop(
  opts: RunEmulatedToolLoopOptions
): Promise<EmulatedToolLoopResult> {
  let tools = opts.tools;
  let toolMap = new Map(tools.map((t) => [t.name, t]));
  const messages: EmulatedLoopMessage[] = [
    { role: 'system', content: renderToolSystemBlock(tools) },
    ...opts.messages,
  ];
  const toolCalls: EmulatedToolCallRecord[] = [];
  let totalTokens = 0;
  const call: EmulatedLoopCall = opts.call ?? { source: 'generateText', runId: randomUUID(), opts: {} as GenerateTextOptions, mask: toolTextMask(undefined) };

  for (let step = 0; step < opts.maxRoundtrips; step++) {
    // A tool the last round added (a spawned specialist's delegate tool) is
    // listed in this round's tool block and runs when the model calls it.
    if (step > 0 && opts.currentTools) {
      const current = opts.currentTools();
      if (current.length !== tools.length || current.some((t, i) => t.name !== tools[i].name)) {
        tools = current;
        toolMap = new Map(current.map((t) => [t.name, t]));
        messages[0] = { role: 'system', content: renderToolSystemBlock(current) };
      }
    }
    const { text, usage, finishReason: modelFinish, refusal: modelRefusal } = await opts.callModel(messages);
    totalTokens += usage?.totalTokens ?? 0;
    const { calls, cleanedText, parseErrors } = parseToolCalls(text);
    const cut = modelFinish === 'length' ? { cut: true as const } : {};

    // The model declined: the loop ends on its refusal, and no call it wrote beside it runs.
    if (modelRefusal !== undefined) {
      return { text: cleanedText, toolCalls, finishReason: 'stop', ...cut, refusal: modelRefusal, totalTokens };
    }
    if (calls.length === 0 && parseErrors.length === 0) {
      return { text: cleanedText, toolCalls, finishReason: 'stop', ...cut, totalTokens };
    }

    messages.push({ role: 'assistant', content: text });

    const responses: string[] = [];
    for (const pe of parseErrors) {
      responses.push(`<tool_response>${JSON.stringify({ error: pe.message })}</tool_response>`);
    }
    // Execute all calls in the turn (batch / parallel within the turn).
    const runStep = (call.stepOffset ?? 0) + step;
    const outcomes = await Promise.all(
      calls.map((parsed, index) =>
        toolCallOutcome({
          toolCall: { id: `call_${randomUUID()}`, type: 'function', function: { name: parsed.name, arguments: parsed.arguments } },
          index,
          step: runStep,
          tools: toolMap,
          source: call.source,
          runId: call.runId,
          opts: call.opts,
          mask: call.mask,
          onExecute: call.onExecute,
        }),
      ),
    );
    toolCalls.push(...outcomes.map((outcome) => outcome.record));
    const results = outcomes.map((outcome) => toolResponse(outcome, call.mask));
    messages.push({ role: 'user', content: [...responses, ...results].join('\n') });
  }

  // Cap hit — best-effort: re-parse the last assistant turn's cleaned text.
  const last = [...messages].reverse().find((m) => m.role === 'assistant');
  const cleaned = last ? parseToolCalls(last.content).cleanedText : '';
  return { text: cleaned, toolCalls, finishReason: 'tool-calls', totalTokens };
}
