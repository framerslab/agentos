/**
 * @file debate.ts
 * Debate strategy compiler for the Agency API.
 *
 * ## Execution model
 *
 * Agents argue in rounds over a shared task. Each round, every agent sees all
 * prior arguments from every other agent, enabling progressive refinement
 * through adversarial discourse. After all rounds complete, a synthesizer
 * distils the collected arguments into a single coherent response.
 *
 * ## Why debate?
 *
 * Debate is effective for tasks where multiple perspectives lead to better
 * outcomes: ethical reasoning, policy analysis, creative brainstorming,
 * risk assessment. Each agent is forced to defend its position while
 * considering others, reducing blind spots.
 *
 * ## Round structure
 *
 * For `N` agents and `R` rounds, the total agent calls are `N * R` plus one
 * synthesis call. In each round, agents are called in declaration order.
 * Each agent receives the full argument history from all prior agents/rounds.
 *
 * ## HITL integration
 *
 * {@link runSeat} asks for approval on each turn over the input the
 * agent receives, the transcript of the arguments so far included, and the
 * agent is sent the input the check read. The post-approval check also reads
 * the motion and each argument so far on its own. An agent the handler
 * rejects, or whose input the post-approval check blocks, sits that turn out;
 * the synthesizer still rules on the arguments that were made. A nested
 * agency's turn that no seat of its own answered is sat out the same way.
 * When no argument was made, no synthesizer runs and the text is `''`.
 *
 * @see {@link compileStrategy} -- the dispatcher that selects this compiler.
 * @see {@link compileReviewLoop} -- an alternative iterative strategy with explicit approval.
 */
import type {
  AgencyOptions,
  CompiledStrategy,
  Agent,
  BaseAgentConfig,
} from '../types.js';
import { AgencyConfigError } from '../types.js';
import { newLedger, runSeat, wholeStream } from './seat.js';
import { ownAgent } from './shared.js';

/**
 * Compiles a debate execution strategy.
 *
 * Agents are iterated in rounds. During each round, every agent receives the
 * original task plus all previously collected arguments, and contributes its
 * own perspective. After `maxRounds` complete, a synthesizer agent (using the
 * agency-level model) distils all arguments into a final answer.
 *
 * @param agents - Named roster of agent configs or pre-built `Agent` instances.
 * @param agencyConfig - Agency-level configuration providing fallback model/provider/tools.
 *   Must include `model` or `provider` for the synthesis step.
 * @param mask - The call's mask in an agency with a pool: the synthesizer runs
 *   as a seat does ({@link ownAgent}).
 * @returns A {@link CompiledStrategy} with `execute` and `stream` methods.
 * @throws {AgencyConfigError} When no agency-level model/provider is available
 *   for the synthesis step.
 *
 * @example
 * ```ts
 * const strategy = compileDebate(
 *   { optimist: { instructions: 'Argue the positive case.' }, pessimist: { instructions: 'Argue the risks.' } },
 *   { model: 'openai:gpt-6.2-sol', maxRounds: 2, agents: { ... } },
 * );
 * const result = await strategy.execute('Should we adopt this new technology?');
 * ```
 */
