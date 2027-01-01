/** Shared execution and recording for agency seats. */
import { awaitWithAbort, type FallbackSignal } from '../generateText.js';
import type { SavedPass } from '../savedRun.js';
import { agencyStreams, createBufferedAsyncReplay, GMI_STREAM } from '../streamBuffer.js';
import type {
  AgencyOptions,
  AgencyStreamPart,
  Agent,
  AgentCallRecord,
  BaseAgentConfig,
  CompiledStrategyStreamResult,
} from '../types.js';
import {
  addUsage,
  buildAgentCallUsage,
  callRecordExtras,
  checkBeforeAgentInput,
  nestedRunUnanswered,
  nestedStreamUnanswered,
  resolveAgent,
} from './shared.js';

/** The calls and usage a run gathers from its seats. @internal */
export interface SeatLedger {
  agentCalls: AgentCallRecord[];
  usage: AgentCallRecord['usage'];
}

/** Copy any saved records and start counting this pass's usage at zero. @internal */
export function newLedger(saved: readonly AgentCallRecord[] = []): SeatLedger {
  return { agentCalls: [...saved], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } };
}

/** A seat and the input, options and stopping rules for this call. @internal */
export interface SeatCall {
  /** Omit the name for a manager or synthesizer. Only its usage counts. */
  name?: string;
  agent: BaseAgentConfig | Agent;
  input: string;
  /** Check each source text separately after approval. */
  parts?: readonly string[];
  /** A panel checks its deadline and breaker before building the agent. */
  opts?: Record<string, unknown> | ((input: string) => Record<string, unknown> | undefined);
  /** Called after a successful build, immediately before the whole call. */
  calling?: (input: string) => void;
  signal?: AbortSignal;
  pass?: SavedPass;
  /** Where to resume after saving this call. */
  next?: string | null;
  /** A thrown call ends a graph stream. */
  endsOnThrow?: boolean;
  maskText?: (text: string) => string;
  maskError?: (error: unknown) => unknown;
  /** The panel records a missing result or an unanswered nested run as empty. */
  unansweredIsEmpty?: boolean;
}

/** What the strategy needs to choose the next input and the run's result. @internal */
export interface SeatOutcome {
  status: 'ran' | 'refused' | 'unanswered';
  input: string;
  /** All the text heard from the seat. */
  text: string;
  /** The final answer, which can differ from the text streamed across multiple steps. */
  answer: string;
  result: Record<string, unknown>;
  reason?: string;
  /** A tool approval failed during this call in a saved run. */
  ended?: boolean;
}

/** An approver sees the calls completed when the seat asked to run. */
async function approve(ledger: SeatLedger, agencyConfig: AgencyOptions, seat: SeatCall): Promise<string | SeatOutcome> {
  const { name, input, parts, pass } = seat;
  (seat.signal ?? pass?.signal)?.throwIfAborted();
  if (name === undefined) return input;
  const gate = await checkBeforeAgentInput(name, input, [...ledger.agentCalls], agencyConfig, parts, pass);
  if (gate.decision && !gate.decision.approved) {
    return { status: 'refused', input: gate.input, text: '', answer: '', result: {}, reason: gate.decision.reason };
  }
  return gate.input;
}

function build(agencyConfig: AgencyOptions, seat: SeatCall, input: string) {
  (seat.signal ?? seat.pass?.signal)?.throwIfAborted();
  const opts = typeof seat.opts === 'function' ? seat.opts(input) : seat.opts;
  return { agent: resolveAgent(seat.agent, agencyConfig), opts };
}

/** A seat without a text stream uses the same whole call. */
async function callAgent(
  agent: Agent,
  seat: SeatCall,
  input: string,
  opts?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let result: unknown;
  try {
    result = await agent.generate(input, opts);
  } catch (error) {
    throw seat.maskError ? seat.maskError(error) : error;
  }
  if (!result || typeof result !== 'object') {
    if (seat.unansweredIsEmpty) return {};
    throw new TypeError(`agency(): seat "${seat.name ?? 'agency'}" returned no result object`);
  }
  return result as Record<string, unknown>;
}

/** Record and bill the seat before saving it or building another seat's input. */
async function keep(
  ledger: SeatLedger,
  seat: SeatCall,
  input: string,
  raw: string,
  result: Record<string, unknown>,
  durationMs: number,
  answer?: string,
): Promise<SeatOutcome> {
  const text = seat.maskText ? seat.maskText(raw) : raw;
  const usage = result.usage as Partial<AgentCallRecord['usage']> | undefined;
  addUsage(ledger.usage, usage);
  const outcome: SeatOutcome = { status: 'ran', input, text, answer: answer ?? text, result };
  if (seat.name === undefined) return outcome;
  const record: AgentCallRecord = {
    agent: seat.name,
    input,
    output: text,
    toolCalls: (result.toolCalls as AgentCallRecord['toolCalls']) ?? [],
    usage: buildAgentCallUsage(usage),
    durationMs,
    ...callRecordExtras(result),
  };
  ledger.agentCalls.push(record);
  if (seat.pass) outcome.ended = !await seat.pass.save(record, seat.next ?? null);
  return outcome;
}

