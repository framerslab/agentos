/**
 * @file sequential.ts
 * Sequential strategy compiler for the Agency API.
 *
 * ## Execution model
 *
 * Iterates agents in declaration order. Each agent receives the previous
 * agent's output as context, forming a chain where the final agent's response
 * is the overall result. Token usage is aggregated across all agent calls.
 *
 * This is the simplest and most common strategy -- ideal for pipelines like
 * `researcher -> editor -> reviewer` where each step builds on the previous.
 *
 * ## HITL integration
 *
 * {@link runSeat} and {@link streamSeat} ask before calling each agent. If
 * the HITL handler rejects an agent, or the post-approval check blocks the
 * input it would receive (the approver's instructions included), it is
 * skipped and the chain continues with the next agent using the same context
 * (the rejected agent's contribution is simply omitted). After the first
 * agent the input writes the previous agent's output after the task, so the
 * check also reads the task and that output each on its own. An agent's call
 * record holds the input it was sent.
 *
 * @see {@link compileStrategy} -- the dispatcher that selects this compiler.
 */
import { AgencyConfigError } from '../types.js';
import type { SavedPass } from '../savedRun.js';
import type {
  AgencyOptions,
  CompiledStrategy,
  Agent,
  BaseAgentConfig,
  AgencyStreamPart,
} from '../types.js';
import { newLedger, runSeat, streamSeat, teamStream } from './seat.js';
import { callRecordExtras } from './shared.js';

/** Start at the saved cursor and skip completed seats even if the roster moved them later. */
function remainingSeats(agents: Record<string, BaseAgentConfig | Agent>, pass?: SavedPass) {
  const roster = Object.entries(agents);
  const saved = pass?.restored;
  if (!saved) return roster;
  if (saved.next === null) return [];
  const start = roster.findIndex(([name]) => name === saved.next);
  if (start < 0) {
    throw new AgencyConfigError(`agency(): run "${saved.runId}" goes on at seat "${saved.next}", which this agency does not have`);
  }
  const done = new Set(saved.seats.map(call => call.agent));
  return roster.slice(start).filter(([name]) => !done.has(name));
}

/** The next input is built the same way from a live answer and a restored one. */
function nextInput(prompt: string, name: string, output: string): string {
  return `Original task: ${prompt}\n\nPrevious agent (${name}) output:\n${output}`;
}

/**
 * Compiles a sequential execution strategy.
 *
 * Agents are invoked one-by-one in their declared iteration order. Each agent
 * after the first receives a prompt that includes both the original task and
 * the preceding agent's output, enabling progressive refinement chains such as
 * `researcher -> editor -> reviewer`.
 *
 * @param agents - Named roster of agent configs or pre-built `Agent` instances.
 *                 Iteration order of `Object.entries()` determines execution order.
 * @param agencyConfig - Agency-level configuration providing fallback model/provider/tools.
 * @returns A {@link CompiledStrategy} with `execute` and `stream` methods.
 *
 * @example
 * ```ts
 * const strategy = compileSequential(
 *   { researcher: { instructions: 'Find info.' }, writer: { instructions: 'Write summary.' } },
 *   agencyConfig,
 * );
 * const result = await strategy.execute('Summarise recent AI research.');
 * ```
 */
export function compileSequential(
  agents: Record<string, BaseAgentConfig | Agent>,
  agencyConfig: AgencyOptions,
): CompiledStrategy {
  return {
    async execute(prompt, opts, pass) {
      const ledger = newLedger(pass?.restored?.seats);
      const last = ledger.agentCalls[ledger.agentCalls.length - 1];
      let context = last ? nextInput(prompt, last.agent, last.output) : prompt;
      // The output the next agent's input writes after the task: none before the first agent has answered.
      let previousOutput = last?.output ?? '';
      let lastResult: Record<string, unknown> | null = last
        ? { text: last.output, toolCalls: last.toolCalls, ...callRecordExtras({ ...last }) } : null;

      const roster = remainingSeats(agents, pass);
      for (const [index, [name, agentOrConfig]] of roster.entries()) {
        const seat = await runSeat(ledger, agencyConfig, {
          name, agent: agentOrConfig, input: context, parts: [prompt, previousOutput], opts,
          pass, next: roster[index + 1]?.[0] ?? null,
        });
        if (seat.status !== 'ran') continue;
        context = nextInput(prompt, name, seat.text);
        previousOutput = seat.text;
        lastResult = seat.result;
        if (seat.ended) return { ...lastResult, agentCalls: ledger.agentCalls, usage: ledger.usage };
      }
      if (pass) await pass.passed();

      return { ...lastResult, agentCalls: ledger.agentCalls, usage: ledger.usage };
    },

    stream(prompt, opts, pass) {
      /**
       * Real streaming for the sequential strategy: yields per-agent
       * `agent-start` and `agent-end` events bracketing each agent's text
       * tokens, plus agency-level start/end events wrapping the whole run.
       *
       * `fullStream` emits the full {@link AgencyStreamPart} union so callers
       * can observe every agent transition. `textStream` filters to just the
       * `text` parts so the result stays compatible with `StreamTextResult`.
       *
       * Usage accounting is collected per-agent and summed into a final total.
       * All promises resolve once the generator has been fully consumed.
       */
      const startMs = Date.now();
      const ledger = newLedger(pass?.restored?.seats);
      const last = ledger.agentCalls[ledger.agentCalls.length - 1];
      let answer = pass?.restored?.answer ?? last?.output ?? '';

      /**
       * Internal generator that drives the sequential run and yields
       * structured {@link AgencyStreamPart} events.
       */
      async function* streamGenerator(): AsyncGenerator<AgencyStreamPart> {
        let currentPrompt = last ? nextInput(prompt, last.agent, last.output) : prompt;
        // The output the next agent's input writes after the task, as under execute().
        let previousOutput = last?.output ?? '';
        let finalText = previousOutput;

        yield { type: 'agent-start' as const, agent: '__agency__', input: prompt };

        const roster = remainingSeats(agents, pass);
        for (const [index, [name, agentOrConfig]] of roster.entries()) {
          const seat = yield* streamSeat(ledger, agencyConfig, {
            name, agent: agentOrConfig, input: currentPrompt, parts: [prompt, previousOutput], opts,
            pass, next: roster[index + 1]?.[0] ?? null,
          });
          if (seat.ended) return;
          if (seat.status !== 'ran') continue;
          answer = seat.answer;
          finalText = seat.text;
          currentPrompt = nextInput(prompt, name, seat.text);
          previousOutput = seat.text;
        }

        if (pass) await pass.passed();
        const totalDurationMs = Date.now() - startMs;
        yield {
          type: 'agent-end' as const,
          agent: '__agency__',
          output: finalText,
          durationMs: totalDurationMs,
        };
      }

      return teamStream(streamGenerator(), ledger, () => answer);
    },
  };
}
