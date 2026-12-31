/**
 * @file hierarchical.ts
 * Hierarchical strategy compiler for the Agency API.
 *
 * ## Execution model
 *
 * A manager agent (instantiated from the agency-level config) delegates
 * subtasks to sub-agents via tool calls. Each sub-agent is exposed as a
 * `delegate_to_<name>` tool that the manager can invoke to assign work.
 * The manager synthesizes sub-agent outputs into a final answer.
 *
 * ## Emergent wiring
 *
 * The manager does not follow a fixed execution order. It decides which
 * agents to call, in what order, and with what subtasks -- based on the
 * user prompt and its system instructions. This makes hierarchical the
 * most flexible strategy, but also the most dependent on the manager
 * model's ability to plan and delegate effectively.
 *
 * ## Tool-based delegation
 *
 * Each sub-agent becomes a tool with a JSON Schema parameter (`task: string`).
 * The tool's `execute` function invokes the sub-agent's `generate()` and
 * returns the result text. This leverages the LLM's native tool-calling
 * capability for delegation, avoiding custom routing logic.
 *
 * @see {@link compileStrategy} -- the dispatcher that selects this compiler.
 * @see {@link compileAdaptiveWrapper} -- wraps other strategies with a hierarchical manager.
 */
import { agent as createAgent } from '../agent.js';
import { mergeAdaptableTools } from '../toolAdapter.js';
import { ownValue, setOwn } from '../../../core/utils/propertyPath.js';
import { OPENAI_GENERAL_TEXT_MODEL, OPENAI_SMALL_TEXT_MODEL } from '../../../core/llm/providers/implementations/openaiModelFamilies.js';
import type {
  AgencyOptions,
  CompiledStrategy,
  Agent,
  BaseAgentConfig,
  AgentCallRecord,
} from '../types.js';
import type { ToolDefinitionMap } from '../toolAdapter.js';
import { AgencyConfigError } from '../types.js';
import {
  isAgent,
  seatMetadataOf,
  resolveAgent,
  checkBeforeAgentInput,
  checkBeforeEmergentSpawn,
  accumulateExtraUsage,
  buildAgentCallUsage,
  callRecordExtras,
  ownAgentInternals,
  nestedRunUnanswered,
} from './shared.js';
import { isCallMask } from '../pool/redact.js';
import { agencyProviderOf, resolveSeatCredentials } from '../pool/resolve.js';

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

/**
 * Extracts a human-readable description from an agent config or instance.
 *
 * Used to build the team roster in the manager's system prompt so the manager
 * knows what each sub-agent specialises in.
 *
 * @param agentOrConfig - Either a pre-built Agent or a raw BaseAgentConfig.
 * @returns The config's instructions or the pre-built seat's own description, otherwise a generic label.
 */
function getAgentDescription(agentOrConfig: BaseAgentConfig | Agent): string {
  return seatMetadataOf(agentOrConfig).description ?? 'General purpose';
}

/**
 * Smart default for the EmergentAgentJudge model based on the agency
 * provider. Picks a small/cheap model when one exists for that provider
 * so emergent.judge=true does not silently route every spawn through the
 * full agency model. Returns undefined when no good small-model default
 * is known — the caller falls back to the agency-level model.
 */
function defaultJudgeModelFor(provider: string | undefined): string | undefined {
  switch (provider) {
    case 'openai':
      return OPENAI_SMALL_TEXT_MODEL;
    case 'anthropic':
      return 'claude-haiku-5-5';
    case 'gemini':
      return 'gemini-3.8-flash';
    case 'groq':
      return 'llama-3.3-70b-versatile';
    default:
      return undefined;
  }
}

/**
 * Provider lookup from a judge model identifier. Handles the small-model
 * defaults above so the generateText call routes to the right provider
 * even when the agency provider does not match (e.g. a Claude-based agency
 * routing the judge call to OpenAI's gpt-6-luna would need provider
 * 'openai', not 'anthropic').
 *
 * Returns undefined when the model is not one of the small-model defaults,
 * so the caller falls back to the agency provider. `gpt-6-luna` on an agency
 * that runs on Opper, LiteLLM or Requesty stays there too: before it became the OpenAI
 * default it matched nothing here and ran on the agency's gateway, which
 * serves it by its bare name.
 */
/** The gateways that serve an OpenAI model by its bare name. */
const BARE_NAME_GATEWAYS: ReadonlySet<string> = new Set(['opper', 'litellm', 'requesty']);