/** Run one seat to completion, skipping a nested run nobody answered. @internal */
export async function runSeat(ledger: SeatLedger, agencyConfig: AgencyOptions, seat: SeatCall): Promise<SeatOutcome> {
  const input = await approve(ledger, agencyConfig, seat);
  if (typeof input !== 'string') return input;
  const { agent, opts } = build(agencyConfig, seat, input);
  seat.calling?.(input);
  const start = Date.now();
  const result = await callAgent(agent, seat, input, opts);
  const durationMs = Date.now() - start;
  if (seat.name !== undefined && !seat.unansweredIsEmpty && nestedRunUnanswered(result)) {
    return { status: 'unanswered', input, text: '', answer: '', result };
  }
  return keep(ledger, seat, input, (result.text as string) ?? '', result, durationMs);
}

/** A rejected member can end a seat even while its iterator is waiting for another chunk. */
async function* interruptible<T>(source: AsyncIterable<T>, signal: AbortSignal): AsyncGenerator<T> {
  const iterator = source[Symbol.asyncIterator]();
  let done = false;
  try {
    while (!done) {
      signal.throwIfAborted();
      const part = await awaitWithAbort(Promise.resolve(iterator.next()), signal);
      if (part.done) done = true;
      else yield part.value;
    }
  } finally {
    // A custom iterator can queue return behind a next that will never settle.
    if (!done) void Promise.resolve().then(() => iterator.return?.()).catch(() => undefined);
  }
}

/** Stream one seat's parts and return its outcome to the strategy. @internal */
export async function* streamSeat(
  ledger: SeatLedger,
  agencyConfig: AgencyOptions,
  seat: SeatCall & { name: string },
): AsyncGenerator<AgencyStreamPart, SeatOutcome> {
  const input = await approve(ledger, agencyConfig, seat);
  if (typeof input !== 'string') return input;
  const { name, pass } = seat;
  const agentStart = Date.now();
  yield { type: 'agent-start', agent: name, input };

  let built = false;
  let agentText = '';
  let answer: string | undefined;
  let seatError: Error | undefined;
  let outcome: SeatOutcome;
  try {
    const { agent: a, opts } = build(agencyConfig, seat, input);
    built = true;
    let result: Record<string, unknown>;
    let unanswered: boolean;
    // A nested stream can expose a draft even when the agency refuses its final text.
    // A pool wraps pre-built seats, so check the stream method on the original roster.
    const nested = pass && ('__agencyConfig' in a || agencyStreams.has((agencyConfig.agents[name] as Agent)?.stream));
    const agentStream = nested ? null : a.stream(input, opts) as {
      textStream?: AsyncIterable<string>;
      fullStream?: AsyncIterable<{ type: string; text?: unknown; error?: unknown }>;
      text?: Promise<string>;
      usage?: Promise<Partial<AgentCallRecord['usage']>>;
      toolCalls?: Promise<AgentCallRecord['toolCalls']>;
      provider?: Promise<string>;
      model?: Promise<string>;
      finishReason?: Promise<string>;
      fallback?: Promise<FallbackSignal | undefined>;
      agentCalls?: Promise<unknown>;
      result?: Promise<unknown>;
    } | null;

    if (agentStream?.textStream) {
      // A wrapper may reveal its agency only after the stream starts. Read its errors but
      // forward only the finalized text, without calling the agency a second time.
      const nestedStream = pass && agentStream.agentCalls !== undefined;
      const failed = pass && new AbortController();
      const signal = failed && (pass?.signal ? AbortSignal.any([pass.signal, failed.signal]) : failed.signal);
      const members = failed && Promise.all([
        agentStream.text, agentStream.usage, agentStream.toolCalls, agentStream.provider,
        agentStream.model, agentStream.finishReason, agentStream.fallback,
        ...(nestedStream ? [agentStream.agentCalls, agentStream.result] : []),
      ]);
      if (failed && members) void members.catch(error => {
        failed.abort(error === undefined ? new Error('Seat stream failed') : error);
      });
      // streamText reports a failed call as an error part of
      // `fullStream`, which `textStream` leaves out. A result that
      // carries `fallback` is streamText's own (it always sets it), so
      // its parts are read there: the text as before, and the error
      // the stream ended on. GMI streams also report errors there.
      if ((agentStream.fallback !== undefined || nestedStream || GMI_STREAM in agentStream) && agentStream.fullStream) {
        const parts = agentStream.fullStream;
        for await (const part of signal ? interruptible(parts, signal) : parts) {
          if (!nestedStream && part.type === 'text' && typeof part.text === 'string') {
            yield { type: 'text' as const, text: part.text, agent: name };
            agentText += part.text;
          } else if (part.type === 'error') {
            seatError = part.error instanceof Error ? part.error : new Error(String(part.error));
            if (pass) throw seatError;
          }
        }
      } else {
        const chunks = agentStream.textStream;
        for await (const chunk of signal ? interruptible(chunks, signal) : chunks) {
          if (nestedStream) continue;
          yield { type: 'text' as const, text: chunk, agent: name };
          agentText += chunk;
        }
      }
      // A custom seat can reject its text promise after streaming a partial answer.
      if (members) await awaitWithAbort(members, signal);
      // The library's own streams settle `text` with the seat's final answer. A custom seat's promise is read only
      // when nothing was streamed, or when a saved run has waited for it above.
      const ownStream = agentStream.fallback !== undefined || GMI_STREAM in agentStream;
      if (agentStream.text && (ownStream || pass || !agentText)) {
        const finalText = await agentStream.text;
        if (typeof finalText === 'string') answer = finalText;
        if (!agentText) {
          // Keep the resolved value for the saved pass's non-text check.
          agentText = finalText;
          if (agentText) yield { type: 'text', text: agentText, agent: name };
        }
      }
      const usage = (await Promise.resolve(agentStream.usage)) ?? {};
      const toolCalls = (await Promise.resolve(agentStream.toolCalls)) ?? [];
      // Who answered: the leg that served when the seat's chain fired.
      const [provider, model, finishReason, fallback] = await Promise.all([
        Promise.resolve(agentStream.provider),
        Promise.resolve(agentStream.model),
        Promise.resolve(agentStream.finishReason),
        Promise.resolve(agentStream.fallback),
      ]);
      result = {
        text: agentText,
        usage,
        toolCalls,
        provider: fallback?.finalProvider ?? provider,
        model: fallback?.finalModel ?? model,
        finishReason,
        fallback,
      };
      unanswered = await nestedStreamUnanswered(agentStream, agentText, usage, finishReason);
    } else {
      result = await callAgent(a, seat, input, opts);
      agentText = (result.text as string) ?? '';
      if (agentText) yield { type: 'text', text: agentText, agent: name };
      unanswered = nestedRunUnanswered(result);
    }

    outcome = unanswered
      ? { status: 'unanswered', input, text: '', answer: '', result }
      : await keep(ledger, seat, input, agentText, result, Date.now() - agentStart, answer);
    if (seatError) yield { type: 'error', error: seatError, agent: name };
  } catch (err) {
    const error = err instanceof Error ? err : new Error(pass && err === undefined ? 'Seat stream failed' : String(err));
    yield { type: 'error', error, agent: name };
    yield { type: 'agent-end', agent: name, output: agentText, durationMs: Date.now() - agentStart };
    if (pass || !built || seat.endsOnThrow) throw err === undefined ? error : err;
    return { status: 'ran', input, text: agentText, answer: agentText, result: {} };
  }

  yield { type: 'agent-end', agent: name, output: agentText, durationMs: Date.now() - agentStart };
  return outcome;
}

