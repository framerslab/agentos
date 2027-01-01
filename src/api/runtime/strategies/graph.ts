/**
 * @file graph.ts
 * Graph (DAG) strategy compiler for the Agency API.
 *
 * Agents declare explicit dependencies via `dependsOn: ['agentName']`. The
 * strategy topologically sorts the roster, runs agents with satisfied
 * dependencies concurrently, and feeds each agent the concatenated outputs
 * of its predecessors.
 *
 * Agents with no `dependsOn` (roots) run first in parallel. Agents whose
 * dependencies have all completed are started immediately — maximising
 * concurrency within the DAG constraints.
 *
 * {@link runSeat} and {@link streamSeat} ask for approval of each agent's
 * input, including its dependencies' outputs. They send the input the
 * check read. The post-approval check also reads the task and each
 * dependency's output on its own. An agent the handler rejects, or whose
 * input the post-approval check blocks, does not run, and `[skipped by HITL]`
 * stands as its output for the agents that depend on it.
 *
 * @example
 * ```ts
 * agency({
 *   strategy: 'graph',
 *   agents: {
 *     researcher:  { instructions: 'Find facts.' },
 *     illustrator: { instructions: 'Create a diagram.', dependsOn: ['researcher'] },
 *     writer:      { instructions: 'Write summary.',    dependsOn: ['researcher'] },
 *     reviewer:    { instructions: 'Review everything.', dependsOn: ['writer', 'illustrator'] },
 *   },
 * });
 * ```
 */
import type {
  AgencyOptions,
  CompiledStrategy,
  Agent,
  BaseAgentConfig,
  AgencyStreamPart,
} from '../types.js';
import { AgencyConfigError } from '../types.js';
import { newLedger, runSeat, streamSeat, teamStream } from './seat.js';
import { seatMetadataOf } from './shared.js';

// ---------------------------------------------------------------------------
// Topological sort
// ---------------------------------------------------------------------------

/**
 * Topologically sort agent names based on `dependsOn` edges.
 * Returns an array of "tiers" — agents within a tier can run in parallel.
 *
 * @throws {AgencyConfigError} On cycles or references to non-existent agents.
 */
function topoSort(
  agents: Record<string, BaseAgentConfig | Agent>,
): string[][] {
  const names = Object.keys(agents);
  const nameSet = new Set(names);

  // Build adjacency: agentName → set of agents it depends on.
  const deps = new Map<string, Set<string>>();
  for (const name of names) {
    const config = agents[name];
    const dependsOn = seatMetadataOf(config).dependsOn ?? [];
    for (const dep of dependsOn) {
      if (!nameSet.has(dep)) {
        throw new AgencyConfigError(
          `Agent "${name}" depends on "${dep}" which is not in the agents roster.`,
        );
      }
    }
    deps.set(name, new Set(dependsOn));
  }

  const tiers: string[][] = [];
  const resolved = new Set<string>();

  while (resolved.size < names.length) {
    // Find agents whose dependencies are all resolved.
    const ready = names.filter(
      (n) => !resolved.has(n) && [...(deps.get(n) ?? [])].every((d) => resolved.has(d)),
    );

    if (ready.length === 0) {
      const remaining = names.filter((n) => !resolved.has(n));
      throw new AgencyConfigError(
        `Cycle detected in agent dependencies. Stuck agents: ${remaining.join(', ')}`,
      );
    }

    tiers.push(ready);
    for (const r of ready) resolved.add(r);
  }

  return tiers;
}

// ---------------------------------------------------------------------------
// Strategy compiler
// ---------------------------------------------------------------------------

/**
 * Compiles a graph (DAG) execution strategy.
 *
 * Agents are grouped into tiers by topological sort. Within each tier,
 * agents run concurrently. Each agent receives the original prompt plus
 * the concatenated outputs of all its `dependsOn` predecessors.
 *
 * @param agents - Named roster of agent configs or pre-built `Agent` instances.
 * @param agencyConfig - Agency-level configuration providing fallback model/provider/tools.
 * @returns A {@link CompiledStrategy} with `execute` and `stream` methods.
 */
export function compileGraph(
  agents: Record<string, BaseAgentConfig | Agent>,
  agencyConfig: AgencyOptions,
): CompiledStrategy {
  const tiers = topoSort(agents);

  function seatInput(name: string, prompt: string, outputs: Map<string, string>) {
    const deps = seatMetadataOf(agents[name]).dependsOn ?? [];
    if (!deps.length) return { input: prompt, parts: [prompt] };
    const values = deps.map(dep => outputs.get(dep) ?? '');
    const depOutputs = deps.map((dep, i) => `[${dep}]:\n${values[i]}`).join('\n\n');
    return {
      input: `Original task: ${prompt}\n\nOutputs from dependencies:\n${depOutputs}`,
      parts: [prompt, ...values],
    };
  }

  return {
    async execute(prompt, opts) {
      const ledger = newLedger();
      const outputs = new Map<string, string>();
      let lastResult: Record<string, unknown> | null = null;
      // A seat still waiting for approval must not start after a sibling ends the run.
      const controller = new AbortController();

      for (const tier of tiers) {
        const tierResults = await Promise.all(
          tier.map(async (name) => {
            const seat = await runSeat(ledger, agencyConfig, {
              name, agent: agents[name], ...seatInput(name, prompt, outputs), opts, signal: controller.signal,
            });
            outputs.set(name, seat.status === 'ran' ? seat.text : '[skipped by HITL]');
            return seat;
          }),
        ).catch((error: unknown) => {
          controller.abort(error);
          throw error;
        });

        // Choose the last answer in tier order, regardless of when the calls finished.
        for (const seat of tierResults) {
          if (seat.status === 'ran') lastResult = seat.result;
        }
      }

      return { ...lastResult, agentCalls: ledger.agentCalls, usage: ledger.usage };
    },

    stream(prompt, opts) {
      const startMs = Date.now();
      const ledger = newLedger();
      let answer = '';

      async function* streamGenerator(): AsyncGenerator<AgencyStreamPart> {
        const outputs = new Map<string, string>();

        yield { type: 'agent-start' as const, agent: '__agency__', input: prompt };

        for (const tier of tiers) {
          // Stream seats in tier order so their text stays together.
          for (const name of tier) {
            const seat = yield* streamSeat(ledger, agencyConfig, {
              name, agent: agents[name], ...seatInput(name, prompt, outputs), opts, endsOnThrow: true,
            });
            outputs.set(name, seat.status === 'ran' ? seat.text : '[skipped by HITL]');
            if (seat.status === 'ran') answer = seat.answer;
          }
        }

        yield { type: 'agent-end' as const, agent: '__agency__', output: '', durationMs: Date.now() - startMs };
      }

      return teamStream(streamGenerator(), ledger, () => answer);
    },
  };
}