function judgeProviderFor(judgeModel: string | undefined, agencyProvider: string | undefined): string | undefined {
  if (!judgeModel) return undefined;
  if (judgeModel === OPENAI_SMALL_TEXT_MODEL) return BARE_NAME_GATEWAYS.has(agencyProvider ?? '') ? undefined : 'openai';
  // gpt-4o-mini was the OpenAI default before gpt-6-luna: a caller that still
  // names it reaches OpenAI.
  if (judgeModel === 'gpt-4o-mini') return 'openai';
  // claude-haiku-4-5-20251001 was the Anthropic default before
  // claude-haiku-5-5: a caller that still names it reaches Anthropic.
  if (judgeModel === 'claude-haiku-5-5' || judgeModel === 'claude-haiku-4-5-20251001') return 'anthropic';
  if (judgeModel === 'gemini-3.8-flash' || judgeModel === 'gemini-2.5-flash') return 'gemini';
  if (judgeModel === 'llama-3.3-70b-versatile') return 'groq';
  return undefined;
}

/**
 * Mutable state shared across one hierarchical strategy execution.
 * Returned by {@link buildHierarchicalTools} so callers (production:
 * `compileHierarchical().execute()`; tests: direct invocation) can
 * inspect the live tool table, agent-call records, accumulated usage,
 * mutable roster, and spawned-counter without poking the
 * `CompiledStrategy` interface.
 */
export interface HierarchicalToolBundle {
  /** Tool table the manager sees — grows when spawn_specialist is invoked. */
  tools: ToolDefinitionMap;
  /** Per-sub-agent call records for the result envelope. */
  agentCalls: AgentCallRecord[];
  /** Accumulated usage across every sub-agent (manager usage merged later). */
  subAgentUsage: StrategyTotalUsage;
  /** Live roster — initial agents plus any spawned specialists. */
  roster: Record<string, BaseAgentConfig | Agent>;
  /** Single-field object (counter ref) so spawn_specialist can mutate it. */
  spawnedCount: { value: number };
}

/**
 * A tool refusal both tool-result consumers can read: the native tool loops
 * read `output` (then `error`), the prompt-tool shim reads `error`.
 */
function refusal(reason: string): { success: false; output: string; error: string } {
  return { success: false, output: reason, error: reason };
}

/**
 * Build the delegation tool table for a hierarchical strategy run.
 *
 * Every static agent in `initialRoster` becomes a `delegate_to_<name>`
 * tool. When `agencyConfig.emergent?.enabled === true`, an additional
 * `spawn_specialist` tool is injected that lets the manager synthesise
 * new sub-agents at runtime via {@link EmergentAgentForge}. Spawned
 * agents are added to the live roster and exposed as new
 * `delegate_to_<spawned-role>` tools on the manager's next turn.
 *
 * The returned bundle is shared mutable state for the duration of one
 * `compileHierarchical().execute()` invocation; it is NOT thread-safe
 * across concurrent strategy executions.
 *
 * Tools return the `ToolExecutionResult` shape (`success`, `output`,
 * `error`): both tool-result consumers read `output`, so the manager receives
 * the delegate's text, a spawn's outcome and a refusal's reason.
 *
 * With `mask` (a pooled agency's call mask), what a tool returns reaches the
 * manager's provider masked: a delegate's answer and its error, whether the
 * delegate is a roster config, a pre-built agent or a spawned specialist, and
 * every text the spawn tool returns. A spawned specialist and the judge run as
 * a seat does ({@link ownAgentInternals}).
 *
 * @internal Exported so tests can drive the spawn_specialist tool directly
 *   without spinning up a manager LLM.
 */