export function compileDebate(
  agents: Record<string, BaseAgentConfig | Agent>,
  agencyConfig: AgencyOptions,
  mask?: (error: unknown) => unknown,
): CompiledStrategy {
  if (!agencyConfig.model && !agencyConfig.provider) {
    throw new AgencyConfigError(
      'Debate strategy requires an agency-level model or provider for result synthesis.',
    );
  }

  // Default to 3 rounds when not specified -- enough for meaningful discourse
  // without excessive token consumption.
  const maxRounds = agencyConfig.maxRounds ?? 3;

  return {
    async execute(prompt, opts) {
      const ledger = newLedger();
      const entries = Object.entries(agents);
      const collectedArguments: string[] = [];

      for (let round = 0; round < maxRounds; round++) {
        for (const [name, agentOrConfig] of entries) {
          // Build the debate context: original task + transcript of prior
          // arguments. The framing is intentionally adversarial — agents are
          // told to take a side and rebut, not to "present a perspective" or
          // produce a balanced summary. The synthesis step is what unifies
          // the back-and-forth; the per-agent turns must stay sharp.
          const isOpening = collectedArguments.length === 0;
          const turnLabel = `Round ${round + 1} of ${maxRounds}`;
          const debateContext = isOpening
            ? [
                `Debate motion: ${prompt}`,
                ``,
                `You are "${name}". This is the OPENING statement (${turnLabel}).`,
                `Take a clear, defensible side on the motion above. Do NOT hedge,`,
                `do NOT produce a balanced summary, and do NOT acknowledge counterpoints`,
                `that have not yet been raised. State your position in one sentence,`,
                `then back it with your strongest 2–4 reasons. Speak in the first person.`,
              ].join('\n')
            : [
                `Debate motion: ${prompt}`,
                ``,
                `Transcript of arguments so far:`,
                collectedArguments.join('\n---\n'),
                ``,
                `You are "${name}" (${turnLabel}). This is a REBUTTAL turn.`,
                `1. Quote or paraphrase the SINGLE strongest opposing claim made above.`,
                `2. Attack it directly — name the flaw, the missing evidence, or the`,
                `   counter-example. Be specific; do not restate generalities.`,
                `3. Advance ONE new point of your own that the other side has not`,
                `   addressed. Do not repeat earlier rounds.`,
                `Stay in character as "${name}". Speak in the first person. Be terse:`,
                `at most ~150 words. Do not produce a neutral summary.`,
              ].join('\n');

          const seat = await runSeat(ledger, agencyConfig, {
            name, agent: agentOrConfig, input: debateContext, parts: [prompt, ...collectedArguments], opts,
          });
          if (seat.status !== 'ran') continue;
          collectedArguments.push(`[${name}, round ${round + 1}]: ${seat.text}`);
        }
      }

      // No argument was made (every turn was rejected or blocked): there is
      // nothing to rule on, and a judge sent an empty transcript would make a
      // verdict up. The run returns no text, no call record and no usage,
      // which the agency logs as a run no seat answered.
      if (ledger.agentCalls.length === 0) {
        return { text: '', agentCalls: ledger.agentCalls, usage: ledger.usage };
      }

      // Synthesize all arguments into a JUDGE'S VERDICT, not a balanced
      // essay. The synthesis is framed as adjudication: render a verdict,
      // explain which side carried the debate, and quote the decisive
      // arguments. Caller-supplied `instructions` are appended verbatim so
      // they can override or extend the verdict format.
      const synthInstructions = agencyConfig.instructions
        ? `\n\nAdditional instructions from the operator:\n${agencyConfig.instructions}`
        : '';

      const synthPrompt = [
        `You are the JUDGE of the following debate.`,
        ``,
        `Motion:`,
        prompt,
        ``,
        `Full transcript of the debate (each entry is one turn by one agent):`,
        collectedArguments.join('\n---\n'),
        ``,
        `Render a verdict using exactly this structure:`,
        ``,
        `**Verdict:** <one sentence: which side prevailed, or "split" if neither did>`,
        `**Why:** <2–4 sentences explaining which arguments were decisive and why>`,
        `**Strongest point for each side:**`,
        `- <agent name>: "<short quote or paraphrase of their best argument>"`,
        `- <agent name>: "<short quote or paraphrase of their best argument>"`,
        `**What was conceded or left unanswered:** <1–2 sentences>`,
        ``,
        `Do NOT produce a balanced essay or "on the other hand" summary.`,
        `Do NOT introduce new arguments the agents did not make.`,
        `Be direct. Pick a winner unless the transcript is genuinely tied.${synthInstructions}`,
      ].join('\n');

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
