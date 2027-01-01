/**
 * @file parallel.ts
 * Parallel strategy compiler for the Agency API.
 *
 * ## Execution model
 *
 * Runs all agents concurrently on the same prompt via `Promise.allSettled`,
 * then synthesizes their outputs into a single coherent response using the
 * agency-level model. Requires an agency-level `model` or `provider` for
 * the synthesis step.
 *
 * ## Error handling
 *
 * Individual agent failures do not abort the entire run. `Promise.allSettled`
 * collects both fulfilled and rejected outcomes. Rejected agents emit an
 * `error` callback event and are excluded from the synthesis prompt, so the
 * remaining agents' outputs still produce a valid result.
 *
 * ## HITL integration
 *
 * {@link runSeat} asks for approval before each call.
 * Rejected agents, and agents whose input the post-approval check blocks (the
 * approver's instructions included), are filtered out
 * before synthesis, as is a nested agency's run that no seat of its own
 * answered. When every agent was rejected, blocked or failed, no synthesis
 * runs and the text is `''`.
 *
 * @see {@link compileStrategy} -- the dispatcher that selects this compiler.
 * @see {@link compileSequential} -- the simpler alternative for ordered pipelines.
 */
import type {
  AgencyOptions,
  CompiledStrategy,
  Agent,
  BaseAgentConfig,
} from '../types.js';
import { AgencyConfigError } from '../types.js';
import { newLedger, runSeat, wholeStream } from './seat.js';
import { addUsage, enforceQuorum, maskedMessageOf, ownAgent } from './shared.js';
import { lazyLogger } from '../lazyLogger.js';

/** The agency's own lines, to the host's logger factory. */
const agencyLogger = lazyLogger('agency');

/**
 * Compiles a parallel execution strategy.
 *
 * All agents are invoked concurrently with the same prompt via
 * `Promise.allSettled`. Once every agent has responded (or failed), a
 * synthesis agent (instantiated from the agency-level config) combines the
 * individual outputs into a single coherent response.
 *
 * @param agents - Named roster of agent configs or pre-built `Agent` instances.
 * @param agencyConfig - Agency-level configuration; must include `model` or `provider`
 *   for the synthesis step.
 * @param mask - The call's mask in an agency with a pool: the synthesizer runs
 *   as a seat does ({@link ownAgent}), and a failed seat's message is
 *   logged through it.
 * @returns A {@link CompiledStrategy} with `execute` and `stream` methods.
 * @throws {AgencyConfigError} When no agency-level model/provider is available
 *   for the synthesis step. The synthesis agent needs an LLM to combine the
 *   parallel outputs.
 *
 * @example
 * ```ts
 * const strategy = compileParallel(
 *   { factChecker: factAgent, writer: writeAgent },
 *   { model: 'openai:gpt-6.2-sol', agents: { factChecker: factAgent, writer: writeAgent } },
 * );
 * const result = await strategy.execute('Write a fact-checked article.');
 * ```
 */
export function compileParallel(
  agents: Record<string, BaseAgentConfig | Agent>,
  agencyConfig: AgencyOptions,
  mask?: (error: unknown) => unknown,
): CompiledStrategy {
  if (!agencyConfig.model && !agencyConfig.provider) {
    throw new AgencyConfigError(
      'Parallel strategy requires an agency-level model or provider for result synthesis.',
    );
  }

  return {
    async execute(prompt, opts) {
      // Run every agent concurrently, gated by beforeAgent HITL.
      // Promise.allSettled is used (not Promise.all) so that individual
      // agent failures don't abort the entire parallel run.
      const entries = Object.entries(agents);
      const ledgers = entries.map(() => newLedger());
      const allSettled = await Promise.allSettled(
        entries.map(([name, agent], i) => runSeat(ledgers[i], agencyConfig, { name, agent, input: prompt, opts })),
      );

      const settled: Array<{ name: string; result: Record<string, unknown> }> = [];
      // The first seat that failed, in roster order: the run's error when no
      // seat is left.
      let firstFailure: Error | undefined;
      for (let i = 0; i < allSettled.length; i++) {
        const outcome = allSettled[i];
        if (outcome.status === 'rejected') {
          const agentName = entries[i][0];
          const error = outcome.reason instanceof Error ? outcome.reason : new Error(String(outcome.reason));
          firstFailure ??= error;
          // To the host's logger, with the message through the call's mask: a
          // provider's message can echo the key it was sent.
          agencyLogger.warn(`parallel seat "${agentName}" failed`, {
            event: 'parallel_seat_failed',
            agent: agentName,
            error: maskedMessageOf(error, mask),
          });
          agencyConfig.on?.error?.({
            agent: agentName,
            error,
            timestamp: Date.now(),
          });
          continue;
        }
        if (outcome.value.status === 'ran') {
          settled.push({ name: entries[i][0], result: outcome.value.result });
        }
      }

      // Quorum enforcement (optional): a panel that lost too many seats — or
      // collapsed to a single provider — must not synthesize a false
      // consensus. Throws AgencyQuorumError before any synthesis spend, with
      // the first failed seat's error as its cause when a seat failed.
      enforceQuorum(agencyConfig.quorum, settled, entries.length, firstFailure);

      // No agent is left: there is nothing to synthesize, and a synthesizer
      // sent no answer would make one up. When a seat failed, the run is the
      // seats' failure (an outage, a key every provider refused) and rejects
      // with the first failed seat's error, each failure logged and passed to
      // on.error above; an empty text would resolve it as an answer. A quorum
      // the run does not meet has thrown above, carrying that error. When
      // each was rejected or blocked, the run returns no text, no call record
      // and no usage, which the agency logs as a run no seat answered and runs
      // no validation retry on.
      if (settled.length === 0) {
        if (firstFailure) throw firstFailure;
        return { text: '', agentCalls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } };
      }

      // Join the seats in roster order only after the quorum check.
      const ledger = newLedger();
      for (const own of ledgers) {
        ledger.agentCalls.push(...own.agentCalls);
        addUsage(ledger.usage, own.usage);
      }

      // Synthesize outputs using the agency-level model.
      // Each agent's output is labeled with its name so the synthesizer
      // knows which perspective came from which agent.
      const agentOutputsBlock = settled
        .map(({ name, result }) => `--- ${name} ---\n${(result.text as string) ?? ''}`)
        .join('\n\n');

      const synthInstructions = agencyConfig.instructions
        ? `\n\n${agencyConfig.instructions}`
        : '';

      const synthPrompt =
        `Multiple agents analyzed the following task:\n"${prompt}"\n\n` +
        `${agentOutputsBlock}\n\n` +
        `Synthesize these into a single coherent response.${synthInstructions}`;

      // Create a fresh single-step synthesizer agent. maxSteps: 1 because
      // the synthesis should be a single LLM call, not an agentic loop.
      // In an agency with a pool, the synthesizer resolves every hop's key and
      // masks what it answers as a seat does.
      const seat = await runSeat(ledger, agencyConfig, {
        agent: ownAgent(agencyConfig, mask, { maxSteps: 1 }), input: synthPrompt, opts,
      });
      return { ...seat.result, agentCalls: ledger.agentCalls, usage: ledger.usage };
    },

    stream(prompt, opts) {
      return wholeStream(this.execute(prompt, opts));
    },
  };
}