export function buildHierarchicalTools(
  initialRoster: Record<string, BaseAgentConfig | Agent>,
  agencyConfig: AgencyOptions,
  opts: Record<string, unknown> | undefined = {},
  mask?: (error: unknown) => unknown,
): HierarchicalToolBundle {
  // A string through the mask is redacted text.
  const say = (text: string): string => {
    if (!mask) return text;
    const masked = mask(text);
    return typeof masked === 'string' ? masked : text;
  };
  // A delegate's answer through the mask's listed values, which leave the
  // URLs a reply quotes as they are.
  const answer = (text: string): string => (isCallMask(mask) ? mask.text(text) : say(text));
  // A spawned specialist resolves its keys and masks what it answers as a seated delegate does.
  const internals = ownAgentInternals(mask);
  const roster: Record<string, BaseAgentConfig | Agent> = { ...initialRoster };
  const tools: ToolDefinitionMap = {};
  const agentCalls: AgentCallRecord[] = [];
  const subAgentUsage: StrategyTotalUsage = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  };
  const spawnedCount = { value: 0 };

  // Builds a delegate_to_<name> tool whose closure captures the current
  // agentCalls/subAgentUsage so mutations from any sub-agent flow back
  // into the bundle. Used both for static-roster wiring (below) and for
  // spawn_specialist's mid-run roster growth.
  function buildDelegateTool(name: string, agentOrConfig: BaseAgentConfig | Agent) {
    const description = getAgentDescription(agentOrConfig);
    return {
      description: `Delegate a subtask to the ${name} agent. ${description}`,
      parameters: {
        type: 'object' as const,
        properties: {
          task: { type: 'string', description: 'The subtask to delegate' },
        },
        required: ['task' as const],
      },
      execute: async (args: { task: string }) => {
        // The task carries the approver's instructions, if any, and the
        // post-approval check read it, instructions included.
        const gate = await checkBeforeAgentInput(name, args.task, agentCalls, agencyConfig);
        if (gate.decision && !gate.decision.approved) {
          return refusal(`Agent "${name}" execution was rejected by HITL.`);
        }

        // A roster config is seated already; a specialist the forge built is
        // given the call's strict rule and mask here.
        const a = resolveAgent(isAgent(agentOrConfig) ? agentOrConfig : { ...agentOrConfig, ...internals }, agencyConfig);

        const effectiveTask = gate.input;

        const start = Date.now();
        let result: Record<string, unknown>;
        try {
          result = (await a.generate(effectiveTask, opts)) as Record<string, unknown>;
        } catch (err) {
          // A delegate's error becomes a tool result the manager's provider
          // reads: masked for every delegate, a roster config (already masked
          // by agent()), a pre-built agent and a spawned specialist.
          throw mask ? mask(err) : err;
        }
        const durationMs = Date.now() - start;
        // A nested agency that no seat of its own answered gave no answer, as a
        // rejected delegate gives none: the manager is told so, and no record
        // is kept.
        if (nestedRunUnanswered(result)) {
          return refusal(`Agent "${name}" gave no answer: no seat of its own answered.`);
        }

        // The answer the manager's provider is sent, and the call record keeps.
        const resultText = answer((result.text as string) ?? '');
        const resultUsage = (result.usage as ResultUsageSnapshot) ?? {};
        const resultToolCalls =
          (result.toolCalls as Array<{
            name: string;
            args: unknown;
            result?: unknown;
            error?: string;
          }>) ?? [];

        // The record holds the task as the delegate was sent it, the approver's instructions included.
        agentCalls.push({
          agent: name,
          input: effectiveTask,
          output: resultText,
          toolCalls: resultToolCalls,
          usage: buildAgentCallUsage(resultUsage),
          durationMs,
          ...callRecordExtras(result),
        });

        subAgentUsage.promptTokens += resultUsage.promptTokens ?? 0;
        subAgentUsage.completionTokens += resultUsage.completionTokens ?? 0;
        subAgentUsage.totalTokens += resultUsage.totalTokens ?? 0;
        accumulateExtraUsage(subAgentUsage, resultUsage);

        return { success: true, output: resultText };
      },
    };
  }

  // Seed the static roster as delegate_to_<name> tools.
  for (const [name, agentOrConfig] of Object.entries(roster)) {
    tools[`delegate_to_${name}`] = buildDelegateTool(name, agentOrConfig);
  }

  // Conditionally inject spawn_specialist when emergent agent synthesis
  // is enabled. This is the new emergent-hierarchical execution path —
  // the manager gets a way to grow its team mid-run.
  if (agencyConfig.emergent?.enabled === true) {
    const planner = agencyConfig.emergent?.planner ?? {};
    const maxSpecialists = planner.maxSpecialists ?? 5;
    const requireJustification = planner.requireJustification === true;
    const judgeEnabled = agencyConfig.emergent?.judge === true;
    const maxJudgeCalls = planner.maxJudgeCalls ?? maxSpecialists * 2;
    const judgeModel = planner.judgeModel ?? defaultJudgeModelFor(agencyConfig.provider) ?? agencyConfig.model ?? OPENAI_SMALL_TEXT_MODEL;
    let judgeCallsUsed = 0;

    tools.spawn_specialist = {
      description:
        'Synthesise a new specialist sub-agent at runtime when no existing roster agent ' +
        'covers the required capability. After spawning, a new delegate_to_<role> tool ' +
        'becomes available on the next turn. Use sparingly — every spawn adds a new agent ' +
        'to the roster for the rest of the run.',
      parameters: {
        type: 'object' as const,
        properties: {
          role: {
            type: 'string',
            description: 'Identifier for the new agent (must match /^[a-zA-Z][a-zA-Z0-9_-]*$/)',
          },
          instructions: {
            type: 'string',
            description: 'System instructions for the new agent',
          },
          justification: {
            type: 'string',
            description: requireJustification
              ? 'REQUIRED: Why no existing roster agent can handle this task.'
              : 'Optional: Why this specialist is needed.',
          },
        },
        required: requireJustification
          ? (['role', 'instructions', 'justification'] as const)
          : (['role', 'instructions'] as const),
      },
      // Every text this tool returns goes to the manager's provider, so each
      // passes through the call's mask (a HITL handler's or the judge's reason
      // may carry a credential).
      execute: async (args: { role: string; instructions: string; justification?: string }) => {
        if (spawnedCount.value >= maxSpecialists) {
          return refusal(say(`Cannot spawn: maxSpecialists cap (${maxSpecialists}) reached for this run.`));
        }

        if (requireJustification && (!args.justification || args.justification.trim().length === 0)) {
          return refusal(say('spawn_specialist requires a non-empty justification when requireJustification is enabled.'));
        }

        if (ownValue(roster, args.role)) {
          return refusal(say(`Cannot spawn: role "${args.role}" already exists in roster — call delegate_to_${args.role} instead.`));
        }

        // HITL gate (when hitl.approvals.beforeEmergent is true) — fires
        // BEFORE the forge runs so a rejected spawn doesn't waste any
        // validation work. Mirrors the checkBeforeAgentInput gate used by
        // delegate_to_<name>, without its post-approval check.
        const hitlDecision = await checkBeforeEmergentSpawn(
          args.role,
          args.instructions,
          args.justification,
          agentCalls,
          agencyConfig,
        );
        if (hitlDecision && !hitlDecision.approved) {
          return refusal(say(`HITL rejected spawn of "${args.role}"${hitlDecision.reason ? `: ${hitlDecision.reason}` : ''}`));
        }

        // Lazy import to avoid pulling EmergentAgentForge into hot path
        // when emergent is disabled.
        const { EmergentAgentForge } = await import('../../../cognition/emergent/EmergentAgentForge.js');
        const forge = new EmergentAgentForge({
          defaultModel: agencyConfig.model ?? OPENAI_GENERAL_TEXT_MODEL,
          defaultProvider: agencyConfig.provider ?? 'openai',
        });

        const result = await forge.forge(
          {
            role: args.role,
            instructions: args.instructions,
            justification: args.justification,
          },
          {
            // Inherit agency-level memory and guardrails so synthesised
            // agents operate under the same constraints as static roster
            // agents.
            memory: agencyConfig.memory,
            guardrails: agencyConfig.guardrails,
            security: agencyConfig.security,
          },
        );

        if (!result.ok) {
          return refusal(say(`Forge rejected: ${result.reason}`));
        }

        // Judge gating: when emergent.judge is true, run the synthesised
        // spec through EmergentAgentJudge before activation. Rejection
        // short-circuits and the roster is not mutated.
        if (judgeEnabled) {
          if (judgeCallsUsed >= maxJudgeCalls) {
            return refusal(say(`Cannot spawn: maxJudgeCalls cap (${maxJudgeCalls}) reached for this run.`));
          }

          const { EmergentAgentJudge } = await import('../../../cognition/emergent/EmergentAgentJudge.js');
          const { generateText } = await import('../../generateText.js');
          const judge = new EmergentAgentJudge({
            judgeModel,
            // The judge's provider, model, key and URL resolve as a fixed
            // seat's do: its own provider (a small model's, else the
            // agency's), the agency-level key and URL only on the agency's own
            // provider, as the manager carries them, else a default that names
            // the provider, else its variable. In an agency with a pool the
            // call is strict too: never a default that names no provider.
            // Without a pool the variables are left to generateText, whose
            // usual order reads a nameless default ahead of them, as the
            // manager's and the specialists' calls do.
            generateText: async (model, prompt) => {
              const agencyProvider = agencyProviderOf(agencyConfig);
              const provider = judgeProviderFor(judgeModel, agencyProvider) ?? agencyProvider;
              const resolved = resolveSeatCredentials({ provider, model, inherits: true, variables: internals.__strictCredentials === true }, agencyConfig);
              const r = await generateText({
                ...(resolved.ok
                  ? { provider: resolved.value.provider, model: resolved.value.model, apiKey: resolved.value.apiKey, baseUrl: resolved.value.baseUrl }
                  : { provider, model }),
                prompt,
                ...internals,
              });
              return r.text ?? '';
            },
          });

          judgeCallsUsed += 1;

          const verdict = await judge.reviewAgent({
            role: args.role,
            instructions: args.instructions,
            justification: args.justification,
          });

          if (!verdict.approved) {
            return refusal(say(`Judge rejected synthesised agent "${args.role}": ${verdict.reason}`));
          }
        }

        setOwn(roster, args.role, result.config);
        tools[`delegate_to_${args.role}`] = buildDelegateTool(args.role, result.config);
        spawnedCount.value += 1;

        // Surface a ForgeEvent so observability/audit can capture every
        // synthesis. Reuses the existing emergentForge callback shape on
        // AgencyCallbacks — no new event type.
        agencyConfig.on?.emergentForge?.({
          agentName: args.role,
          instructions: result.config.instructions ?? '',
          approved: true,
          timestamp: Date.now(),
        });

        return {
          success: true,
          output: say(`Spawned ${args.role}. Call delegate_to_${args.role}({ task: '...' }) on the next turn to invoke them.`),
        };
      },
    };
  }

  return { tools, agentCalls, subAgentUsage, roster, spawnedCount };
}

