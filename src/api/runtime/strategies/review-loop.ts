/**
 * @file review-loop.ts
 * Review-loop strategy compiler for the Agency API.
 *
 * ## Execution model
 *
 * The first agent (producer) creates or revises work, the second agent
 * (reviewer) evaluates it. The loop continues until the reviewer approves
 * or `maxRounds` is exhausted. Additional agents beyond the first two are
 * reserved for future specialist injection.
 *
 * ## Reviewer response format
 *
 * The reviewer is instructed to respond with JSON:
 * ```json
 * { "approved": true, "feedback": "Looks great!" }
 * ```
 * When the response is not valid JSON or lacks an `approved` boolean, the
 * entire text is treated as rejection feedback and the producer is asked
 * to revise. This graceful fallback ensures the loop always makes progress
 * even when the reviewer doesn't follow the format precisely.
 *
 * ## HITL integration
 *
 * {@link runSeat} asks for approval for the producer and the reviewer
 * over the input they receive: the producer's carries its previous draft and
 * the reviewer's feedback, the reviewer's carries the draft. The post-approval
 * check also reads the task, the draft and the feedback each on its own. Each
 * agent is sent the input the check read. A refused producer ends the loop
 * with the draft it already has; a refused reviewer leaves the current draft
 * as the result.
 *
 * @see {@link compileStrategy} -- the dispatcher that selects this compiler.
 * @see {@link compileDebate} -- an alternative iterative strategy for adversarial discourse.
 */
import type {
  AgencyOptions,
  CompiledStrategy,
  Agent,
  BaseAgentConfig,
} from '../types.js';
import { AgencyConfigError } from '../types.js';
import { newLedger, runSeat, wholeStream } from './seat.js';
import { resolveAgent } from './shared.js';

/**
 * Attempts to parse a reviewer response as JSON with an `approved` field.
 *
 * The reviewer is instructed to respond with `{ "approved": true/false, "feedback": "..." }`.
 * When the response is not valid JSON, or lacks an `approved` boolean, the entire
 * text is treated as feedback and the draft is considered not approved.
 *
 * ## Why parse gracefully?
 *
 * LLMs frequently wrap JSON in markdown code fences or add prose around it.
 * By falling back to "not approved with full text as feedback", we ensure the
 * loop always makes progress instead of crashing on malformed JSON.
 *
 * @param text - Raw reviewer output text.
 * @returns Parsed review with approval status and feedback string.
 */
function parseReview(text: string): { approved: boolean; feedback: string } {
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed.approved === 'boolean') {
      return {
        approved: parsed.approved,
        feedback: (parsed.feedback as string) ?? text,
      };
    }
  } catch {
    // Not valid JSON -- fall through to treat entire text as feedback.
  }
  return { approved: false, feedback: text };
}

/**
 * Compiles a review-loop execution strategy.
 *
 * The first declared agent acts as the producer, the second as the reviewer.
 * The producer generates or revises a draft, then the reviewer evaluates it.
 * If the reviewer approves (responds with `{ "approved": true }`), the loop
 * terminates early. Otherwise the reviewer's feedback is fed back into the
 * producer for revision, up to `maxRounds` iterations.
 *
 * @param agents - Named roster of agent configs or pre-built `Agent` instances.
 *   At least two agents are required (producer + reviewer). The first entry
 *   is the producer, the second is the reviewer.
 * @param agencyConfig - Agency-level configuration providing fallback model/provider/tools.
 * @returns A {@link CompiledStrategy} with `execute` and `stream` methods.
 * @throws {AgencyConfigError} When fewer than two agents are provided.
 *
 * @example
 * ```ts
 * const strategy = compileReviewLoop(
 *   {
 *     writer: { instructions: 'Write a blog post.' },
 *     editor: { instructions: 'Review for clarity and accuracy.' },
 *   },
 *   { maxRounds: 3, agents: { ... } },
 * );
 * const result = await strategy.execute('Write about TypeScript generics.');
 * // result.text is the final approved draft.
 * ```
 */
export function compileReviewLoop(
  agents: Record<string, BaseAgentConfig | Agent>,
  agencyConfig: AgencyOptions,
): CompiledStrategy {
  const entries = Object.entries(agents);
  if (entries.length < 2) {
    throw new AgencyConfigError(
      'Review-loop strategy requires at least two agents (producer + reviewer).',
    );
  }

  // Default to 3 rounds when not specified -- enough for meaningful revision
  // without excessive back-and-forth.
  const maxRounds = agencyConfig.maxRounds ?? 3;
  const [producerName, producerConfig] = entries[0];
  const [reviewerName, reviewerConfig] = entries[1];

  return {
    async execute(prompt, opts) {
      const ledger = newLedger();

      const producer = resolveAgent(producerConfig, agencyConfig);
      const reviewer = resolveAgent(reviewerConfig, agencyConfig);

      let draft = '';
      let feedback = '';

      for (let round = 0; round < maxRounds; round++) {
        // ---- Producer creates or revises ----
        // On the first round, the producer sees the original task.
        // On subsequent rounds, it sees the task + its prior draft + reviewer feedback.
        const prodPrompt =
          round === 0
            ? prompt
            : `${prompt}\n\nYour previous draft:\n${draft}\n\nReviewer feedback:\n${feedback}\n\nRevise your work.`;

        const produced = await runSeat(ledger, agencyConfig, {
          name: producerName, agent: producer, input: prodPrompt, parts: [prompt, draft, feedback], opts,
        });
        if (produced.status !== 'ran') break;
        draft = produced.text;

        // ---- Reviewer evaluates ----
        const revPrompt =
          `Review this work for the task: "${prompt}"\n\n` +
          `Draft:\n${draft}\n\n` +
          `Respond with JSON: { "approved": true/false, "feedback": "..." }`;

        const reviewed = await runSeat(ledger, agencyConfig, {
          name: reviewerName, agent: reviewer, input: revPrompt, parts: [prompt, draft], opts,
        });
        if (reviewed.status !== 'ran') break;
        const review = parseReview(reviewed.text);
        if (review.approved) break;
        feedback = review.feedback;
      }

      return { text: draft, agentCalls: ledger.agentCalls, usage: ledger.usage };
    },

    stream(prompt, opts) {
      return wholeStream(this.execute(prompt, opts));
    },
  };
}
