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
 * Each agent is gated by {@link checkBeforeAgentInput} over the input it
 * receives, its dependencies' outputs included, and is sent the input the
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
import { agent as createAgent } from '../agent.js';
import type {
  AgencyOptions,
  CompiledStrategy,
  Agent,
  BaseAgentConfig,
  AgentCallRecord,
  AgencyStreamPart,
} from '../types.js';
import type { FallbackSignal } from '../generateText.js';
import { createBufferedAsyncReplay } from '../streamBuffer.js';
import { AgencyConfigError } from '../types.js';
import {
  isAgent,
  mergeDefaults,
  checkBeforeAgentInput,
  accumulateExtraUsage,
  buildAgentCallUsage,
  callRecordExtras,
  seatMetadataOf,
  nestedRunUnanswered,
  nestedStreamUnanswered,
} from './shared.js';

type StrategyTotalUsage = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUSD?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheCreationExtendedTokens?: number;
};

type ResultUsageSnapshot = {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  costUSD?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheCreationExtendedTokens?: number;
};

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

  return {
    async execute(prompt, opts) {
      const agentCalls: AgentCallRecord[] = [];
      const outputs = new Map<string, string>();
      const totalUsage: StrategyTotalUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
      let lastResult: Record<string, unknown> | null = null;
      // Set once a seat fails, which ends the run while others of its tier may still wait for an approval.
      let ended = false;

      for (const tier of tiers) {
        // Run all agents in this tier concurrently.
        const tierResults = await Promise.all(
          tier.map(async (name) => {
            const agentOrConfig = agents[name];

            // Build context from dependsOn predecessors.
            const depNames = seatMetadataOf(agentOrConfig).dependsOn ?? [];
            let context = prompt;
            if (depNames.length > 0) {
              const depOutputs = depNames
                .map((d) => `[${d}]:\n${outputs.get(d) ?? ''}`)
                .join('\n\n');
              context = `Original task: ${prompt}\n\nOutputs from dependencies:\n${depOutputs}`;
            }

            /* HITL: check the beforeAgent gate over the input this agent
               receives, its dependencies' outputs included, and over the task
               and each of those outputs on its own, since the input puts more
               text after them. The agent is sent the input the check read,
               the approver's instructions with it. */
            const gate = await checkBeforeAgentInput(name, context, agentCalls, agencyConfig, [
              prompt,
              ...depNames.map((d) => outputs.get(d) ?? ''),
            ]);
            if (ended) return null;
            if (gate.decision && !gate.decision.approved) {
              outputs.set(name, '[skipped by HITL]');
              return null;
            }

            const a: Agent = isAgent(agentOrConfig)
              ? agentOrConfig
              : createAgent({ ...mergeDefaults(agentOrConfig as BaseAgentConfig, agencyConfig) });

            const start = Date.now();
            const result = (await a.generate(gate.input, opts)) as Record<string, unknown>;
            const durationMs = Date.now() - start;
            // A nested agency that no seat of its own answered gave no answer,
            // as a rejected agent gives none: its dependents read the same
            // marker, and it adds no record.
            if (nestedRunUnanswered(result)) {
              outputs.set(name, '[skipped by HITL]');
              return null;
            }

            const resultText = (result.text as string) ?? '';
            const resultUsage = (result.usage as ResultUsageSnapshot) ?? {};
            const resultToolCalls = (result.toolCalls as Array<{ name: string; args: unknown; result?: unknown; error?: string }>) ?? [];

            outputs.set(name, resultText);

            // The record holds the input the agent was sent, the approver's instructions included.
            agentCalls.push({
              agent: name,
              input: gate.input,
              output: resultText,
              toolCalls: resultToolCalls,
              usage: buildAgentCallUsage(resultUsage),
              durationMs,
              ...callRecordExtras(result),
            });

            totalUsage.promptTokens += resultUsage.promptTokens ?? 0;
            totalUsage.completionTokens += resultUsage.completionTokens ?? 0;
            totalUsage.totalTokens += resultUsage.totalTokens ?? 0;
            accumulateExtraUsage(totalUsage, resultUsage);

            return result;
          }),
        ).catch((error: unknown) => {
          ended = true;
          throw error;
        });

        // Track the last non-null result (the final tier's output).
        const lastNonNull = tierResults.filter(Boolean).pop();
        if (lastNonNull) lastResult = lastNonNull as Record<string, unknown>;
      }

      return { ...lastResult, agentCalls, usage: totalUsage };
    },

    stream(prompt, opts) {
      const startMs = Date.now();
      const agentCalls: AgentCallRecord[] = [];
      const totalUsage: StrategyTotalUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

      async function* streamGenerator(): AsyncGenerator<AgencyStreamPart> {
        const outputs = new Map<string, string>();

        yield { type: 'agent-start' as const, agent: '__agency__', input: prompt };

        for (const tier of tiers) {
          // Within a tier, start all agents. For streaming we run them
          // sequentially per tier to keep the output readable, but emit
          // agent-start/agent-end markers so the consumer knows the structure.
          for (const name of tier) {
            const agentOrConfig = agents[name];
            const config = agentOrConfig as BaseAgentConfig;
            const depNames = seatMetadataOf(agentOrConfig).dependsOn ?? [];

            let context = prompt;
            if (depNames.length > 0) {
              const depOutputs = depNames
                .map((d) => `[${d}]:\n${outputs.get(d) ?? ''}`)
                .join('\n\n');
              context = `Original task: ${prompt}\n\nOutputs from dependencies:\n${depOutputs}`;
            }

            // HITL: the beforeAgent gate reads the input this agent receives,
            // and the task and each dependency's output on its own, as under
            // execute(), and the agent is sent the input it read.
            const gate = await checkBeforeAgentInput(name, context, agentCalls, agencyConfig, [
              prompt,
              ...depNames.map((d) => outputs.get(d) ?? ''),
            ]);
            if (gate.decision && !gate.decision.approved) {
              outputs.set(name, '[skipped by HITL]');
              continue;
            }
            const agentInput = gate.input;

            yield { type: 'agent-start' as const, agent: name, input: agentInput };

            const a: Agent = isAgent(agentOrConfig)
              ? agentOrConfig
              : createAgent({ ...mergeDefaults(config, agencyConfig) });

            let agentText = '';
            let resultUsage: ResultUsageSnapshot = {};
            let resultToolCalls: Array<{ name: string; args: unknown; result?: unknown; error?: string }> = [];
            let recordExtras: ReturnType<typeof callRecordExtras>;
            const agentStart = Date.now();
            const agentStream = a.stream(agentInput, opts) as {
              textStream?: AsyncIterable<string>;
              text?: Promise<string>;
              usage?: Promise<ResultUsageSnapshot>;
              toolCalls?: Promise<Array<{ name: string; args: unknown; result?: unknown; error?: string }>>;
              provider?: Promise<string>;
              model?: Promise<string>;
              finishReason?: Promise<string>;
              fallback?: Promise<FallbackSignal | undefined>;
              agentCalls?: Promise<unknown>;
            } | null;
            // A nested agency that no seat of its own answered, as under execute().
            let unanswered = false;

            if (agentStream?.textStream) {
              for await (const chunk of agentStream.textStream) {
                yield { type: 'text' as const, text: chunk, agent: name };
                agentText += chunk;
              }
              if (!agentText && agentStream.text) {
                agentText = await agentStream.text;
                if (agentText) {
                  yield { type: 'text' as const, text: agentText, agent: name };
                }
              }
              resultUsage = (await Promise.resolve(agentStream.usage)) ?? {};
              resultToolCalls = (await Promise.resolve(agentStream.toolCalls)) ?? [];
              // Who answered: the leg that served when the seat's chain fired.
              const [streamProvider, streamModel, streamFinish, streamFallback] = await Promise.all([
                Promise.resolve(agentStream.provider),
                Promise.resolve(agentStream.model),
                Promise.resolve(agentStream.finishReason),
                Promise.resolve(agentStream.fallback),
              ]);
              recordExtras = callRecordExtras({
                provider: streamFallback?.finalProvider ?? streamProvider,
                model: streamFallback?.finalModel ?? streamModel,
                finishReason: streamFinish,
                fallback: streamFallback,
              });
              unanswered = await nestedStreamUnanswered(agentStream, agentText, resultUsage, streamFinish);
            } else {
              const result = (await a.generate(agentInput, opts)) as Record<string, unknown>;
              agentText = (result.text as string) ?? '';
              if (agentText) {
                yield { type: 'text' as const, text: agentText, agent: name };
              }
              resultUsage = (result.usage as ResultUsageSnapshot) ?? {};
              resultToolCalls = (result.toolCalls as Array<{ name: string; args: unknown; result?: unknown; error?: string }>) ?? [];
              recordExtras = callRecordExtras(result);
              unanswered = nestedRunUnanswered(result);
            }

            outputs.set(name, unanswered ? '[skipped by HITL]' : agentText);
            if (!unanswered) {
              agentCalls.push({
                agent: name,
                input: agentInput,
                output: agentText,
                toolCalls: resultToolCalls,
                usage: buildAgentCallUsage(resultUsage),
                durationMs: Date.now() - agentStart,
                ...recordExtras,
              });

              totalUsage.promptTokens += resultUsage.promptTokens ?? 0;
              totalUsage.completionTokens += resultUsage.completionTokens ?? 0;
              totalUsage.totalTokens += resultUsage.totalTokens ?? 0;
              accumulateExtraUsage(totalUsage, resultUsage);
            }

            yield {
              type: 'agent-end' as const,
              agent: name,
              output: agentText,
              durationMs: Date.now() - agentStart,
            };
          }
        }

        yield { type: 'agent-end' as const, agent: '__agency__', output: '', durationMs: Date.now() - startMs };
      }
      const replay = createBufferedAsyncReplay(streamGenerator());

      const textPromise = replay.ensureDraining().then(() =>
        replay
          .getBuffered()
          .filter((part): part is { type: 'text'; text: string; agent?: string } => part.type === 'text')
          .map((part) => part.text)
          .join(''),
      );

      const usagePromise = replay.ensureDraining().then(() => ({ ...totalUsage }));
      const agentCallsPromise = replay.ensureDraining().then(() => [...agentCalls]);

      return {
        fullStream: replay.iterable,
        textStream: (async function* () {
          for await (const part of replay.iterable) {
            if (part.type === 'text') {
              yield part.text;
            }
          }
        })(),
        text: textPromise,
        usage: usagePromise,
        agentCalls: agentCallsPromise,
      };
    },
  };
}