/**
 * Compiles a hierarchical execution strategy.
 *
 * A manager agent is instantiated from the agency-level model/provider/instructions.
 * Each sub-agent in the roster is exposed as a `delegate_to_<name>` tool that the
 * manager can invoke. When the manager calls a delegation tool, the corresponding
 * sub-agent runs the subtask and its output is returned as the tool result.
 *
 * All sub-agent call records are collected and returned alongside the manager's
 * final synthesized answer.
 *
 * @param agents - Named roster of agent configs or pre-built `Agent` instances.
 * @param agencyConfig - Agency-level configuration; must include `model` or `provider`
 *   for the manager agent.
 * @param mask - The call's mask in a pooled agency: the delegate and spawn
 *   tools pass what they return to the manager through it, and the manager
 *   runs as a seat does ({@link ownAgentInternals}), so an agency-level tool's
 *   error reaches its next request masked.
 * @returns A {@link CompiledStrategy} with `execute` and `stream` methods.
 * @throws {AgencyConfigError} When no agency-level model/provider is available
 *   for the manager agent.
 *
 * @example
 * ```ts
 * const strategy = compileHierarchical(
 *   {
 *     researcher: { instructions: 'Find academic sources.' },
 *     writer: { instructions: 'Write clear prose.' },
 *   },
 *   { model: 'openai:gpt-6.2-sol', agents: { ... } },
 * );
 * const result = await strategy.execute('Write a literature review on LLMs.');
 * // The manager decided which agents to call and in what order.
 * ```
 */