/** Start the team's stream once, even if unread, and replay its parts for each reader. @internal */
export function teamStream(
  parts: AsyncIterable<AgencyStreamPart>,
  ledger: SeatLedger,
  answer: () => string,
): CompiledStrategyStreamResult & { toolCalls: Promise<never[]> } {
  const replay = createBufferedAsyncReplay(parts);
  const done = replay.ensureDraining();
  const settled = done.then(answer);
  void settled.catch(() => undefined);
  return {
    answer: settled,
    textStream: (async function* () {
      for await (const part of replay.iterable) {
        if (part.type === 'text') yield part.text;
      }
    })(),
    fullStream: replay.iterable,
    text: done.then(() => replay.getBuffered()
      .filter((part): part is { type: 'text'; text: string; agent?: string } => part.type === 'text')
      .map(part => part.text)
      .join('')),
    usage: done.then(() => ({ ...ledger.usage })),
    agentCalls: done.then(() => [...ledger.agentCalls]),
    toolCalls: Promise.resolve([]),
  };
}

/** A strategy that finishes before streaming yields its answer as one part. @internal */
export function wholeStream(run: Promise<unknown>): CompiledStrategyStreamResult {
  const resultPromise = run as Promise<Record<string, unknown>>;
  const textPromise = resultPromise.then((r) => (r.text as string) ?? '');

  return {
    textStream: (async function* () {
      yield await textPromise;
    })(),
    fullStream: (async function* () {
      const text = await textPromise;
      yield { type: 'text' as const, text };
    })(),
    text: textPromise,
    usage: resultPromise.then((r) => r.usage as AgentCallRecord['usage']),
    agentCalls: resultPromise.then((r) => (r.agentCalls as AgentCallRecord[] | undefined) ?? []),
  };
}