export function compileHierarchical(
  agents: Record<string, BaseAgentConfig | Agent>,
  agencyConfig: AgencyOptions,
  mask?: (error: unknown) => unknown,
): CompiledStrategy {
  if (!agencyConfig.model && !agencyConfig.provider) {
    throw new AgencyConfigError(
      'Hierarchical strategy requires an agency-level model or provider for the manager agent.'
    );
  }

  return {
    async execute(prompt, opts) {
      // Build the delegation tool table (and sub-agent call accumulators)
      // through the shared helper so the spawn_specialist path — which
      // mutates the same tool table at runtime — sees the same state.
      const { tools: agentTools, agentCalls, subAgentUsage } =
        buildHierarchicalTools(agents, agencyConfig, opts, mask);

      // Build the team roster description for the manager's system prompt.
      // This tells the manager who is on the team and what each member does.
      const teamRoster = Object.entries(agents)
        .map(([name, c]) => `- ${name}: ${getAgentDescription(c)}`)
        .join('\n');

      const managerInstructions =
        `You are a manager agent. Your task is to accomplish the user's goal by delegating subtasks to your team members.\n\n` +
        `Available team members:\n${teamRoster}\n\n` +
        `Use the delegate_to_<name> tools to assign work. Synthesize their outputs into a final answer.` +
        (agencyConfig.instructions ? `\n\n${agencyConfig.instructions}` : '');

      // The agency's tools (a shared search, a calculator) join the
      // delegation table itself, a delegate winning a name clash, and the
      // manager is given that table, not a copy: spawn_specialist writes
      // delegate_to_<role> into it mid-run, and the manager's next step reads
      // the table again, so a copy taken here would hide every spawned
      // specialist from the manager.
      const mergedTools = mergeAdaptableTools(agencyConfig.tools, agentTools);
      if (mergedTools) {
        for (const [name, tool] of Object.entries(mergedTools)) setOwn(agentTools, name, tool);
      }

      // The manager orchestrates via `delegate_to_<name>` tools, so keep it on
      // mainstream / tool-capable routing unless the caller explicitly disables
      // `preferMainstream`. Workers still receive the agency's full routerParams
      // (including non-general contentIntent) through buildHierarchicalTools.
      const managerRouterParams: AgencyOptions['routerParams'] =
        agencyConfig.router !== undefined ||
        agencyConfig.policyTier !== undefined ||
        agencyConfig.routerParams !== undefined
          ? {
              ...agencyConfig.routerParams,
              preferMainstream: agencyConfig.routerParams?.preferMainstream ?? true,
              ...(agencyConfig.routerParams?.preferMainstream === false
                ? {}
                : { contentIntent: 'general' as const }),
            }
          : undefined;

      const manager = createAgent({
        model: agencyConfig.model,
        provider: agencyConfig.provider,
        apiKey: agencyConfig.apiKey,
        baseUrl: agencyConfig.baseUrl,
        ...(agencyConfig.router !== undefined ? { router: agencyConfig.router } : {}),
        ...(agencyConfig.policyTier !== undefined ? { policyTier: agencyConfig.policyTier } : {}),
        ...(agencyConfig.hostPolicy !== undefined ? { hostPolicy: agencyConfig.hostPolicy } : {}),
        ...(managerRouterParams !== undefined ? { routerParams: managerRouterParams } : {}),
        instructions: managerInstructions,
        tools: mergedTools ? agentTools : undefined,
        // Higher maxSteps than default because the manager needs room to
        // call multiple delegation tools before synthesizing.
        maxSteps: agencyConfig.maxSteps ?? 10,
        ...ownAgentInternals(mask),
      });

      const callRouterParams = (opts as { routerParams?: AgencyOptions['routerParams'] } | undefined)?.routerParams;
      let managerGenerateOpts = opts;
      if (callRouterParams !== undefined) {
        const effectivePreferMainstream =
          callRouterParams.preferMainstream ?? managerRouterParams?.preferMainstream ?? true;
        managerGenerateOpts = {
          ...opts,
          routerParams: {
            ...managerRouterParams,
            ...callRouterParams,
            preferMainstream: effectivePreferMainstream,
            ...(effectivePreferMainstream === false ? {} : { contentIntent: 'general' as const }),
          },
        };
      }

      const result = (await manager.generate(prompt, managerGenerateOpts)) as unknown as Record<string, unknown>;

      // Merge manager usage with the accumulated sub-agent usage so the
      // returned `usage` reflects the entire run (manager + delegates).
      const managerUsage = (result.usage as ResultUsageSnapshot) ?? {};
      const totalUsage: StrategyTotalUsage = {
        promptTokens: (managerUsage.promptTokens ?? 0) + subAgentUsage.promptTokens,
        completionTokens: (managerUsage.completionTokens ?? 0) + subAgentUsage.completionTokens,
        totalTokens: (managerUsage.totalTokens ?? 0) + subAgentUsage.totalTokens,
      };
      accumulateExtraUsage(totalUsage, managerUsage);
      accumulateExtraUsage(totalUsage, subAgentUsage);

      return { ...result, agentCalls, usage: totalUsage };
    },

    stream(prompt, opts) {
      /**
       * For v1: streaming delegates to execute() and wraps the resolved text
       * as a single-chunk async iterable. A future version will stream the
       * manager's output in real-time.
       */
      const resultPromise = this.execute(prompt, opts) as Promise<Record<string, unknown>>;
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
        usage: resultPromise.then((r) => r.usage as StrategyTotalUsage),
        agentCalls: resultPromise.then((r) => (r.agentCalls as AgentCallRecord[] | undefined) ?? []),
      };
    },
  };
}
