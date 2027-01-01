/**
 * @file gmi.ts
 * gmi(): an agent whose sessions are Generalized Mind Instances, built
 * in-process from agent options (docs/GMI.md, "GMIs from agent()"). `agent({ runtime: 'gmi' })`
 * returns the same handle.
 *
 * Construction checks what needs no environment: options the GMI path cannot
 * honour, the cognition profile, the `learning` option, and the `memory.embedding`
 * settings that name their provider. With `learning` on it also builds the
 * agent's learning layer. The persona (with the provider and model it resolves), the
 * prompt engine, utility AI and tool orchestrator the sessions share, and the
 * cognitive memory are built on first use, so an agent made before its keys are
 * set resolves them on its first call; a build that fails is not kept, and the
 * next call builds again.
 *
 * With `memory.store` (which needs the learning option and a key for its brain,
 * `learning.agentKey` or the soul's id)
 * the agent's memory and its learning store share one Brain's adapter, opened on
 * first use, and the Brain keeps each session id's generation, so an id that
 * session.close() ended stays ended across a restart.
 */
import { randomUUID } from 'node:crypto';
import type { Agent, AgentLearning, AgentOptions, AgentSession, AgentSessionOptions, MemoryHookContext, SessionSendOptions } from './agent.js';
// agent.ts imports this module back; each side calls the other only inside functions.
import { loadSoulFromOption } from './agent.js';
import { extractTextFromContent, resolveChainOfThought, type GenerateTextOptions, type GenerateTextResult, type Message, type MessageContent, type TokenUsage } from './generateText.js';
import type { StreamTextResult } from './streamText.js';
import { GMI } from '../cognition/substrate/GMI.js';
import type { GMIBaseConfig, IGMI, ToolCallRequest, ToolCallResult } from '../cognition/substrate/IGMI.js';
import type { IPersonaDefinition } from '../cognition/substrate/personas/IPersonaDefinition.js';
import { InMemoryWorkingMemory } from '../cognition/substrate/memory/InMemoryWorkingMemory.js';
import { StatisticalUtilityAI } from '../cognition/nlp/ai_utilities/StatisticalUtilityAI.js';
import { PromptEngine } from '../core/llm/PromptEngine.js';
import type { PromptEngineConfig } from '../core/llm/IPromptEngine.js';
import type { ChatMessage } from '../core/llm/providers/IProvider.js';
import type { IEmbeddingManager } from '../core/embeddings/IEmbeddingManager.js';
import { ToolPermissionManager } from '../core/tools/permissions/ToolPermissionManager.js';
import { ToolExecutor } from '../core/tools/ToolExecutor.js';
import { ToolOrchestrator } from '../core/tools/ToolOrchestrator.js';
import type { IToolOrchestrator } from '../core/tools/IToolOrchestrator.js';
import type { ITool } from '../core/tools/ITool.js';
import { ExtensionRegistry } from '../extensions/ExtensionRegistry.js';
import { ExtensionManager } from '../extensions/ExtensionManager.js';
import { EXTENSION_KIND_GUARDRAIL, EXTENSION_KIND_TOOL } from '../extensions/types.js';
import type { IGuardrailService } from '../safety/guardrails/IGuardrailService.js';
import { activeGuardrailsOf, assertRequiredGuardrails, withRequiredPosture, type RequiredGuardrailSpec } from '../safety/guardrails/requiredGuardrails.js';
import {
  PremiseContradictionGuardrail,
  createLlmClaimVerifier,
  createLlmDraftEvaluator,
  createPremiseContradictionPack,
  type LlmPremiseCheckerOptions,
  type PremiseClaimVerifier,
  type PremiseContradictionGuardrailOptions,
  type PremiseDraftEvaluator,
} from '../safety/guardrails/builtin/PremiseContradictionGuardrail.js';
import { currentPremiseTurnContext, type PremiseTurnContext } from './runtime/premiseTurnContext.js';
import { createLogger } from '../core/logging/loggerFactory.js';
import { GMIError, GMIErrorCode } from '../core/utils/errors.js';
import { OPTIONS_REFUSED_ON_GMI, refusedOnGmi } from './runtime/unsupportedOptions.js';
import { APPROVAL_GRANTED, askApprovalGate, composeReceivedGate, type ApprovalGateFn } from './runtime/approval-gate.js';
import { runCitationVerification } from './runtime/citationVerification.js';
import { createCompletionGateway, type CompletionAttempt, type CompletionGateway } from './runtime/completionGateway.js';
import { GatewayProviderManager } from './runtime/gatewayProviderManager.js';
import {
  asSpendBudget,
  assertCallWithinBudget,
  bothBudgets,
  callBudget,
  estimateCallCostUSD,
  holdsInMeter,
  outputEstimateTokens,
  promptCharsOf,
  tokensOfChars,
  type HelperCall,
  type SpendBudget,
  type SpendBudgetOptions,
} from './runtime/spendBudget.js';
import { heldAttempt, refusedAttempt } from './runtime/heldAttempt.js';
import { lowerZodToJsonSchema } from '../orchestration/compiler/SchemaLowering.js';
import { adaptTools } from './runtime/toolAdapter.js';
import { withMembers } from './runtime/withMembers.js';
import { LAUNCH_AGENCY_TOOL_NAME, MIN_LAUNCH_TOKENS, resolveLaunchLimits, type AgencyLaunchFrame, type CallerTurnContext, type ToolCallHook } from './runtime/agencyLaunch/types.js';
import { createGmiLaunchTool } from './runtime/agencyLaunch/gmiLaunchTool.js';
import { resolveCognition, type ResolvedCognition } from './runtime/gmiCognition.js';
import { agentStableIdOf, basePrompt, personaFromAgentOptions, stablePersonaIdOf } from './runtime/gmiPersona.js';
import { shareWikiPrompt, wikiPromptOf } from './runtime/wikiPrompt.js';
import { memoryHookContextOf, namedSessionUser, sessionTurnTimeOf } from './runtime/memorySubject.js';
import { warnSoulBesideSystemBlocks, withOneSoulWarning } from './runtime/soulLoadWarning.js';
import { soulLog } from '../cognition/substrate/personas/soulLog.js';
import { soulAgentIdOf, type LoadedSoul } from '../cognition/substrate/personas/SoulLoader.js';
import { credentialsGoWith, modelNamesAnotherProvider } from './runtime/credentialOwner.js';
import { resolveModelOption } from './model.js';
import {
  assertEmbeddingConfig,
  assertMemoryStore,
  createAgentCognitiveMemory,
  embeddingBuiltFor,
  openAgentMemoryBrain,
  type AgentCognitiveMemory,
  type AgentMemoryBrain,
} from './runtime/agentCognitiveMemory.js';
import { generateGmiTurn, sendGmiTurn, streamGmiTurn, TurnLock, untilStopped, type GmiForTurn, type GmiSessionDeps, type GmiTurnContext, type GmiTurnOptions } from './runtime/gmiSession.js';
import { resolveRecallOptions } from './runtime/recallOptions.js';
import type { MemoryRecallConfig } from './types.js';
import { assertTurnGuards, inputDecisionOf } from './runtime/textGuardrails.js';
import { assertRecallConfig } from '../cognition/memory/retrieval/recall/budget.js';
import { recallLog } from '../cognition/memory/retrieval/recall/log.js';
import { endSessionGeneration, readSessionGeneration, sessionGenerationKey, type SessionGeneration } from './runtime/sessionGenerations.js';
import { transcriptToConversation } from './runtime/gmiTranscript.js';
import { SessionHistoryBuffer, SESSION_HISTORY_DEFAULTS } from './sessionHistory.js';
import type { SessionTranscriptMessage } from './sessionTranscript.js';
import { accumulateUsage, createEmptyUsageAggregate } from './runtime/usageAccumulator.js';
import type { AgentOSUsageAggregate, AgentOSUsageLedgerOptions } from './runtime/usageLedger.js';
import { exportAgentConfig, exportAgentConfigJSON } from './agentExportCore.js';
import { controlWarning, getDeferredCapabilities, isMeaningfullyConfigured } from './runtime/lightweightAgentDiagnostics.js';
import { resolveTurnMode } from '../cognition/learning/config.js';
import {
  adoptLearningMemory,
  createLearningLayer,
  forgottenUserCheckOf,
  learningAgentHasLearners,
  learningUserIds,
  learnerSessionIdsOfLayer,
  receiptEraseOfLayer,
  releaseLearningMemory,
  releaseLearningStore,
} from '../cognition/learning/LearningLayer.js';
import { deferLearnerSession } from '../cognition/learning/LearnerSession.js';
import { InMemoryLearningStore } from '../cognition/learning/store/InMemoryLearningStore.js';
import type { LearningStore } from '../cognition/learning/store/LearningStore.js';
import { SqlLearningStore } from '../cognition/learning/store/SqlLearningStore.js';
import type {
  FreezeScope,
  HostLoopName,
  ILearnerSession,
  LearnerContext,
  LearnerKey,
  LearningLayerHandle,
  LoopState,
} from '../cognition/learning/types.js';
import type { ICognitiveMemoryManager } from '../cognition/memory/CognitiveMemoryManager.js';
import { sharedForgottenLedgerOf } from '../cognition/memory/suppression/learnerTombstones.js';
import { setLearnerSessionIds, setReceiptErase, type ReceiptErase } from '../cognition/memory/suppression/deletionReceipt.js';
import {
  registerSessionEvictor,
  registerSessionTraceDropper,
  sessionTurnCheckOf,
  sharedSoulRelationshipContextOf,
  sharedSoulStoreOf,
  type SessionEviction,
} from './runtime/soulStore.js';
import { parseConversationScopeKey } from '../cognition/memory/retrieval/store/conversationScopeKey.js';
import type { MemoryTrace } from '../cognition/memory/core/types.js';
import type { RelationshipDriftInput } from '../cognition/memory/mechanisms/PersonaDriftMechanism.js';
import {
  BrainRelationshipStore,
  InMemoryRelationshipStore,
  RelationshipEngine,
  resolveRelationshipConfig,
  type RelationshipEventInput,
} from '../cognition/relationship/index.js';
import { memoryLog } from '../cognition/memory/log.js';
import { errorFields } from '../core/logging/events.js';
import { settlesWithin } from '../cognition/substrate/shutdownBound.js';
import { routeObserverOf } from './runtime/routeObserver.js';
import { normalizeHexacoTraits } from '../cognition/substrate/personas/hexaco.js';
import { createContentSafeConsole } from '../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('gmi');

/** The options of {@link gmi}: the options of `agent()`. */
export type GmiOptions = AgentOptions;
/** The handle {@link gmi} returns: the `Agent` surface. */
export type GmiHandle = Agent;

/** The deadline of a guard an agent's `guardrails` names, per evaluation; past it the guard blocks. */
const REQUIRED_GUARD_TIMEOUT_MS = 8000;
/** Character cap for the persona description auto-populated into the default premise guardrail. */
const MAX_DEFAULT_PERSONA_CONTEXT_CHARS = 2000;
/**
 * Per-call overrides generate() and stream() accept on the GMI path: the completion options, the route,
 * the step limit, the ledger, the call's stop, budget and usage account, the tool-approval gate `agency()` passes
 * with every call to a member, and `guards`.
 */
const ALLOWED_CALL_OVERRIDES = new Set(['temperature', 'maxTokens', 'topP', 'responseFormat', 'model', 'provider', 'maxSteps', 'usageLedger', '__approvalGate', 'abortSignal', 'budget', 'accountIdOf', 'guards']);
/** Per-call overrides that pick the route, the step limit, the ledger, the stop, the budget, the usage account, the gate or the input guards rather than a completion option. */
const ROUTE_OVERRIDES = new Set(['model', 'provider', 'maxSteps', 'usageLedger', '__approvalGate', 'abortSignal', 'budget', 'accountIdOf', 'guards']);
/** `agent()`'s step limit. */
const DEFAULT_MAX_STEPS = 5;

const GMI_PROMPT_ENGINE_CONFIG: PromptEngineConfig = {
  defaultTemplateName: 'openai_chat',
  availableTemplates: {},
  tokenCounting: { strategy: 'estimated', estimationModel: 'gpt-3.5-turbo' },
  // Truncation only: no utility AI is passed, and no summary is made by a model call.
  historyManagement: { defaultMaxMessages: 100_000, maxTokensForHistory: 120_000, summarizationTriggerRatio: 0, preserveImportantMessages: true },
  contextManagement: { maxRAGContextTokens: 1500, summarizationQualityTier: 'balanced', preserveSourceAttributionInSummary: true },
  contextualElementSelection: { maxElementsPerType: {}, defaultMaxElementsPerType: 3, priorityResolutionStrategy: 'highest_first', conflictResolutionStrategy: 'skip_conflicting' },
  performance: { enableCaching: false, cacheTimeoutSeconds: 60 },
} as PromptEngineConfig;

/**
 * A memoised async build that is not kept when it fails: the next call after a
 * rejection builds again, so one transient failure does not fail every later
 * call.
 */
function retryingOnce<T, Args extends unknown[] = []>(
  build: (...args: Args) => Promise<T>,
): { get(...args: Args): Promise<T>; peek(): Promise<T> | undefined } {
  let pending: Promise<T> | undefined;
  return {
    get(...args) {
      if (!pending) {
        const attempt = build(...args);
        pending = attempt;
        attempt.catch(() => {
          if (pending === attempt) pending = undefined;
        });
      }
      return pending;
    },
    peek: () => pending,
  };
}

/** The deletion manager needs a vector-store dimension even when it only removes stored material. */
const LEGACY_DELETION_EMBEDDER: IEmbeddingManager = {
  initialize: async () => undefined,
  generateEmbeddings: async () => {
    throw new Error('The legacy deletion manager only removes traces.');
  },
  getEmbeddingModelInfo: async () => undefined,
  getEmbeddingDimension: async () => 1,
  checkHealth: async () => ({ isHealthy: false }),
};

/**
 * `messages` with `text` first in the system prompt: before the first system
 * message's content, joined by a blank line, or as a system message of its
 * own when the prompt has none.
 */
function withLeadingSystemText(messages: ChatMessage[], text: string): ChatMessage[] {
  const first = messages[0];
  if (first?.role !== 'system') return [{ role: 'system', content: text }, ...messages];
  const content = first.content;
  if (typeof content === 'string') return [{ ...first, content: content ? `${text}\n\n${content}` : text }, ...messages.slice(1)];
  if (Array.isArray(content)) return [{ ...first, content: [{ type: 'text', text }, ...content] }, ...messages.slice(1)];
  return [{ ...first, content: text }, ...messages.slice(1)];
}

/**
 * A tool registry that leaves out the tools ToolExecutor registers from its own
 * constructor (the built-in getCurrentDateTime), so a tool-less agent offers the
 * model no tools and an agent tool of the same name is the only one.
 * The constructor starts that registration without waiting for it, so skipping
 * it here needs no wait for it before the agent's tools register.
 */
class AgentToolRegistry extends ExtensionRegistry<ITool> {
  /** False while the executor's constructor registers its built-ins. */
  acceptsRegistrations = false;

  override async register(...args: Parameters<ExtensionRegistry<ITool>['register']>): Promise<void> {
    if (!this.acceptsRegistrations) return;
    return super.register(...args);
  }
}

function toolExecutorWithoutBuiltIns(): ToolExecutor {
  const registry = new AgentToolRegistry(EXTENSION_KIND_TOOL);
  const executor = new ToolExecutor(undefined, undefined, registry);
  registry.acceptsRegistrations = true;
  return executor;
}

/** A call answered without running its tool: the model is told why. */
function skippedCall(req: ToolCallRequest, reason: string): ToolCallResult {
  return { toolCallId: req.id, toolName: req.name, output: { skipped: true, reason }, isError: true, errorDetails: { message: `Skipped: ${reason}` } };
}

/**
 * Every GMI's tool orchestrator: the shared one, seen through the turn that runs (read with `turnOf()`, since a
 * session's GMI is built once and serves many turns). A seat's turn lists only its tool names and answers a call to any
 * other with `{ skipped: true, reason: 'not available in this seat' }` before any hook runs. The hooks the turn carries
 * (a launching turn's) run before the agent's own `onBeforeToolExecution`, outermost first: `null` from any skips the
 * tool, returned arguments replace the call's, and a hook that throws, or resolves with no result to read arguments
 * from, is warned about and the call goes on with the arguments it had. The turn's approval gate, else the one the GMI
 * was built with, is then asked about a tool the orchestrator has, with the arguments the hooks left; anything but the
 * exact approval skips the tool, and the model is told why. Every call passed on carries `callerTurn`: the gate, the
 * budget, the explicit user, the names, the hooks (the carried ones, then the agent's) and this view's own
 * `processToolCall`, through which the step gate runs each step of a composed tool. It carries the turn's stop too: once
 * the turn has stopped, a call runs no further hook and asks no gate, so no one is asked about a call that cannot run,
 * and the orchestrator refuses it (`STEP_ABORTED`), as it refuses a call whose turn stopped while its approval was
 * pending; nothing runs either way. A seat's call keeps the session data the GMI gave it, the frozen copy of the seat's
 * frame (`sessionData.agencyLaunch`) among it, which a launch from that call nests under.
 */
function hookTools(
  base: IToolOrchestrator,
  hook: AgentOptions['onBeforeToolExecution'],
  step: { index: number },
  turnOf: () => GmiTurnContext,
  buildGate?: ApprovalGateFn,
): IToolOrchestrator {
  const visible = <T extends { name: string }>(tools: T[]): T[] => {
    const names = turnOf().toolNames;
    return names ? tools.filter((tool) => names.has(tool.name)) : tools;
  };
  // The place of the next call in its step, as the guards' tool-call stage numbers it: counted from 0 in each step of
  // each turn (a session's GMI serves many turns, and each turn's steps count from 0).
  const judged: { turn: GmiTurnContext | undefined; step: number; next: number } = { turn: undefined, step: -1, next: 0 };
  const processToolCall: IToolOrchestrator['processToolCall'] = async (details) => {
    const turn = turnOf();
    const req = details.toolCallRequest;
    if (turn.toolNames && !turn.toolNames.has(req.name)) return skippedCall(req, 'not available in this seat');
    // The turn's stop, with the one the call carries: the GMI's own turn stop, or a composed tool's step's.
    const stop = turn.abortSignal;
    const signal = stop && details.signal ? AbortSignal.any([details.signal, stop]) : (stop ?? details.signal);
    // The tool-call stage of the turn's guards, before any hook and on the arguments the model sent: a refused call
    // is not run, and the refusal is its result. A call of a stopped turn is not judged: the orchestrator refuses it.
    if (turn.judgeToolCall && !signal?.aborted) {
      if (judged.turn !== turn || judged.step !== step.index) {
        judged.turn = turn;
        judged.step = step.index;
        judged.next = 0;
      }
      const index = judged.next;
      judged.next += 1;
      const refusal = await untilStopped(
        turn.judgeToolCall({ name: req.name, args: req.arguments ?? {}, step: step.index, index, registered: Boolean(await base.getTool(req.name)) }),
        signal,
      );
      if (refusal) {
        const reasonCode = refusal.result.reasonCode;
        return {
          toolCallId: req.id,
          toolName: req.name,
          output: refusal.result,
          isError: true,
          errorDetails: { message: refusal.error, ...(reasonCode !== undefined ? { reasonCode } : {}) },
        };
      }
    }
    const hooks: ToolCallHook[] = [...(turn.toolHooks ?? []), ...(hook ? [hook] : [])];
    let args = (req.arguments ?? {}) as Record<string, unknown>;
    for (const run of hooks) {
      // Once the turn has stopped, no hook runs: the orchestrator refuses the call.
      if (signal?.aborted) break;
      try {
        // The turn's stop ends the wait for a hook, so a hook that never answers does not hold the session.
        const hookResult = await untilStopped(Promise.resolve(run({ name: req.name, args, id: req.id, step: step.index })), signal);
        if (hookResult === null) {
          return { toolCallId: req.id, toolName: req.name, output: { skipped: true }, isError: true, errorDetails: { message: 'Skipped by onBeforeToolExecution hook' } };
        }
        args = hookResult.args;
      } catch (hookError) {
        // Stopped while the hook ran: no other hook runs, and the orchestrator refuses the call.
        if (signal?.aborted) break;
        console.warn('[agentos] onBeforeToolExecution hook error:', hookError);
      }
    }
    const gate = turn.approvalGate ?? buildGate;
    // A tool the orchestrator does not have is reported by it without asking anyone, and so is a call whose turn has
    // stopped: the orchestrator refuses it (STEP_ABORTED).
    if (gate && (await base.getTool(req.name)) && !signal?.aborted) {
      const verdict = await askApprovalGate(gate, { name: req.name, args: args ?? {}, id: req.id, step: step.index });
      if (verdict !== APPROVAL_GRANTED) return skippedCall(req, verdict.reason);
    }
    const callerTurn: CallerTurnContext = {
      ...(gate ? { approvalGate: gate } : {}),
      ...(turn.budget ? { budget: turn.budget } : {}),
      ...(turn.providerUserId !== undefined ? { providerUserId: turn.providerUserId } : {}),
      ...(turn.withholdUserId ? { withholdUserId: true as const } : {}),
      ...(turn.toolNames ? { toolNames: turn.toolNames } : {}),
      toolHooks: hooks,
      dispatch: processToolCall,
    };
    return base.processToolCall({
      ...details,
      toolCallRequest: { ...req, arguments: args },
      ...(signal ? { signal } : {}),
      callerTurn,
    });
  };
  return withMembers(base, {
    processToolCall,
    listAvailableTools: async (context?: Parameters<IToolOrchestrator['listAvailableTools']>[0]) => visible(await base.listAvailableTools(context)),
    ...(typeof base.listDiscoveredTools === 'function'
      ? {
          listDiscoveredTools: async (...args: Parameters<NonNullable<IToolOrchestrator['listDiscoveredTools']>>) =>
            visible(await base.listDiscoveredTools!(...args)),
        }
      : {}),
  });
}

/**
 * The agent's completion gateway. The GMI's route carries its own `onFallback`
 * (a trace entry), which replaces a gateway default, so the agent's
 * `onFallback` is called beside it, as `onFallback(error, provider)`; a
 * listener that throws is warned about and never fails the hop.
 */
function gatewayFor(opts: AgentOptions): CompletionGateway {
  const base = createCompletionGateway({
    // The agent's key and base URL are for its provider: a call that names
    // another provider (generate()'s and stream()'s `provider` and `model`)
    // runs on that provider's own credentials.
    providerId: opts.provider,
    modelId: opts.model,
    apiKey: opts.apiKey,
    baseUrl: opts.baseUrl,
    fallbackProviders: opts.fallbackProviders,
    policyTier: opts.policyTier,
    router: opts.router,
    routerParams: opts.routerParams,
    hostPolicy: opts.hostPolicy,
  });
  const listener = opts.onFallback;
  if (!listener) return base;
  return {
    stream: base.stream,
    schemaInstruction: base.schemaInstruction,
    schemaPayload: base.schemaPayload,
    toolsSentWithSchema: base.toolsSentWithSchema,
    responseFormatReplacedWithSchema: base.responseFormatReplacedWithSchema,
    requestWrittenByProvider: base.requestWrittenByProvider,
    resolve: (route, after, failure) =>
      base.resolve(
        {
          ...route,
          onFallback: (info) => {
            route.onFallback?.(info);
            try {
              listener(info.error, info.to);
            } catch (listenerError) {
              console.warn('[agentos] onFallback listener error:', listenerError);
            }
          },
        },
        after,
        failure,
      ),
  };
}

function mergeLedger(...parts: Array<AgentOSUsageLedgerOptions | undefined>): AgentOSUsageLedgerOptions | undefined {
  const merged: AgentOSUsageLedgerOptions = Object.assign({}, ...parts.filter(Boolean));
  return Object.keys(merged).length > 0 ? merged : undefined;
}

async function recordedUsage(ledger: AgentOSUsageLedgerOptions | undefined, sessionId?: string): Promise<AgentOSUsageAggregate | undefined> {
  // Imported on use, as agent() imports it: the ledger reads files.
  const { getRecordedAgentOSUsage, usageLedgerInEffect } = await import('./runtime/usageLedger.js');
  if (!usageLedgerInEffect(ledger)) return undefined;
  return getRecordedAgentOSUsage({ enabled: ledger?.enabled, path: ledger?.path, ledger: ledger?.ledger, sessionId });
}

/** What every GMI of the agent shares, built on first use. */
interface Shared {
  /** The agent's persona: its cognition profile, its provider and model. */
  persona: IPersonaDefinition;
  /** The persona `generate()` and `stream()` run on: the light profile. */
  lightPersona: IPersonaDefinition;
  promptEngine: PromptEngine;
  utilityAI: StatisticalUtilityAI;
  tools: IToolOrchestrator;
}

/** What the agent's extension packs gave it, once loaded. */
interface LoadedExtensions {
  /** The manager the packs were loaded with, which keeps them active for the life of the agent. */
  manager: ExtensionManager;
  /** The tools the packs registered. */
  tools: ITool[];
  /** The guardrails the packs registered, a guard `guardrails` names under its required posture. */
  guards: IGuardrailService[];
}

/**
 * The guards an agent's `guardrails` option names, as the full runtime's `requiredGuardrails` writes them: each id
 * with the stages its lists name. A plain list is the output list, as `agency()` reads it.
 *
 * @throws {GMIError} `GMIErrorCode.CONFIGURATION_ERROR` (`SYS_CONFIGURATION_ERROR`) for an entry that is not a
 *   non-empty string: it names no guard, so the requirement it stands for could never be met.
 */
function requiredGuardsOf(guardrails: AgentOptions['guardrails']): RequiredGuardrailSpec[] {
  if (!guardrails) return [];
  const lists: { input?: string[]; output?: string[] } = Array.isArray(guardrails) ? { output: guardrails } : guardrails;
  const stages = new Map<string, Set<'input' | 'output'>>();
  for (const stage of ['input', 'output'] as const) {
    for (const [position, id] of (lists[stage] ?? []).entries()) {
      if (typeof id !== 'string' || !id.trim()) {
        throw new GMIError(
          `gmi(): guardrails.${stage}[${position}] names no guard: each entry is the id of a guardrail an extension pack registers.`,
          GMIErrorCode.CONFIGURATION_ERROR,
          { option: 'guardrails', stage, position },
        );
      }
      const named = stages.get(id) ?? new Set<'input' | 'output'>();
      named.add(stage);
      stages.set(id, named);
    }
  }
  return [...stages].map(([id, named]) => ({ id, stages: [...named], timeoutMs: REQUIRED_GUARD_TIMEOUT_MS }));
}

function boundPersonaContext(text: string): string {
  if (text.length <= MAX_DEFAULT_PERSONA_CONTEXT_CHARS) return text;
  const suffix = '\n...[truncated]';
  return `${text.slice(0, MAX_DEFAULT_PERSONA_CONTEXT_CHARS - suffix.length)}${suffix}`;
}

function defaultPersonaContextOf(opts: AgentOptions, soul: LoadedSoul | null): string | undefined {
  // When systemBlocks are supplied they replace the assembled prompt whole (matching basePrompt()).
  if (Array.isArray(opts.systemBlocks) && opts.systemBlocks.length > 0) {
    const blocks = opts.systemBlocks
      .map((block) => (typeof block?.text === 'string' ? block.text.trim() : ''))
      .filter(Boolean);
    if (blocks.length > 0) return boundPersonaContext(blocks.join('\n\n'));
  }
  const parts: string[] = [];
  const name = opts.name?.trim() || soul?.frontmatter.name?.trim();
  if (name) parts.push(`Name: ${name}`);
  const role = soul?.frontmatter.role?.trim();
  if (role) parts.push(`Role: ${role}`);
  const soulBody = soul?.soulContent?.trim();
  if (soulBody) parts.push(soulBody);
  const styleBody = soul?.styleContent?.trim();
  if (styleBody) parts.push(styleBody);
  const instructions = opts.instructions?.trim();
  if (instructions) parts.push(instructions);
  if (parts.length === 0) return undefined;
  return boundPersonaContext(parts.join('\n\n'));
}

/**
 * Resolves the LLM routing and credential options for the auto-attached premise verifier.
 *
 * Four routing branches apply in precedence order:
 * 1. Both `explicitLlm.provider` and `explicitLlm.model` set: use the explicit pair verbatim.
 * 2. Only `explicitLlm.provider` set: inherit the agent's model only when providers match.
 * 3. Only `explicitLlm.model` set: if the model carries a different provider's prefix, resolve
 *    that prefixed provider instead of inheriting the agent's; otherwise inherit the agent's provider.
 * 4. Neither set: prefer the turn's actual serving hop (`turnRoute`, after router/fallback) when
 *    present, else inherit the agent's resolved `{ provider, model }`.
 *
 * Credential isolation: `opts.apiKey` and `opts.baseUrl` are owned by the raw `{ provider, model }`
 * on `opts` (never a prefix-redirected provider) and are inherited only when `credentialsGoWith()`
 * confirms the verifier's target resolves to that same owning provider.
 */
function resolveDefaultPremiseLlm(
  opts: AgentOptions,
  explicitLlm?: LlmPremiseCheckerOptions,
  turnRoute?: Pick<PremiseTurnContext, 'providerId' | 'modelId'>,
): LlmPremiseCheckerOptions {
  let agentProvider: string | undefined;
  let agentModel: string | undefined;
  try {
    const resolved = resolveModelOption(
      { provider: opts.provider, model: opts.model, baseUrl: opts.baseUrl },
      'text',
    );
    agentProvider = resolved.providerId;
    agentModel = resolved.modelId;
  } catch {
    agentProvider = opts.provider;
    agentModel = opts.model;
  }

  let provider = explicitLlm?.provider?.trim() || undefined;
  let model = explicitLlm?.model?.trim() || undefined;

  if (provider && !model) {
    if (agentProvider && agentModel && provider.toLowerCase() === agentProvider.toLowerCase()) {
      model = agentModel;
    }
  } else if (!provider && model) {
    if (agentProvider && modelNamesAnotherProvider(agentProvider, model)) {
      try {
        const resolved = resolveModelOption({ model }, 'text');
        provider = resolved.providerId;
        model = resolved.modelId;
      } catch {
        // Leave model as given for resolveJudgeLlm to validate.
      }
    } else if (agentProvider) {
      provider = agentProvider;
    }
  } else if (!provider && !model) {
    if (turnRoute?.providerId && turnRoute?.modelId) {
      provider = turnRoute.providerId;
      model = turnRoute.modelId;
    } else if (agentProvider && agentModel) {
      provider = agentProvider;
      model = agentModel;
    } else if (agentProvider && agentProvider.toLowerCase() === 'openai') {
      provider = agentProvider;
    }
  }

  const inheritCreds =
    provider !== undefined || model !== undefined
      ? credentialsGoWith(
          { provider: opts.provider, model: opts.model },
          { provider, model },
        )
      : true;

  const apiKey = explicitLlm?.apiKey ?? (inheritCreds ? opts.apiKey : undefined);
  const baseUrl = explicitLlm?.baseUrl ?? (inheritCreds ? opts.baseUrl : undefined);

  return {
    ...(explicitLlm ?? {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    fallbackProviders: explicitLlm?.fallbackProviders ?? [],
  };
}

function resolveEffectivePremiseLlm(
  opts: AgentOptions,
  explicitLlm: LlmPremiseCheckerOptions | undefined,
  fallbackAccounting: Pick<PremiseTurnContext, 'budget' | 'usageLedger' | 'accountIdOf'>,
  explicitBudget: SpendBudget | undefined,
): LlmPremiseCheckerOptions | undefined {
  const turnCtx = currentPremiseTurnContext();
  const activeTurnBudget = turnCtx?.budget ?? fallbackAccounting.budget;
  // Preserve active turn/seat+agent spend limits alongside any explicit verifier budget.
  const effectiveBudget =
    explicitBudget && activeTurnBudget
      ? bothBudgets(explicitBudget, activeTurnBudget)
      : (explicitBudget ?? activeTurnBudget);
  const effectiveLedger = explicitLlm?.usageLedger ?? turnCtx?.usageLedger ?? fallbackAccounting.usageLedger;
  const effectiveAccount = explicitLlm?.accountIdOf ?? turnCtx?.accountIdOf ?? fallbackAccounting.accountIdOf;
  const turnOnUsage = turnCtx?.onUsage;
  const explicitOnUsage = explicitLlm?.onUsage;
  const effectiveOnUsage =
    turnOnUsage || explicitOnUsage
      ? (usage: TokenUsage) => {
          turnOnUsage?.(usage);
          explicitOnUsage?.(usage);
        }
      : undefined;
  const hasTurnRoute = Boolean(turnCtx?.providerId && turnCtx?.modelId);
  const hasAccounting =
    effectiveBudget !== undefined ||
    effectiveLedger !== undefined ||
    effectiveAccount !== undefined ||
    effectiveOnUsage !== undefined;
  if (!hasTurnRoute && !hasAccounting) {
    return undefined;
  }
  const dynamicLlm = resolveDefaultPremiseLlm(
    opts,
    explicitLlm,
    hasTurnRoute ? { providerId: turnCtx?.providerId, modelId: turnCtx?.modelId } : undefined,
  );
  return {
    ...dynamicLlm,
    ...(effectiveBudget !== undefined ? { budget: effectiveBudget } : {}),
    ...(effectiveLedger !== undefined ? { usageLedger: effectiveLedger } : {}),
    ...(effectiveAccount !== undefined ? { accountIdOf: effectiveAccount } : {}),
    ...(effectiveOnUsage ? { onUsage: effectiveOnUsage } : {}),
  };
}

function buildDefaultPremiseGuardrail(
  opts: AgentOptions,
  soul: LoadedSoul | null,
  explicit: PremiseContradictionGuardrailOptions | undefined,
  fallbackAccounting: Pick<PremiseTurnContext, 'budget' | 'usageLedger' | 'accountIdOf'>,
): PremiseContradictionGuardrail {
  const personaContext =
    explicit?.personaContext !== undefined ? explicit.personaContext : defaultPersonaContextOf(opts, soul);

  // Branch A: Legacy custom single-stage checker without a two-stage claimVerifier.
  if (explicit?.checker && !explicit?.claimVerifier) {
    const options: PremiseContradictionGuardrailOptions = {
      ...explicit,
      mode: explicit.mode ?? 'sanitize',
      triggerMode: explicit.triggerMode ?? 'cue-gated',
      failOpen: explicit.failOpen ?? true,
      ...(personaContext !== undefined ? { personaContext } : {}),
      checker: explicit.checker,
    };
    return new PremiseContradictionGuardrail(options);
  }

  // Branch B: Default and tuned two-stage path (leave `options.checker` unset so concurrent preflight
  // and programmatic contradictingQuote verification remain active by default).
  const staticLlm = resolveDefaultPremiseLlm(opts, explicit?.llm);
  // Validate static judge selection eagerly so invalid explicit premiseGuard.llm configs fail fast.
  const staticClaimVerifier = !explicit?.claimVerifier ? createLlmClaimVerifier(staticLlm) : undefined;
  const staticDraftEvaluator = !explicit?.draftEvaluator ? createLlmDraftEvaluator(staticLlm) : undefined;
  // Materialize explicit verifier budget once so SpendBudgetOptions accumulates across turns.
  const explicitBudget = asSpendBudget(explicit?.llm?.budget);

  const claimVerifier: PremiseClaimVerifier =
    explicit?.claimVerifier ??
    (async (input) => {
      const effectiveLlm = resolveEffectivePremiseLlm(opts, explicit?.llm, fallbackAccounting, explicitBudget);
      if (!effectiveLlm) return staticClaimVerifier!(input);
      return createLlmClaimVerifier(effectiveLlm)(input);
    });

  const draftEvaluator: PremiseDraftEvaluator =
    explicit?.draftEvaluator ??
    (async (input) => {
      const effectiveLlm = resolveEffectivePremiseLlm(opts, explicit?.llm, fallbackAccounting, explicitBudget);
      if (!effectiveLlm) return staticDraftEvaluator!(input);
      return createLlmDraftEvaluator(effectiveLlm)(input);
    });

  const { checker: _ignoredChecker, ...restExplicit } = explicit ?? {};
  const options: PremiseContradictionGuardrailOptions = {
    ...restExplicit,
    mode: explicit?.mode ?? 'sanitize',
    triggerMode: explicit?.triggerMode ?? 'cue-gated',
    failOpen: explicit?.failOpen ?? true,
    ...(personaContext !== undefined ? { personaContext } : {}),
    claimVerifier,
    draftEvaluator,
  };
  return new PremiseContradictionGuardrail(options);
}

/** One GMI and the hook that hands it each turn's prompt and memory context. */
interface BuiltGmi {
  gmi: IGMI;
  prepare(context: GmiTurnContext): void;
}

interface SessionEntry {
  session: AgentSession;
  userId: string;
  /** Closes the session as `close()` does, without ending its id's memory: `agent.close()` closes its sessions so. */
  shutdown(): Promise<void>;
}

/** A session's end of its id's generation, recorded once: `get()` records it (again after a failure), `peek()` is the attempt under way. */
interface GenerationEnd {
  get(): Promise<void>;
  peek(): Promise<void> | undefined;
}

/** The session options gmi() reads beside the public ones: `__seat`, set only by a seat (sessionSeat(), launch_agency). */
interface SeatSessionOptions extends AgentSessionOptions {
  /**
   * The session's memory is scoped to itself and it has no learner. `withholdUserId`: the turn that launched the seat
   * sent its provider no end-user id, so the seat's turns send none either.
   */
  __seat?: { memoryScope: 'session'; learner: 'none'; withholdUserId?: true };
}

/** The keys a seat puts on its session's sends (sessionSeat.ts), beside the public ones. */
interface SeatSendKeys {
  __approvalGate?: ApprovalGateFn;
  __toolNames?: ReadonlySet<string>;
  __toolHooks?: readonly ToolCallHook[];
  __launchFrame?: AgencyLaunchFrame;
  /** Receives the usage of the send's turn once it ends, failed or not, and any usage reported for it later. */
  __onUsage?: (usage: TokenUsage) => void;
}

/** A hook that skips every tool call: what hooks a send carries in a shape no hook can be read from become. */
const skipEveryCall: ToolCallHook = async () => null;

/**
 * A seat's tool names as its send carries them: a set (from any realm, so its string tag is read, and its `has` is
 * checked, since a tag alone proves nothing). Anything else present names no tool, so the turn lists and runs none, and
 * is warned about: a seat's names are its limit, and a turn must not run every tool for want of them.
 */
function receivedToolNames(value: unknown): ReadonlySet<string> {
  const isSet =
    value instanceof Set ||
    (typeof (value as { has?: unknown } | null)?.has === 'function' && Object.prototype.toString.call(value) === '[object Set]');
  if (isSet) return value as ReadonlySet<string>;
  console.warn("[agentos] gmi(): a send's __toolNames is not a Set; the turn lists and runs no tool.");
  return new Set<string>();
}

/**
 * A seat's carried hooks as its send carries them: a list of functions. Anything else present becomes one hook that
 * skips every call, and is warned about: the carried hooks may refuse a call, and a turn must not run it for want of
 * them.
 */
function receivedToolHooks(value: unknown): readonly ToolCallHook[] {
  if (Array.isArray(value) && value.every((hook) => typeof hook === 'function')) return value as ToolCallHook[];
  console.warn("[agentos] gmi(): a send's __toolHooks is not a list of functions; every tool call of the turn is skipped.");
  return [skipEveryCall];
}

/** The turn options a seat's send carries. */
function seatTurnOf(sendOpts: unknown): Pick<GmiTurnOptions, 'approvalGate' | 'toolNames' | 'toolHooks' | 'launchFrame'> {
  const keys = (sendOpts ?? {}) as SeatSendKeys;
  // A gate that is present but not a function refuses every tool, as a gate received from a parent agency does; names
  // and hooks in another shape fail closed the same way.
  const gate = composeReceivedGate(keys.__approvalGate);
  const frame = keys.__launchFrame;
  return {
    ...(gate ? { approvalGate: gate } : {}),
    ...(keys.__toolNames !== undefined ? { toolNames: receivedToolNames(keys.__toolNames) } : {}),
    ...(keys.__toolHooks !== undefined ? { toolHooks: receivedToolHooks(keys.__toolHooks) } : {}),
    // A launched team's seat: the frame its turn's calls carry, copied as the send gave it.
    ...(frame && typeof frame.launchId === 'string' && typeof frame.role === 'string' && typeof frame.depth === 'number'
      ? { launchFrame: { launchId: frame.launchId, role: frame.role, depth: frame.depth } }
      : {}),
  };
}

/** The roles a GMI session's history carries; `transcriptToConversation` reads a row of any other role as a reply. */
const RESEED_ROLES: ReadonlySet<unknown> = new Set(['user', 'assistant', 'tool']);

/**
 * Refuses a reseed snapshot that holds a row whose role a GMI session does not carry (a `system` row, which the type
 * forbids but JavaScript can pass), naming the first such row's index and role, in the form of the history's own
 * pairing check. Such a row would reach the model as the agent's own reply.
 *
 * @param snapshot - The rows the caller passed to `reseed()`.
 * @throws {Error} `reseed rejected: ...` when a row's role is not `user`, `assistant` or `tool`.
 */
function refuseUncarriedRows(snapshot: readonly SessionTranscriptMessage[]): void {
  for (let index = 0; index < snapshot.length; index += 1) {
    const role = (snapshot[index] as { role?: unknown } | null | undefined)?.role;
    if (!RESEED_ROLES.has(role)) {
      throw new Error(
        `reseed rejected: the message at index ${index} has role '${String(role)}'; a GMI session carries user, assistant and tool messages only`,
      );
    }
  }
}

/** What a gmi() agent's options say about the loops its GMIs run, for the learning layer's manifest. */
function hostLoopsOf(cognition: ResolvedCognition, retrieves: boolean): Partial<Record<HostLoopName, LoopState>> {
  const off = (detail: string): LoopState => ({ live: false, detail });
  const memory = Boolean(cognition.memory);
  const store = cognition.memory ? cognition.memory.store : undefined;
  // An empty preset list expands to no metaprompt, so none runs.
  const metaprompts = cognition.metaprompts === 'all' || (Array.isArray(cognition.metaprompts) && cognition.metaprompts.length > 0);
  return {
    memory: memory ? { live: true } : off('memory is off'),
    memory_mechanisms: cognition.mechanisms ? { live: true } : off(memory ? 'the mechanisms are off' : 'memory is off'),
    memory_observer_reflector: off('gmi() builds memory without an observer or a reflector'),
    memory_store: !memory
      ? off('memory is off')
      : store
        ? { live: true, detail: 'path' in store ? 'a SQLite file (memory.store.path)' : "the host's storage adapter (memory.store.adapter)" }
        : off('memory lives in process memory'),
    sentiment: cognition.sentiment ? { live: true } : off('sentiment tracking is off'),
    metaprompts: metaprompts ? { live: true } : off('no metaprompt preset'),
    emergent_tools: off('gmi() builds no emergent engine'),
    self_improvement_tools: off('gmi() registers no self-improvement tool'),
    forged_code_executor: off('gmi() builds no emergent engine'),
    hitl: off('gmi() applies no hitl setting'),
    tool_policy: off("the tool-policy switch runs in the full runtime's turn pipeline"),
    rag: retrieves ? { live: true, detail: 'rag.retrievalAugmentor' } : off('no rag.retrievalAugmentor'),
  };
}

/**
 * The learning host calls of a `gmi()` agent: the layer's, with the agent's key and namespace filled in. A call that
 * names a user needs the agent's key. A freeze or a suspension with no user covers the agent: by its key, or, for an
 * agent with none, everything its layer serves, since such an agent has no durable store and its store is its own.
 * Each member is `async`, so a key it lacks rejects the call rather than throwing at it.
 *
 * @param agent - The agent's key, resolved at each call as the agent's sessions resolve their learners' key, and its
 *   namespace.
 * @param beforeForget - Runs before `forgetUser`: with `memory.store`, it hands the layer the agent's memory.
 * @param running - Holds each call until it settles: `agent.close()` lets the calls already running finish before it
 *   closes the memory and the Brain they run on.
 * @param engine - The relationship engine to erase through. A souled agent handles that deletion itself.
 *
 * Beside the calls, the layer's deletion under a receipt is recorded for the calls object (`setReceiptErase`), with
 * the same `beforeForget` and the same hold: a souled agent's deletion, which writes the person's tombstone itself,
 * runs it so that the layer does not write that tombstone again. So is the reader of a user's learner session and
 * conversation ids (`setLearnerSessionIds`), which that deletion tombstones as the person's sessions.
 */
function learningHostCalls(
  layer: LearningLayerHandle,
  agent: { agentKey: () => Promise<string | undefined>; namespace: string },
  beforeForget?: () => Promise<void>,
  running?: Set<Promise<unknown>>,
  engine?: RelationshipEngine,
): AgentLearning {
  const learnerOf = async (userId: string, call: string): Promise<LearnerKey> => {
    const agentKey = await agent.agentKey();
    if (!agentKey) {
      throw new Error(`gmi(): agent.learning.${call} names a learner, and this agent has no stable key: set learning.agentKey or give the agent a name.`);
    }
    return { namespace: agent.namespace, agentKey, userId };
  };
  const scopeOf = async (target: { userId?: string } | undefined, call: string): Promise<FreezeScope> => {
    if (target?.userId !== undefined) return { learner: await learnerOf(target.userId, call) };
    const agentKey = await agent.agentKey();
    return agentKey ? { agentKey } : { scope: 'all' };
  };
  const calls: AgentLearning = {
    manifest: () => layer.manifest(),
    freeze: async (target, by) => layer.freeze(await scopeOf(target, 'freeze'), by),
    unfreeze: async (target) => layer.unfreeze(await scopeOf(target, 'unfreeze')),
    suspend: async (target, by) => layer.suspend(await scopeOf(target, 'suspend'), by),
    unsuspend: async (target) => layer.unsuspend(await scopeOf(target, 'unsuspend')),
    operatorSet: async ({ userId, traits, by, note }) =>
      layer.operatorSet({ learner: await learnerOf(userId, 'operatorSet'), traits, by, ...(note !== undefined ? { note } : {}) }),
    revert: async (ledgerId, by) => layer.revert(ledgerId, by),
    exportLearnedState: async (userId) => layer.exportLearnedState(await learnerOf(userId, 'exportLearnedState')),
    importLearnedState: async (doc, target) =>
      layer.importLearnedState(doc, target ? await learnerOf(target.userId, 'importLearnedState') : undefined),
    forgetUser: async (userId) => {
      await beforeForget?.();
      const report = await layer.forgetUser(userId, { namespace: agent.namespace });
      if (!engine) return report;
      // The tombstone now blocks new writes. Let writes already started finish before erasing their rows.
      const store = 'relationship store';
      try {
        await engine.drainWrites(userId);
        const { snapshotsDeleted, eventsDeleted } = await engine.eraseUser(userId);
        report.stores.push({ store, reached: true, deleted: snapshotsDeleted + eventsDeleted });
      } catch (error) {
        report.stores.push({ store, reached: false, reason: error instanceof Error ? error.message : String(error) });
      }
      return report;
    },
  };
  const layerErase = receiptEraseOfLayer(layer, agent.namespace);
  const erase: ReceiptErase | undefined = layerErase
    ? async (userId, receipt) => {
        await beforeForget?.();
        return layerErase(userId, receipt);
      }
    : undefined;
  const sessionIds = learnerSessionIdsOfLayer(layer, agent.namespace);
  if (!running) {
    if (erase) setReceiptErase(calls, erase);
    if (sessionIds) setLearnerSessionIds(calls, sessionIds);
    return calls;
  }
  /** The call, held until it settles. */
  const hold = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => (...args: A): Promise<R> => {
    const run = call(...args);
    running.add(run);
    void run.then(
      () => running.delete(run),
      () => running.delete(run),
    );
    return run;
  };
  const held: Record<string, unknown> = {};
  for (const [name, call] of Object.entries(calls) as Array<[string, (...args: unknown[]) => Promise<unknown>]>) {
    held[name] = hold(call);
  }
  if (erase) setReceiptErase(held, hold(erase));
  if (sessionIds) setLearnerSessionIds(held, hold(sessionIds));
  return held as unknown as AgentLearning;
}

/**
 * An agent whose sessions are GMIs (docs/GMI.md, "GMIs from agent()").
 *
 * @param opts - The options of `agent()`. `voice`, `avatar` and `channels` throw an `AgentOptionUnsupportedError`
 *   when set, naming the runtime that applies each; a config that sets only `enabled: false` is unset. `extensions`
 *   loads the agent's extension packs on first use: their tools join the agent's and their guardrails judge every
 *   turn. `rag.retrievalAugmentor` is the augmentor every GMI of the agent retrieves with. `budget` checks every completion call a GMI makes, a seat's
 *   turn's beside the budget its team's call carries (docs/GMI.md, "Spend budget").
 * @returns The `Agent` surface: `generate`, `stream`, `session`, `usage`, `close`, `export`.
 * @throws {AgentOptionUnsupportedError} At construction: `voice`, `avatar` or `channels` set.
 * @throws {Error} At construction, naming the option: an unknown cognition profile or metaprompt preset, a
 *   `learning` value of the wrong type or an unknown `learning.mode`, or a
 *   `memory.embedding` that names a provider without embeddings, a model that
 *   does not resolve, or a dimension that is not a positive integer or not known.
 *   No environment is read here: the provider and model resolve on the first
 *   call, which rejects with the error `agent()` gives when nothing resolves.
 * @throws {RangeError} At construction, naming the field: an `agencies` bound
 *   outside its range, or an `agencies.members` value that is not a gmi() agent.
 * @throws {AgencyConfigError} At construction: `agencies.hitl` approvals with no handler.
 * @throws {Error} At construction: `agencies.launch` beside a tool of its own named `launch_agency`.
 */
export function gmi(opts: GmiOptions): GmiHandle {
  for (const key of OPTIONS_REFUSED_ON_GMI) {
    // Counted as agent() counts a deferred option: a config that sets only `enabled: false` is unset.
    if (isMeaningfullyConfigured((opts as unknown as Record<string, unknown>)[key])) throw refusedOnGmi(key);
  }
  const deferred = getDeferredCapabilities(opts, 'gmi');
  const limits = controlWarning('gmi', opts.controls);
  if (deferred.length > 0 || limits) {
    const message = deferred.length ? `gmi() accepted config it does not enforce yet: ${deferred.join(', ')}.` : '';
    console.warn(`[AgentOS] ${[message, limits].filter(Boolean).join(' ')}`);
  }
  // Retrieval runs through the augmentor the host built (`rag.retrievalAugmentor`), with `rag.topK`. The other `rag`
  // fields build nothing on this path, and a set one beside the augmentor is named.
  const ragAugmentor = opts.rag?.retrievalAugmentor;
  if (ragAugmentor) {
    const { retrievalAugmentor: _augmentor, topK: _topK, ...rest } = opts.rag!;
    const unapplied = Object.entries(rest).filter(([, value]) => isMeaningfullyConfigured(value)).map(([field]) => `rag.${field}`);
    if (unapplied.length > 0) {
      console.warn(`[AgentOS] gmi() retrieves through rag.retrievalAugmentor with rag.topK; these fields are not applied: ${unapplied.join(', ')}.`);
    }
  }
  warnSoulBesideSystemBlocks(opts);
  // Loaded once, at build: a soul that fails to load throws here unless it is optional.
  const soul = opts.soul ? loadSoulFromOption(opts.soul) : null;
  // gmi() refuses the voice and avatar options, so a front matter that sets them is named and left out.
  for (const field of ['voice', 'avatar'] as const) {
    if (soul?.frontmatter[field]) soulLog.warn('soul.field_ignored', { field });
  }
  const cognition = resolveCognition(opts);
  const agentRecall = typeof opts.memory === 'object' && opts.memory !== null ? opts.memory.recall : undefined;
  // Cognitive memory runs when the resolved memory config is set (an object); every check below reads it that way.
  const cognitiveMemoryOn = Boolean(cognition.memory);
  // memory.recall: with cognitive memory on it goes to the memory manager (through the persona and
  // createAgentCognitiveMemory); with memory off its budget is the memory provider's tokenBudget, as on the default
  // runtime. Checked before anything is built.
  const resolvedRecall = resolveRecallOptions({
    recall: cognition.memory ? cognition.memory.recall : agentRecall,
    cognitiveMemory: cognitiveMemoryOn,
    providerTokenBudget: opts.memoryProviderOptions?.tokenBudget,
    providerContext: Boolean(opts.memoryProvider?.getContext),
    where: 'gmi()',
  });
  for (const option of resolvedRecall.ignored) recallLog.warn('memory.recall.option_ignored', { option });
  // A `cognition.memory` of its own replaces the agent's `memory` option for cognitive memory, its `recall` included:
  // a `memory.recall` set beside it is applied nowhere, and says so.
  if (cognition.memory && cognition.memory !== opts.memory && agentRecall != null) {
    recallLog.warn('memory.recall.option_ignored', { option: 'memory_recall' });
  }
  // generate() and stream() run the light profile, under the agent's own learning option.
  const lightCognition = resolveCognition({ cognition: 'light', learning: opts.learning });
  const learningConfig = typeof opts.learning === 'object' && opts.learning !== null ? opts.learning : undefined;
  /** The soul's one stable id; undefined with no soul, or a soul that gives none on an agent with no name. */
  const soulId = soul ? soulAgentIdOf(soul.frontmatter, opts.name) : undefined;
  // The agent's stable id, which the memory hooks are told: its soul's id, else a named agent's id.
  const agentStableId = agentStableIdOf(opts, soul);
  /** The key of the brain behind memory.store: `learning.agentKey`, else the soul's id. */
  const brainKey = learningConfig?.agentKey?.trim() || soulId;
  const memoryStore = cognition.memory ? cognition.memory.store : undefined;
  // A durable store needs the learning flag and a key that names its brain: learning.agentKey, or the soul's id.
  if (memoryStore !== undefined) assertMemoryStore(memoryStore, cognition.learning !== undefined, brainKey, soul !== null);
  if (cognition.learning && learningConfig?.store?.kind === 'sql' && !learningConfig.agentKey?.trim()) {
    throw new Error(
      "gmi(): a SQL learning.store needs learning.agentKey, the stable id of the agent's learners; two agents on one store would otherwise be one agent to the learning layer.",
    );
  }
  // One learning layer for the agent, only when its `learning` option is on. With it off nothing below builds or
  // passes anything of the layer, and the agent runs as it did before the layer existed.
  // A souled agent hands the ledger of its memory store to the layer by the options object it was built from.
  const forgotten = sharedForgottenLedgerOf(opts);
  // And its store, read once: each session turn's view of the soul's memory rules, whether the end user's id goes to
  // the model provider, and the Brain its cognitive memory files into.
  const soulStore = sharedSoulStoreOf(opts);
  const soulRelCtx = sharedSoulRelationshipContextOf(opts);
  /**
   * The soul's store, when this agent's cognitive memory is the soul's mind: a souled agent's own Brain, with cognitive
   * memory on. Its manager files and reads there the rows it marks as the mind's, under each person's key, and loads a
   * person's rows as their session's first turn begins; the soul's store is the soul's to close. Undefined for every
   * other agent, which keeps its cognitive memory as before.
   */
  const soulBrain = cognitiveMemoryOn ? soulStore?.brain : undefined;
  const legacyStore = memoryStore && soulBrain ? soulStore?.legacyGmiStore : undefined;
  /**
   * The Brain behind `memory.store` supplies the learning store. A plain GMI also uses it for its sessions and opens
   * a new file handle after close. With a soul's Brain, the passed store is held until the souled agent closes.
   */
  const openStoreBrain = () => retryingOnce<AgentMemoryBrain>(() =>
    (legacyStore?.open ?? openAgentMemoryBrain)(memoryStore!, brainKey!),
  );
  let storeBrain = memoryStore ? openStoreBrain() : undefined;
  // Opt-in per-user RelationshipEngine (fail-loud sync validation; never instantiated when omitted or false).
  // Binds soulStore.brain directly regardless of cognitiveMemoryOn, or dynamically resolves storeBrain across close().
  const relConfig = resolveRelationshipConfig(opts.relationship);
  const relationshipEngine = relConfig
    ? (() => {
        const directSoulBrain = soulStore?.brain ?? soulRelCtx?.brain;
        const isCustomExternalStore = Boolean(relConfig.store && (soulStore || soulRelCtx));
        const relStore =
          relConfig.store ??
          (directSoulBrain
            ? new BrainRelationshipStore(directSoulBrain)
            : storeBrain
              ? new BrainRelationshipStore(
                  async () => (await storeBrain!.get()).brain,
                  {
                    dialectHint:
                      memoryStore &&
                      'adapter' in memoryStore &&
                      String(memoryStore.adapter.kind).includes('postgres')
                        ? 'postgres'
                        : 'sqlite',
                  },
                )
              : new InMemoryRelationshipStore());
        const relBrainId =
          directSoulBrain?.brainId ??
          (memoryStore && 'adapter' in memoryStore && memoryStore.brainId?.trim()
            ? memoryStore.brainId.trim()
            : brainKey) ??
          'default';
        const engine = new RelationshipEngine({
          brainId: relBrainId,
          agentId: soulRelCtx?.agentId ?? soulStore?.agentId ?? agentStableId ?? opts.name ?? 'default',
          config: relConfig,
          hexaco: opts.personality ?? soul?.frontmatter.hexaco,
          store: relStore,
          isCustomExternalStore,
          ...(soulRelCtx
            ? {
                isUserAllowed: (uid, ctx) =>
                  soulRelCtx.isUserAllowed(uid, ctx as MemoryHookContext | undefined),
                ledger: soulRelCtx.ledger,
              }
            : forgotten
              ? { ledger: forgotten }
              : cognition.learning
                ? {
                    ledger: {
                      isForgotten: async ({ id }: { id: string }) => {
                        const check = layer && forgottenUserCheckOf(layer, learningConfig?.namespace ?? '');
                        return (await check?.(id)) ?? false;
                      },
                    },
                  }
                : {}),
        });
        soulRelCtx?.attachEngine(engine);
        return engine;
      })()
    : null;
  const getRelationshipDeltas =
    relationshipEngine && relationshipEngine.config.consumers.driftFeed
      ? async (batch: MemoryTrace[]): Promise<RelationshipDriftInput | undefined> => {
          if (batch.length === 0) return undefined;
          const userIds = new Set<string>();
          for (const trace of batch) {
            let uid = '';
            if (typeof trace.turnUserId === 'string' && trace.turnUserId.trim()) {
              uid = trace.turnUserId.trim();
            } else if (
              trace.filing?.subject.kind === 'user' &&
              typeof trace.filing.subject.id === 'string' &&
              trace.filing.subject.id.trim()
            ) {
              uid = trace.filing.subject.id.trim();
            } else if (
              trace.scope === 'user' &&
              typeof trace.scopeId === 'string' &&
              trace.scopeId.trim()
            ) {
              uid = trace.scopeId.trim();
            } else if (trace.scope === 'conversation' && typeof trace.scopeId === 'string') {
              const parsed = parseConversationScopeKey(trace.scopeId)?.subject;
              if (parsed?.kind === 'user' && parsed.id.trim()) {
                uid = parsed.id.trim();
              }
            }
            if (!uid) return undefined;
            userIds.add(uid);
          }
          if (userIds.size !== 1) return undefined;
          const [onlyUser] = userIds;
          return relationshipEngine.consumeConsolidationDriftWindow(onlyUser!);
        }
      : undefined;
  /** The host calls still running: close lets them finish before closing what they use. */
  const runningHostCalls = new Set<Promise<unknown>>();
  /** The learning store of a passed adapter without transactions: one for the agent's life. */
  let inProcessStore: InMemoryLearningStore | undefined;
  if (cognition.memory && cognition.mechanisms) {
    // Involuntary recall needs a prompt assembler input the manager never supplies, and schema encoding needs centroids.
    const inactive = ['involuntaryRecall', 'schemaEncoding'] as const;
    const requiresConsolidation = ['temporalGist', 'sourceConfidenceDecay', 'emotionRegulation', 'personaDrift'] as const;
    const unavailable = cognition.memory.consolidation?.enabled === true ? inactive : [...inactive, ...requiresConsolidation];
    for (const mechanism of unavailable) {
      if (cognition.mechanisms[mechanism]?.enabled === true) {
        memoryLog.warn('memory.mechanism_inactive', { mechanism });
      }
    }
  }
  // And who hears where the agent sends text: each model attempt as the gateway resolved it, and the embedding its
  // cognitive memory was built with.
  const routeObserver = routeObserverOf(opts);
  const layer: LearningLayerHandle | undefined = cognition.learning
    ? createLearningLayer({
        ...(learningConfig ?? {}),
        profile: cognition.profile,
        surface: 'gmi',
        hostLoops: hostLoopsOf(cognition, Boolean(opts.rag?.retrievalAugmentor)),
        ...(forgotten ? { forgotten } : {}),
        // With memory.store, the learning store runs on the adapter of its Brain, opened on first use; a store passed
        // as learning.store wins.
        ...(memoryStore
          ? {
              openStore: async (): Promise<LearningStore> => {
                const { brain } = await storeBrain!.get();
                if (brain.adapter.capabilities?.has?.('transactions')) return new SqlLearningStore({ adapter: brain.adapter });
                // A change and its ledger row must commit together, which an adapter without transactions cannot do.
                return (inProcessStore ??= new InMemoryLearningStore());
              },
            }
          : {}),
      })
    : undefined;
  if (layer) {
    soulStore?.attachLearningUserScan?.(() => learningUserIds(layer, learningConfig?.namespace ?? ''));
  }
  /**
   * The key the agent's learners are filed under when `learning.agentKey` is unset (the layer lets that one win):
   * `learning.learnerKey`; else the soul's id, unless the learning store holds learner rows under the slug of the
   * agent's name and none under the soul's id, which keeps the slug and says so once; else the slug of the name, or
   * none for an agent with no name. Resolved at first use, since the store opens then. A store that does not open
   * rejects the lookup rather than reading as holding no learners, so the next open asks again.
   */
  const learnersKey = retryingOnce<string>(async () => {
    const chosen = learningConfig?.learnerKey?.trim();
    if (chosen) return chosen;
    const oldSlug = stablePersonaIdOf(opts);
    if (!soulId) return oldSlug ?? '';
    if (!layer || !oldSlug || oldSlug === soulId) return soulId;
    const namespace = learningConfig?.namespace ?? '';
    const [underSlug, underSoulId] = await Promise.all([
      learningAgentHasLearners(layer, namespace, oldSlug),
      learningAgentHasLearners(layer, namespace, soulId),
    ]);
    if (!underSlug || underSoulId) return soulId;
    soulLog.warn('soul.id_fallback', { reason: 'old_slug_learner' });
    return oldSlug;
  });
  /** The traits the agent was given, by option or by its soul, as the layer and a GMI's own render read them. */
  const authoredTraits = normalizeHexacoTraits(opts.personality ?? soul?.frontmatter.hexaco);
  const hasTraits = Object.keys(authoredTraits).length > 0;
  if (cognition.memory) assertEmbeddingConfig(cognition.memory);
  // The soul's mind recalls beside its provider, so only another agent's provider context is skipped.
  if (cognition.memory && opts.memoryProvider?.getContext && !soulBrain) memoryLog.warn('memory.provider_context_skipped', {});
  const ledger = mergeLedger((opts.observability?.usageLedger as AgentOSUsageLedgerOptions | undefined) ?? opts.usageLedger);
  // `agencies`: every bound is checked here, `launch` on or off.
  const launchLimits = opts.agencies ? resolveLaunchLimits(opts.agencies) : undefined;
  const tools: ITool[] = adaptTools(opts.tools);
  /**
   * The provider and model the agent's persona resolved in the shared build: those its options name, else the pair its
   * first call resolved from the environment. Its own launches route their coordinator and temporary seats on it, and a
   * launch that seats this agent as a member counts a call of that seat on it (`__route` on the handle).
   */
  const resolvedRoute = async (): Promise<{ provider?: string; model?: string }> => {
    const { persona } = await shared.get();
    return { provider: persona.defaultProviderId, model: persona.defaultModelId };
  };
  // With `agencies.launch`, launch_agency is one of the agent's tools: its persona lists it and its orchestrator runs it.
  if (launchLimits && opts.agencies?.launch === true) {
    if (tools.some((tool) => tool.name === LAUNCH_AGENCY_TOOL_NAME)) {
      throw new Error(`gmi(): agencies.launch registers '${LAUNCH_AGENCY_TOOL_NAME}', and the agent's tools already hold a tool of that name.`);
    }
    // A launch is refused budget_unavailable when its token cap cannot cover one call of the route: a maxLaunchTokens
    // below that refuses every launch, which the host hears of now rather than at the first launch.
    const oneCall = MIN_LAUNCH_TOKENS + outputEstimateTokens(opts.model ?? '', opts.maxTokens);
    if (launchLimits.maxLaunchTokens < oneCall) {
      console.warn(
        `[agentos] gmi(): agencies.maxLaunchTokens (${launchLimits.maxLaunchTokens}) cannot cover one call of this agent's route (${oneCall}: ${MIN_LAUNCH_TOKENS} for the prompt and ${oneCall - MIN_LAUNCH_TOKENS} for the output), so every launch is refused budget_unavailable.`,
      );
    }
    tools.push(
      createGmiLaunchTool({
        opts,
        limits: launchLimits,
        tools: () => tools,
        ledger,
        createAgent: gmi,
        // Every turn that can launch has built the shared build this pair comes from.
        route: resolvedRoute,
      }),
    );
  }
  /**
   * The agent's extension packs (`extensions`), loaded on first use through the extension manager the full runtime
   * loads its manifest with. A pack that fails to load, or cannot be resolved, fails the load, so no turn runs without
   * a pack the host listed; the next use loads again. The tools the packs registered join the agent's tools, and the
   * guardrails they registered are the agent's guards: every turn is judged by each at the stages it implements. The
   * ids in `guardrails` name guards the packs must have registered, at the stage each list names (a plain list is
   * the output list): a missing one fails the load. The packs stay active for the life of the agent: `close()` ends
   * sessions and memory, and the agent goes on serving.
   */
  // Counted as the construction warning and agent() count it: a manifest that lists no pack is unset.
  const hasUserExtensions = isMeaningfullyConfigured(opts.extensions);
  const explicitPremiseGuard =
    opts.premiseGuard !== undefined && opts.premiseGuard !== false && typeof opts.premiseGuard === 'object' && opts.premiseGuard !== null
      ? opts.premiseGuard
      : undefined;
  const autoPremiseGuardEnabled =
    opts.premiseGuard !== false && (cognitiveMemoryOn || explicitPremiseGuard !== undefined);
  const extensions = hasUserExtensions || autoPremiseGuardEnabled
    ? retryingOnce<LoadedExtensions>(async () => {
        const logger = createLogger('gmi.extensions');
        const manager = new ExtensionManager({ manifest: opts.extensions });
        const kinds = new Set<string>();
        manager.on((event) => {
          if (event.type === 'descriptor:activated') kinds.add(event.kind);
        });
        try {
          if (hasUserExtensions && Array.isArray(opts.extensions?.packs)) {
            for (const entry of opts.extensions.packs) {
              const loaded = await manager.loadPackEntry(entry, { logger });
              if (loaded.loaded || loaded.reason === 'disabled' || loaded.reason === 'already_loaded') continue;
              const name = entry.identifier ?? ('package' in entry ? entry.package : 'module' in entry ? entry.module : 'an inline pack');
              throw new Error(
                `gmi(): the extension pack '${name}' did not load${loaded.reason === 'failed' ? `: ${loaded.error.message}` : ' (it could not be resolved)'}; no turn runs without a pack the agent lists.`,
              );
            }
          }
          const guardRegistry = manager.getRegistry<IGuardrailService>(EXTENSION_KIND_GUARDRAIL);
          const userActive = activeGuardrailsOf(guardRegistry);
          const targetPremiseId = explicitPremiseGuard?.id ?? 'premise-contradiction';
          const alreadyHasPremiseGuard = userActive.some(
            ({ id, service }) =>
              service instanceof PremiseContradictionGuardrail ||
              id === 'premise-contradiction' ||
              service.id === 'premise-contradiction' ||
              id === targetPremiseId ||
              service.id === targetPremiseId,
          );
          let active = userActive;
          if (autoPremiseGuardEnabled && !alreadyHasPremiseGuard) {
            const premiseGuard = buildDefaultPremiseGuardrail(opts, soul, explicitPremiseGuard, {
              ...(agentBudget ? { budget: agentBudget } : {}),
              ...(ledger ? { usageLedger: ledger } : {}),
              ...(opts.accountIdOf ? { accountIdOf: opts.accountIdOf } : {}),
            });
            const premisePack = createPremiseContradictionPack(premiseGuard);
            const autoPackId = `__agentos:default-premise-contradiction:${premiseGuard.id}`;
            const loadedAuto = await manager.loadPackEntry(
              { factory: () => premisePack, identifier: autoPackId },
              { logger },
            );
            const autoEntry = activeGuardrailsOf(guardRegistry).find((entry) => entry.service === premiseGuard);
            if (!loadedAuto.loaded || !autoEntry) {
              const detail = !loadedAuto.loaded
                ? loadedAuto.reason === 'failed'
                  ? `: ${loadedAuto.error.message}`
                  : ` (${loadedAuto.reason})`
                : ' (guardrail descriptor was not activated)';
              if (explicitPremiseGuard !== undefined) {
                throw new Error(`gmi(): premiseGuard failed to register${detail}.`);
              }
              logger.warn(`gmi(): default PremiseContradictionGuardrail did not activate${detail}`, {
                guardrailId: premiseGuard.id,
                reason: loadedAuto.loaded ? 'inactive' : loadedAuto.reason,
              });
            } else {
              // Prepend ahead of user-supplied packs so downstream redactors scrub any rewritten reply.
              active = [autoEntry, ...userActive];
            }
          }
          const required = hasUserExtensions ? requiredGuardsOf(opts.guardrails) : [];
          assertRequiredGuardrails(active, required);
          // The kinds the GMI path applies are tools and guardrails; any other kind a pack registered is named once.
          const unapplied = [...kinds].filter((kind) => kind !== EXTENSION_KIND_TOOL && kind !== EXTENSION_KIND_GUARDRAIL).sort();
          if (unapplied.length > 0) {
            logger.warn('gmi(): the agent applies the tools and guardrails of its extension packs; descriptors of other kinds are not applied on the GMI path', { kinds: unapplied });
          }
          return {
            manager,
            tools: manager.getRegistry<ITool>(EXTENSION_KIND_TOOL).listActive().map((descriptor) => descriptor.payload),
            guards: active.map(({ id, service }) => {
              const spec = required.find((r) => r.id === id);
              return spec ? withRequiredPosture(id, service, spec) : service;
            }),
          };
        } catch (error) {
          await manager.shutdown({ logger }).catch(() => undefined);
          throw error;
        }
      })
    : undefined;
  /** The agent's guards, for each turn: the guardrails its packs registered. */
  const guardServices = extensions ? async (): Promise<readonly IGuardrailService[]> => (await extensions.get()).guards : undefined;
  /** The tools of the agent's packs it offers, once loaded: each build's orchestrator registers them beside the agent's own. */
  const packTools = new Set<ITool>();
  // Put first in the system prompt of every call that offers tools, as generateText puts it. Read again once the
  // packs' tools have joined the agent's.
  let chainOfThought = tools.length > 0 ? resolveChainOfThought(opts.chainOfThought ?? true) : undefined;
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  const gateway = gatewayFor(opts);
  // One budget for the agent, as agent() keeps one: every turn with no budget of its own is checked against it.
  const agentBudget: SpendBudget | undefined = asSpendBudget(opts.budget);

  const shared = retryingOnce<Shared>(async () => {
    // The packs first: their tools decide the personas' capabilities and are offered with the agent's own. A tool of
    // the agent's own keeps its name: a pack tool of the same name is not offered beside it.
    const loaded = extensions ? await extensions.get() : undefined;
    if (loaded) {
      for (const tool of loaded.tools) {
        if (packTools.has(tool) || tools.some((own) => own.name === tool.name)) continue;
        packTools.add(tool);
        tools.push(tool);
      }
      chainOfThought = tools.length > 0 ? resolveChainOfThought(opts.chainOfThought ?? true) : undefined;
    }
    // Throws, as generateText throws, when no provider or model resolves.
    // Both personas take the soul loaded at build.
    const [persona, lightPersona] = withOneSoulWarning(() => [
      personaFromAgentOptions(opts, cognition, tools, soul),
      personaFromAgentOptions(opts, lightCognition, tools, soul),
    ] as const);
    const promptEngine = new PromptEngine();
    await promptEngine.initialize(GMI_PROMPT_ENGINE_CONFIG);
    const utilityAI = new StatisticalUtilityAI(`gmi-utility-${persona.id}`);
    await utilityAI.initialize({ utilityId: `gmi-utility-${persona.id}` });
    const permissions = new ToolPermissionManager();
    await permissions.initialize({ strictCapabilityChecking: false, logToolCalls: false, toolToSubscriptionFeatures: {} });
    const orchestrator = new ToolOrchestrator();
    await orchestrator.initialize(
      { orchestratorId: `gmi-tools-${persona.id}`, maxConcurrentToolCalls: 10, logToolCalls: false, globalDisabledTools: [] },
      permissions,
      // Each build's executor has a registry of its own, holding exactly the tools the model is offered, each under its
      // name: the agent's own and the packs' it kept. A pack tool that shares a name with one of the agent's is in
      // neither list, whatever priority its pack gives it, and a build that fails leaves nothing behind in the packs'
      // registry for the next one.
      toolExecutorWithoutBuiltIns(),
      tools,
    );
    return { persona, lightPersona, promptEngine, utilityAI, tools: orchestrator };
  });

  const wikiPrompt = wikiPromptOf(opts);
  const refreshWikiPrompt = async (s: Shared): Promise<void> => {
    if (!wikiPrompt || wikiPrompt.recallCatalog || opts.systemBlocks) return;
    const index = await wikiPrompt.readOperatorIndex();
    if (wikiPrompt.operatorIndex === index) return;
    wikiPrompt.operatorIndex = index;
    const render = (persona: IPersonaDefinition, profile: ResolvedCognition) => {
      const hasTraits = Object.keys(persona.personalityTraits ?? {}).length > 0;
      persona.baseSystemPrompt = basePrompt(opts, profile.learning !== undefined || hasTraits, soul);
    };
    render(s.persona, cognition);
    render(s.lightPersona, lightCognition);
  };

  /**
   * One cognitive memory for the sessions that use it, built on first use.
   * `close()` hands back the build it kept, if any; a build asked for after
   * that fails, so nothing builds a memory that no one will close.
   */
  const buildMemory = (brain: typeof storeBrain, use: 'sessions' | 'legacy' = 'sessions') => {
    let closed = false;
    const build = retryingOnce<AgentCognitiveMemory | undefined, [withoutEmbeddings?: true]>(async (withoutEmbeddings) => {
      if (!cognition.memory) return undefined;
      if (closed) throw new Error('gmi(): the agent was closed; agent.session() opens a new session.');
      const { persona } = await shared.get();
      // The passed store's deletion manager needs no session hydration or consolidation.
      if (use === 'legacy') {
        const opened = await brain!.get();
        return createAgentCognitiveMemory({
          persona,
          memory: cognition.memory,
          brain: opened.brain,
          hydration: 'scopes',
          ...(withoutEmbeddings ? { embeddingManager: LEGACY_DELETION_EMBEDDER } : {}),
        });
      }
      // Reads the environment for the embedding provider when memory.embedding names none.
      if (soulBrain) {
        // The soul's mind: on the soul's own Brain, the mind's rows alone, each person's loaded as their session's first
        // turn begins, under the mechanisms the soul gives it. A passed memory.store holds none of it.
        const builtMemory = await createAgentCognitiveMemory({
          persona,
          memory: cognition.memory,
          mechanisms: soulStore!.mechanisms,
          brain: soulBrain,
          rows: 'mind',
          hydration: 'scopes',
          ...(getRelationshipDeltas ? { getRelationshipDeltas } : {}),
        });
        const embedder = embeddingBuiltFor(builtMemory);
        if (embedder) routeObserver?.embedding(embedder);
        soulStore!.memoryBuilt(builtMemory.manager);
        return builtMemory;
      }
      // With memory.store, the memory files into this generation's Brain; a store that does not open fails the build.
      const opened = brain ? await brain.get() : undefined;
      const builtMemory = await createAgentCognitiveMemory({
        persona,
        memory: cognition.memory,
        mechanisms: cognition.mechanisms,
        ...(opened ? { brain: opened.brain } : {}),
        ...(getRelationshipDeltas ? { getRelationshipDeltas } : {}),
      });
      const embedder = embeddingBuiltFor(builtMemory);
      if (embedder) routeObserver?.embedding(embedder);
      return builtMemory;
    });
    return {
      get: build.get,
      close: (): Promise<AgentCognitiveMemory | undefined> | undefined => {
        closed = true;
        return build.peek();
      },
    };
  };
  // The memory of the sessions open now. agent.close() closes it once they
  // have finished, and the sessions opened after that share a new one.
  let memory = buildMemory(soulBrain ? undefined : storeBrain);
  let memoryForForget = memoryStore && !soulBrain
    ? async (): Promise<void> => {
        const built = await memory.get();
        if (built && layer) await adoptLearningMemory(layer, built.manager);
      }
    : undefined;
  if (legacyStore && storeBrain) {
    const passedBrain = storeBrain;
    const legacyMemory = buildMemory(passedBrain, 'legacy');
    legacyStore.attach({
      open: passedBrain.get,
      async deleteTraces(ids, options) {
        const built = await legacyMemory.get(options?.withoutEmbeddings);
        return built!.manager.deleteTraces(ids);
      },
      async close() {
        const built = await legacyMemory.close()?.catch(() => undefined);
        try {
          await built?.close();
        } finally {
          if (layer && built) releaseLearningMemory(layer, built.manager);
          if (layer) releaseLearningStore(layer);
          const opened = await passedBrain.peek()?.catch(() => undefined);
          await opened?.close();
        }
      },
    });
    memoryForForget = async () => {
      const built = await legacyMemory.get();
      if (built && layer) await adoptLearningMemory(layer, built.manager);
    };
  }

  /**
   * A learner session for one session or one call of the agent; `undefined` when learning is off. `sessionId` is the
   * session's memory scope id (a session opened again after `close()` has its own, and so does a seat session), so a
   * turn with no learner files where the session's memory does; `manager` is the memory the session files into, which
   * the layer hydrates for the learner and reaches in `forgetUser`. A session opened with a user id names a learner
   * (the layer still answers with none for a placeholder id, or for an agent with neither a name nor
   * `learning.agentKey`); a seat session, a session opened without one, `generate()` and `stream()` have none. A layer
   * that fails to open the session never fails the call: the GMI gets a session that asks again at each turn, and
   * until one opens each turn has no learner and the GMI renders the persona's traits itself.
   */
  async function learnerSessionFor(
    sessionId: string,
    personaId: string,
    userId: string | undefined,
    options: { noLearner?: boolean; manager?: ICognitiveMemoryManager } = {},
  ): Promise<ILearnerSession | undefined> {
    const active = layer;
    if (!active) return undefined;
    const { noLearner = false, manager } = options;
    // A seat session (sessionSeat(), launch_agency) has no learner: a team turn's input is a manager's or a sibling's
    // text. The manifest and the trace count its turns as a seat's, whatever user it runs as.
    const context: LearnerContext = {
      sessionId,
      personaId,
      authoredTraits,
      ...(noLearner ? { noLearnerReason: 'workflow_seat' as const } : {}),
      ...(manager ? { memory: manager } : {}),
    };
    // The learners' key: see `learnersKey`. It is read inside the open, so a store that cannot answer yet fails the open
    // as any other open fails, and the turn asks again.
    const open = async (): Promise<ILearnerSession> => {
      const learnerKey = userId === undefined || noLearner ? null : { namespace: '', agentKey: await learnersKey.get(), userId };
      return active.forLearner(learnerKey, context);
    };
    try {
      return await open();
    } catch (error) {
      console.warn("[agentos] gmi(): the learning layer gave the session no learner session; each turn asks again, and until one opens the turn has no learner and its GMI renders the persona's traits itself.", error);
      // Fail closed: the deferred session rejects while the layer cannot open one, so each such turn runs degraded
      // and tells its tools it has no learner; it names the turn's scope ids by the session's own form meanwhile.
      return deferLearnerSession({
        traits: authoredTraits,
        open,
        sessionId,
        personaId,
        defaultNamespace: learningConfig?.namespace ?? '',
        mode: () => resolveTurnMode(cognition.learning?.mode ?? 'on').mode,
      });
    }
  }

  /** Ends a learner session; a failure is warned about and never reaches the caller. */
  async function endLearnerSession(learner: ILearnerSession | undefined): Promise<void> {
    try {
      await learner?.endSession();
    } catch (error) {
      console.warn('[agentos] gmi(): ending the learner session failed:', error);
    }
  }

  async function buildGmi(id: string, persona: IPersonaDefinition, mem: AgentCognitiveMemory | undefined, steps: number, gate?: ApprovalGateFn, learner?: ILearnerSession): Promise<BuiltGmi> {
    const s = await shared.get();
    const step = { index: 0 };
    let turn: GmiTurnContext = { prompt: undefined, memoryContext: undefined };
    // What this runtime's own hook (`beforeModelCall` below) adds to one model call's prompt after the GMI builds it,
    // read from the same conditions by the hook, which adds it, and by `modelCallAdditions`, which names it to the GMI
    // so a later call's memory block is sized with it counted: the tools the call offers (none on a structured send's
    // calls or a repair; on a seat's turn only the ones its tool names allow), the chain-of-thought instruction where
    // it offers any, an agent response schema's instruction, and the memoryProvider's recall message.
    const builtInAdditions = (call: { schemaRepairPrompt?: string }): {
      offered: ITool[];
      schemaInstruction: string | undefined;
      chainOfThought: string | undefined;
      memoryContext: string | undefined;
    } => {
      const names = turn.toolNames;
      const offered = turn.structured || call.schemaRepairPrompt !== undefined
        ? []
        : names ? tools.filter((tool) => names.has(tool.name)) : tools;
      return {
        offered,
        schemaInstruction: turn.schemaInstruction || undefined,
        chainOfThought: chainOfThought && offered.length > 0 ? chainOfThought : undefined,
        memoryContext: turn.memoryContext || undefined,
      };
    };
    const instance = new GMI(id);
    const config: GMIBaseConfig = {
      workingMemory: new InMemoryWorkingMemory(),
      promptEngine: s.promptEngine,
      llmProviderManager: new GatewayProviderManager(() => turn.budget).asProviderManager(),
      utilityAI: s.utilityAI,
      toolOrchestrator: hookTools(s.tools, opts.onBeforeToolExecution, step, () => turn, gate),
      // The agent's memory as this GMI's session sees it: the shared store with a
      // working memory of its own, so one session's active context never lists
      // another's memories. `GMI.shutdown()` shuts down the memory it was given;
      // on the view that does nothing, and `agent.close()` closes the manager.
      ...(mem ? { cognitiveMemory: mem.manager.forSession() } : {}),
      // The host's retrieval augmentor, shared by every GMI of the agent: the GMI retrieves with it before the turn's
      // first model call, as a GMI of the full runtime does, and never shuts it down.
      ...(ragAugmentor ? { retrievalAugmentor: ragAugmentor } : {}),
      // The agent's traits, which the GMI renders itself: with learning on, on a turn its learner session does not
      // prepare; with learning off, on every turn, since the base prompt then holds no personality section.
      ...(layer
        ? { ...(learner ? { learning: learner } : {}), personaTraits: { authored: authoredTraits } }
        : hasTraits
          ? { personaTraits: { authored: authoredTraits } }
          : {}),
      // The usage a provider reports for a call after the call was stopped goes
      // to the turn that made the call, which meters and counts it.
      completionGateway: {
        resolve: gateway.resolve,
        stream: (resolution, messages, options, responseSchema, schemaName, schemaInPrompt) => {
          // The turn's budget is checked before every attempt; a refusal sends nothing. An attempt of a turn that has
          // stopped (a session's close() or the caller's signal during a tool round) is not checked: the gateway sends
          // nothing and ends it with the stop, and the budget hears of no refusal for a call that would not be sent.
          const budget = turn.budget;
          const onLateUsage = turn.onLateUsage;
          // The provider and model the attempt goes to, told as it is sent; an attempt of a stopped turn sends nothing.
          const sending = (): void => {
            if (!options.abortSignal?.aborted) {
              routeObserver?.attempt({ providerId: resolution.providerId, modelId: resolution.modelId, hop: resolution.hop });
            }
          };
          if (budget && !options.abortSignal?.aborted) {
            // The options the gateway sends for this hop: a fallback hop's overrides raise maxTokens by its headroom
            // (fallbackHopOverrides in generateText.ts), so the estimate counts that cap. A structured request goes
            // without the tool definitions, so they are not counted.
            const sent = { ...options, ...resolution.optionOverrides };
            const tools = responseSchema ? undefined : sent.tools;
            if (holdsInMeter(budget)) {
              // A budget with a spend meter holds the attempt from before its request until it ends. Its bound counts
              // what a structured request sends in place of the tools: the schema, as the payload carries it or as the
              // instructions the gateway adds to the system prompt.
              const instruction = responseSchema && !schemaInPrompt ? gateway.schemaInstruction?.(resolution, responseSchema, schemaName) : undefined;
              const call: HelperCall = {
                what: 'gmi.step',
                route: { providerId: resolution.providerId, modelId: resolution.modelId },
                messages: instruction ? [...messages, { role: 'system', content: instruction }] : messages,
                tools,
                maxTokens: sent.maxTokens,
                options: responseSchema ? { ...sent, responseFormat: lowerZodToJsonSchema(responseSchema) } : sent,
                onAttempt: options.onAttempt,
                abortSignal: options.abortSignal,
              };
              return heldAttempt(
                budget,
                call,
                (held, onLate) => {
                  sending();
                  return gateway.stream(resolution, messages, { ...options, ...held }, responseSchema, schemaName, schemaInPrompt, onLate);
                },
                onLateUsage,
              );
            }
            const promptChars = promptCharsOf(messages, undefined, tools);
            try {
              assertCallWithinBudget(budget, resolution, promptChars, sent.maxTokens, 'gmi.step');
            } catch (refusal) {
              return refusedAttempt(refusal);
            }
            const estUSD = estimateCallCostUSD(resolution.providerId, resolution.modelId, promptChars, sent.maxTokens);
            const estTokens = tokensOfChars(promptChars) + outputEstimateTokens(resolution.modelId, sent.maxTokens);
            const releaseInFlight = budget.reserveInFlight(estUSD, estTokens);
            sending();
            let inner: CompletionAttempt;
            try {
              inner = gateway.stream(resolution, messages, options, responseSchema, schemaName, schemaInPrompt, onLateUsage);
            } catch (error) {
              releaseInFlight();
              throw error;
            }
            void inner.outcome.then(releaseInFlight, releaseInFlight);
            const wrapped: CompletionAttempt = {
              async *[Symbol.asyncIterator]() {
                try {
                  yield* inner;
                } finally {
                  releaseInFlight();
                }
              },
              outcome: inner.outcome,
            };
            for (const key of ['schemaInPayload', 'schemaRoute'] as const) {
              Object.defineProperty(wrapped, key, { enumerable: true, get: () => inner[key] });
            }
            return wrapped;
          }
          sending();
          return gateway.stream(resolution, messages, options, responseSchema, schemaName, schemaInPrompt, onLateUsage);
        },
        schemaInstruction: gateway.schemaInstruction,
        schemaPayload: gateway.schemaPayload,
        toolsSentWithSchema: gateway.toolsSentWithSchema,
        responseFormatReplacedWithSchema: gateway.responseFormatReplacedWithSchema,
        // stream() hands the request to the gateway's own stream() unchanged, so the gateway's answer stands.
        requestWrittenByProvider: gateway.requestWrittenByProvider,
      },
      maxToolLoopIterations: steps,
      defaultLlmProviderId: persona.defaultProviderId,
      defaultLlmModelId: persona.defaultModelId,
      // Every model call: the memoryProvider's recall as a data block before the turn's user message, then
      // onBeforeGeneration.
      beforeModelCall: async (ctx) => {
        step.index = ctx.stepIndex;
        turn.onModelCall?.({ providerId: ctx.providerId, modelId: ctx.modelId });
        let messages: ChatMessage[] = ctx.messages;
        let changed = false;
        // The GMI names the turn's user message after the turn's user, which on
        // this path is the session id unless the caller named one, and replays
        // it under that name on a tool step and for multimodal input. agent()
        // names no message, and OpenAI refuses a name with a space or a slash
        // in it (HTTP 400), so the name stays out of the request.
        if (messages.some((message) => message.role === 'user' && message.name !== undefined)) {
          messages = messages.map((message) => {
            if (message.role !== 'user' || message.name === undefined) return message;
            const { name: _name, ...unnamed } = message;
            return unnamed;
          });
          changed = true;
        }
        const additions = builtInAdditions(ctx);
        if (additions.schemaInstruction) {
          messages = withLeadingSystemText(messages, additions.schemaInstruction);
          changed = true;
        }
        // The tools the call offers: none on a structured send's calls, and on
        // a seat's turn only the tools its tool names allow.
        const offered = additions.offered;
        // A call that offers no tool gets no chain-of-thought instruction, as
        // agent() sends none with a structured send's calls; every call that
        // offers tools gets it first in its system prompt.
        if (additions.chainOfThought) {
          messages = withLeadingSystemText(messages, additions.chainOfThought);
          changed = true;
        }
        if (turn.memoryContext) {
          // Recalled text is data in a user-role message right before the turn's own user message, never a system
          // message, so the persona's hard limits stay the last system text. On a step after a tool round, a user
          // message right after the tool's result is the host's note, sent as a message of its own: the recall stays
          // before the turn's own message, where a turn with no note has it.
          let from = messages.length - 1;
          if (ctx.stepIndex > 0 && messages[from]?.role === 'user' && messages[from - 1]?.role === 'tool') from -= 1;
          let insertAt = messages.length;
          for (let i = from; i >= 0; i -= 1) {
            if (messages[i].role === 'user') {
              insertAt = i;
              break;
            }
          }
          messages = [...messages.slice(0, insertAt), { role: 'user', content: turn.memoryContext }, ...messages.slice(insertAt)];
          changed = true;
        }
        if (opts.onBeforeGeneration) {
          try {
            // A stop of the turn (the caller's signal, the session's close()) ends the wait for the hook, so a hook that
            // never answers does not hold the session: the call goes on with the messages as they were, under the
            // aborted signal, and the turn ends as a turn stopped during a request does.
            const modified = await untilStopped(Promise.resolve(opts.onBeforeGeneration({
              messages: messages as unknown as Message[],
              // With learning on, the base prompt holds no personality section: the system text in `messages` holds
              // the turn's section after it.
              // One string either way: `systemBlocks` with turn blocks after a breakpoint make a list of entries, whose
              // text joined with a blank line is the base prompt, the recall line included.
              system: typeof persona.baseSystemPrompt === 'string'
                ? persona.baseSystemPrompt
                : Array.isArray(persona.baseSystemPrompt)
                  ? persona.baseSystemPrompt.map((entry) => entry.content).join('\n\n')
                  : undefined,
              tools: offered,
              model: ctx.modelId,
              provider: ctx.providerId,
              step: ctx.stepIndex,
              prompt: ctx.schemaRepairPrompt ?? turn.prompt,
            })), turn.abortSignal);
            if (modified?.messages) {
              messages = modified.messages as unknown as ChatMessage[];
              changed = true;
            }
          } catch (hookError) {
            // A stop is not the hook's error.
            if (!turn.abortSignal?.aborted) console.warn('[agentos] onBeforeGeneration hook error:', hookError);
          }
        }
        turn.onRecallPrompt?.(messages);
        return changed ? messages : undefined;
      },
      // What the hook above adds, named before the prompt is built: the GMI reserves it on a later call of a turn that
      // sizes a memory block. onBeforeGeneration's own changes cannot be known in advance and are not named.
      modelCallAdditions: (call) => {
        const additions = builtInAdditions(call);
        return {
          systemTexts: [additions.schemaInstruction, additions.chainOfThought].filter((text): text is string => Boolean(text)),
          messageTexts: additions.memoryContext ? [additions.memoryContext] : [],
        };
      },
      ...(relationshipEngine ? { relationshipEngine } : {}),
    };
    await instance.initialize(persona, config);
    return {
      gmi: instance,
      prepare: (context) => {
        turn = context;
      },
    };
  }

  /** A GMI for one turn only, shut down once the turn ends; a learner session made for that turn ends with it. */
  function forOneTurn(built: BuiltGmi, learner?: ILearnerSession): GmiForTurn {
    if (!learner) return { ...built, release: () => built.gmi.shutdown() };
    return {
      ...built,
      release: async () => {
        try {
          await built.gmi.shutdown();
        } finally {
          await endLearnerSession(learner);
        }
      },
    };
  }

  const sessions = new Map<string, SessionEntry>();
  const sessionTallies = new Map<string, AgentOSUsageAggregate>();
  /**
   * In process memory (no `memory.store`), the session ids opened since the
   * sessions' memory was built: an id opened again after its close() is given a
   * memory scope of its own. Only an agent with cognitive memory keeps them,
   * since only memory reads the scope, and it never keeps a seat session's id.
   * An id stays after session.close(), so that its next opening on this agent
   * does not reach the closed session's memory; agent.close() starts a new,
   * empty memory and empties the set. One entry per id, kept while the memory
   * keeps that session's traces. With `memory.store` the store keeps each id's
   * generation instead (runtime/sessionGenerations.ts), and nothing here.
   */
  const openedSessionIds = new Set<string>();
  /**
   * With `memory.store`, the ends `session.close()` asked the store to record, by the id's record key, until each is
   * recorded: the id's next opening on this agent records the end before it reads its generation, so a session opened
   * while a close is under way, or after one the store refused, never files under the closed generation. Kept across
   * `agent.close()`, which ends no session's memory: an end the store refused is tried again at the id's next opening.
   * `agent.close()` waits for the ends under way before it closes a file's Brain.
   */
  const unrecordedEnds = new Map<string, GenerationEnd>();
  const agentTally = createEmptyUsageAggregate();

  /**
   * A call's `guards` the GMI path cannot enforce as given throws before any turn starts: a `stages` that names no
   * stage, or `output: 'stream'` with the output stage on (`assertTurnGuards`).
   */
  function refuseGuards(callOpts: { guards?: unknown } | undefined): void {
    assertTurnGuards(callOpts?.guards);
  }

  /** The per-call overrides as completion options; throws naming an override the GMI path does not take. */
  function overridesOf(extra?: Partial<GenerateTextOptions>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(extra ?? {})) {
      if (v === undefined) continue;
      if (!ALLOWED_CALL_OVERRIDES.has(k)) throw new Error(`gmi(): the per-call option '${k}' is not supported on the GMI path.`);
      if (k === 'guards') refuseGuards(extra);
      if (!ROUTE_OVERRIDES.has(k)) out[k] = v;
    }
    return out;
  }

  function oneShotDeps(source: 'agent.generate' | 'agent.stream', extra?: Partial<GenerateTextOptions>): GmiSessionDeps {
    const callId = `${source === 'agent.generate' ? 'generate' : 'stream'}-${randomUUID()}`;
    return {
      sessionId: callId,
      opts,
      ...(guardServices ? { guardServices } : {}),
      userId: callId,
      useMemoryProviderContext: true,
      providerTokenBudget: resolvedRecall.providerTokenBudget,
      providerMaxTraces: resolvedRecall.providerMaxTraces,
      // A one-shot call is its own session and its own memory subject.
      memoryHook: memoryHookContextOf({ sessionId: callId, agentId: agentStableId, call: 'one-shot' }),
      history: null,
      ledger: mergeLedger(ledger, extra?.usageLedger, { source: extra?.usageLedger?.source ?? source }),
      onUsage: (u) => accumulateUsage(agentTally, u),
      lock: new TurnLock(),
      // generate() and stream() keep no history and run the light profile whatever the agent's.
      gmiFor: async () => {
        const s = await shared.get();
        await refreshWikiPrompt(s);
        // A call whose model's `provider:` prefix names another provider does not inherit the agent's.
        const callProvider =
          extra?.provider ??
          (extra?.model && opts.provider && modelNamesAnotherProvider(opts.provider, extra.model) ? undefined : opts.provider);
        let persona = s.lightPersona;
        if (extra && (extra.model || extra.provider)) {
          const callOptions = { ...opts, model: extra.model ?? opts.model, provider: callProvider };
          if (wikiPrompt) shareWikiPrompt(callOptions, wikiPrompt);
          persona = personaFromAgentOptions(callOptions, lightCognition, tools, soul);
        }
        // A call has no user of its own, so no learner; with learning on its GMI sends the personality section.
        const learner = await learnerSessionFor(callId, persona.id, undefined);
        try {
          return forOneTurn(await buildGmi(`gmi-${persona.id}-${callId}`, persona, undefined, extra?.maxSteps ?? maxSteps, extra?.__approvalGate, learner), learner);
        } catch (error) {
          // A GMI that was never built is never released, so the call's learner session ends here.
          await endLearnerSession(learner);
          throw error;
        }
      },
    };
  }

  /** What a generate() or stream() call hands its turn: its stop, its budget (a new one from settings) or the agent's, its usage account, its gate and its input guards. */
  const callTurn = (extra?: Partial<GenerateTextOptions>): Pick<GmiTurnOptions, 'abortSignal' | 'callerSignal' | 'budget' | 'accountIdOf' | 'approvalGate' | 'guards'> => {
    const budget = callBudget(extra?.budget, agentBudget);
    return {
      // The call's signal is its only stop, and the caller's own.
      ...(extra?.abortSignal ? { abortSignal: extra.abortSignal, callerSignal: extra.abortSignal } : {}),
      ...(budget ? { budget } : {}),
      ...(extra?.accountIdOf ? { accountIdOf: extra.accountIdOf } : {}),
      ...(extra?.__approvalGate ? { approvalGate: extra.__approvalGate } : {}),
      ...(extra?.guards ? { guards: extra.guards } : {}),
    };
  };

  const handle: Agent = {
    ...(cognitiveMemoryOn ? {
      async applyRecallConfig(recall: MemoryRecallConfig): Promise<void> {
        assertRecallConfig(recall, 'agent.applyRecallConfig()');
        // The manager writes the settings synchronously before awaiting its reranker. Close waits for
        // the write on this memory generation, then its disposal can settle the readiness wait.
        const configured = memory.get().then((built) => ({ ready: built!.manager.applyRecallConfig(recall) }));
        runningHostCalls.add(configured);
        const { ready } = await configured.finally(() => { runningHostCalls.delete(configured); });
        await ready;
      },
    } : {}),
    async generate(prompt: MessageContent, extra?: Partial<GenerateTextOptions>): Promise<GenerateTextResult> {
      const options = overridesOf(extra);
      const callerSignal = extra?.abortSignal;
      // A call whose signal has already aborted starts no turn, as a session's send does.
      callerSignal?.throwIfAborted();
      // A turn the caller's signal stopped rejects with its reason, as a session's send does, and a failure that came
      // before the stop keeps its own error: sendGmiTurn decides when the turn's failure is recorded.
      const result = await generateGmiTurn(
        oneShotDeps('agent.generate', extra),
        prompt,
        { options, ...callTurn(extra) },
        opts.responseSchema,
        opts.controls?.maxValidationRetries ?? 1,
      );
      // A turn that reached its commit point is complete: a signal that aborts after it leaves the call to finish, its
      // sources checked. A stop before that point rejected above.
      // As agent().generate() does: the answer checked against the sources retrieved for the input as it was sent (the
      // text an input guard rewrote it to); a call whose input a guard replaced made no request, and is not checked.
      const decision = inputDecisionOf(result.guardReport);
      if (opts.verifyCitations && decision !== 'replaced') {
        const sent = decision === 'sanitized' ? result.transcriptDelta?.find((message) => message.role === 'user')?.content : prompt;
        const userText = typeof sent === 'string' ? sent : sent ? extractTextFromContent(sent as MessageContent) : '';
        result.grounding = await runCitationVerification(result.text, userText, opts.verifyCitations);
      }
      return result;
    },

    stream(prompt: MessageContent, extra?: Partial<GenerateTextOptions>): StreamTextResult {
      const options = overridesOf(extra);
      // A signal that has already aborted starts no turn (streamGmiTurn): the stream ends at once with an error part
      // that carries the signal's reason.
      return streamGmiTurn(oneShotDeps('agent.stream', extra), prompt, { options, ...callTurn(extra) });
    },

    session(id?: string, sessionOptions?: AgentSessionOptions): AgentSession {
      const sessionId = id ?? randomUUID();
      const seat = (sessionOptions as SeatSessionOptions | undefined)?.__seat;
      const existing = sessions.get(sessionId);
      if (existing) {
        // A seat runs in a session of its own: one the agent serves already is never the seat's to run in or close.
        if (seat) throw new TypeError(`gmi(): session '${sessionId}' is open; a seat opens a session of its own`);
        // An anonymous id names no user, so it never asks for another one.
        const asked = namedSessionUser(sessionOptions?.userId, 'gmi', learningConfig?.anonymousUserIds);
        if (asked !== undefined && asked !== existing.userId) {
          throw new Error(`gmi(): session '${sessionId}' already runs as user '${existing.userId}'; close it to open it for another user.`);
        }
        return existing.session;
      }
      // The user the session's memory serves: the user id the caller named, unless it is an anonymous id, which names
      // no user. A seat names none: its memory is a scope of its own.
      const hookUser = seat ? undefined : namedSessionUser(sessionOptions?.userId, 'gmi', learningConfig?.anonymousUserIds);
      // Each session's memory scope is its own unless the caller names the user:
      // sessions are often different people, and one person's facts must not
      // reach another's replies. With memory.store a session id's memory
      // survives a restart, and agent.close(); session.close() ends it for good,
      // across restarts: the id's next opening, in this process or another, gets
      // a new scope id, recalls nothing the closed session filed, and shares
      // only a user id the caller names again. The store's Brain keeps the id's
      // generation (runtime/sessionGenerations.ts), which the session reads as
      // it opens and its close() moves on; an id no close has ended is at
      // generation 0, its plain id. In process memory the ending holds on this
      // agent, whose agent.close() starts an empty memory. A host hands an
      // anonymous id to a new person by closing the old session or minting a
      // new id.
      // A seat session's memory scope is its own, new at each opening: it recalls nothing of the user it runs as.
      const namespace = learningConfig?.namespace ?? '';
      // The soul's mind files under the person's key, so an id opened again files and recalls under it too: no
      // generation is read for it.
      const generationKey = memoryStore && !seat && !soulBrain ? sessionGenerationKey(sessionId, namespace) : undefined;
      // An end of this id that an earlier session's close() asked for and the store has not recorded: recorded first.
      const endBefore = generationKey ? unrecordedEnds.get(generationKey) : undefined;
      const generation = generationKey
        ? retryingOnce<SessionGeneration>(async () => {
            // The Brain current as the attempt starts: the read made as the session opens uses the one agent.close()
            // closes, never one it opens after it.
            const current = storeBrain!;
            await endBefore?.get();
            const { brain } = await current.get();
            return readSessionGeneration(brain, sessionId, namespace);
          })
        : undefined;
      // Read as the session opens, so it holds the generation current then; a read that fails is made again by the
      // session's first turn, which fails naming the store while it cannot, and by its close().
      void generation?.get().catch(() => undefined);
      const inProcessScopeId = generation
        ? undefined
        : seat?.memoryScope === 'session' || openedSessionIds.has(sessionId)
          ? `${sessionId}:${randomUUID()}`
          : sessionId;
      // A seat session's id never enters the list agent.close() empties: a long-lived member does not grow by one id
      // per seat.
      if (cognition.memory && !seat && !generation) openedSessionIds.add(sessionId);
      /** The id the session's memory files and recalls under: its generation's, read from the store, or the one above. */
      const memoryScopeIdOf = async (): Promise<string> => (generation ? (await generation.get()).memoryScopeId : inProcessScopeId!);
      // The user the turns run as: the named user, else the session id. A seat runs as the user id it was given.
      const userId = seat ? (sessionOptions?.userId ?? sessionId) : (hookUser ?? sessionId);
      const history = opts.history === false ? null : new SessionHistoryBuffer({ ...SESSION_HISTORY_DEFAULTS, ...(opts.history ?? {}) });
      // A tally the agent's own earlier session of this id left is kept: a seat session adds to it and leaves it at close.
      const ownsTally = !sessionTallies.has(sessionId);
      if (ownsTally) sessionTallies.set(sessionId, createEmptyUsageAggregate(sessionId));
      const tally = sessionTallies.get(sessionId)!;
      const lock = new TurnLock();
      // When this session entry opened: every handle of the open id is this one object, and the id's next opening
      // after close() is a new entry with a time of its own.
      const startedAt = Date.now();
      let closing: Promise<void> | undefined;
      // Every turn of the session runs under this signal; close() aborts it.
      const stopTurns = new AbortController();
      // The memory the agent's sessions shared when this one opened.
      // A seat of a souled agent has conversation history but no cognitive memory.
      const sessionMemory = seat && soulStore ? undefined : memory;

      // The session's learner session, when learning is on: one for this agent.session() entry, built with its
      // first turn and ended by close(). A session that keeps no history builds a GMI per turn, and each gets it.
      // It is told the session's memory scope id and its memory, which the build of its first turn builds anyway; the
      // soul's mind is not the layer's to hydrate or delete from, so it is told none.
      const learner = retryingOnce<ILearnerSession | undefined>(async () => {
        const { persona } = await shared.get();
        const memoryScopeId = await memoryScopeIdOf();
        const manager = soulBrain ? undefined : (await sessionMemory?.get())?.manager;
        return learnerSessionFor(memoryScopeId, persona.id, sessionOptions?.userId, { noLearner: seat?.learner === 'none', ...(manager ? { manager } : {}) });
      });
      const buildSessionGmi = async (gmiId: string): Promise<BuiltGmi> => {
        const { persona } = await shared.get();
        return buildGmi(gmiId, persona, await sessionMemory?.get(), maxSteps, undefined, await learner.get());
      };
      // The session's own GMI, when it keeps history; a GMI per turn otherwise.
      const own = retryingOnce(async () => buildSessionGmi(`gmi-${await memoryScopeIdOf()}`));
      let ownBuilt: BuiltGmi | undefined;

      /**
       * A deletion of the session's person has emptied its messages and has not yet reached its GMI: the turn that
       * takes the GMI next has it forget them first.
       */
      let forgetOwed = false;
      // The bridge uses the session's own form for its replies and for every turn without a named memory user,
      // including a seat. A session id may equal another person's user id.
      const turnMemoryScope = (memoryScopeId: string): NonNullable<GmiForTurn['memoryScope']> => ({
        sessionId: memoryScopeId,
        ...(!seat && hookUser ? { userId: hookUser } : {}),
      });

      // A send made after close() fails; one made before it runs, and close() waits for it. The turn's memory scope
      // is read first: with memory.store, a store that does not open fails the turn before any model call.
      const gmiFor = (closedAtCall: boolean) => async (): Promise<GmiForTurn> => {
        if (closedAtCall) throw new Error(`gmi(): session '${sessionId}' is closed; agent.session('${sessionId}') opens a new one.`);
        const memoryScope = turnMemoryScope(await memoryScopeIdOf());
        if (!seat && wikiPrompt && !wikiPrompt.recallCatalog) await refreshWikiPrompt(await shared.get());
        if (!history) return { ...forOneTurn(await buildSessionGmi(`gmi-${memoryScope.sessionId}-${randomUUID()}`)), memoryScope };
        ownBuilt = await own.get();
        if (forgetOwed) {
          // A deletion of the session's person came while another turn held the lock: this turn, queued behind that
          // one, takes the lock before the deletion's own pass does, and runs on a GMI that has forgotten them. A
          // forgetting that fails ends the turn, and the next one tries again.
          ownBuilt.prepare({ prompt: undefined, memoryContext: undefined });
          await ownBuilt.gmi.forgetPerson?.();
          forgetOwed = false;
        }
        return { ...ownBuilt, memoryScope };
      };

      /**
       * A souled agent's check of the session's person, run by the turn once it holds the session's lock and before it
       * reads the session's messages (`registerSessionTurnCheck`). On a drop (the person was forgotten in another
       * process, and this session still holds what it held before), the session's messages go and the session's GMI
       * forgets the person before the turn starts; the session counts as emptied once it has. A check that answers after
       * the turn was stopped changes nothing. A forgetting that fails ends the turn, leaves the session unmarked, and has
       * the GMI the next turn takes forget first (`forgetOwed`).
       */
      const beforeTurn = async (signal?: AbortSignal): Promise<void> => {
        const check = sessionTurnCheckOf(session);
        if (!check) return;
        const answer = await untilStopped(check(), signal);
        if (!answer.drop) {
          answer.settle();
          return;
        }
        if (history && history.messages().length > 0) history.reseed([]);
        const built = await own.peek()?.catch(() => undefined);
        if (built) {
          built.prepare({ prompt: undefined, memoryContext: undefined });
          try {
            await built.gmi.forgetPerson?.();
          } catch (error) {
            forgetOwed = true;
            throw error;
          }
        }
        if (hookUser) {
          relationshipEngine?.invalidateUser(hookUser);
        }
        answer.emptied();
      };

      /** Brings the session GMI's own history in line with the store once the running turn ends, so a cleared fact never reaches its sentiment tracker or metaprompts. */
      const syncGmiHistory = (): void => {
        void lock
          .acquire()
          .then((release) => {
            try {
              ownBuilt?.gmi.replaceHistory?.(transcriptToConversation(history?.messages() ?? []));
            } finally {
              release();
            }
          })
          .catch((error: unknown) => console.warn('[agentos] gmi(): could not clear the session GMI history:', error));
      };

      // The user id the caller passed, which the provider's end-user field may carry; never an anonymous one.
      const namedUser = seat ? sessionOptions?.userId : hookUser;
      // A souled agent sends it only when its host opts in (sendUserIdToProvider), a seat's turn included, and so does
      // the seat of a team such an agent's turn launched.
      const withheldUser = (soulStore !== undefined && !soulStore.sendUserIdToProvider) || seat?.withholdUserId === true;
      const deps = (source: 'agent.session.send' | 'agent.session.stream', sendOpts?: unknown, at?: number): GmiSessionDeps => {
        // The hooks, the soul's view of the turn and its tools' subject see the time the turn names, when it names one.
        const memoryHook = memoryHookContextOf({ sessionId, namedUser: hookUser, agentId: agentStableId, call: 'session', at });
        // A souled agent's view of its memory rules for the turn, by the context its hooks share; a seat's turn has none.
        const soulMemory = soulStore && !seat ? soulStore.forTurn(memoryHook) : undefined;
        return {
          // Tools, the user context and the reasoning trace see the id the caller
          // opened and the user id (that session id unless the caller named one).
          sessionId,
          opts,
          // The agent's guards judge a seat's turns too: a seat's turn is the agent's.
          ...(guardServices ? { guardServices } : {}),
          userId,
          // The turn's memory scope comes with its GMI (gmiFor), once the session has read it.
          // The named user: tools and a team the turn launches run as it; withheld, no request carries it.
          providerUserId: namedUser,
          ...(withheldUser ? { withholdUserId: true } : {}),
          ...(soulMemory ? { soulMemory } : {}),
          history,
          lock,
          // A seat session records under its ledger's own source when it names one (a temporary seat's is launch_agency).
          ledger: mergeLedger(ledger, { sessionId, source: seat ? (ledger?.source ?? source) : source }),
          // A seat session's turn takes no context from the memory provider and files nothing with it. The soul's
          // provider recalls beside the soul's mind, and the mind files the turn, once: the provider does not.
          useMemoryProviderContext: (!cognition.memory || soulBrain !== undefined) && !seat,
          providerTokenBudget: resolvedRecall.providerTokenBudget,
          providerMaxTraces: resolvedRecall.providerMaxTraces,
          captureMemoryText: resolvedRecall.managerRecall?.capture === 'metadata+text',
          observeMemoryProvider: !seat,
          ...(soulBrain && !seat ? { mindFilesTurn: true } : {}),
          // Who the turn's memory hooks are told it serves.
          memoryHook,
          gmiFor: gmiFor(closing !== undefined),
          beforeTurn,
          onUsage: (u) => {
            accumulateUsage(tally, u);
            accumulateUsage(agentTally, u);
            // A seat's record of its calls, which a send's result does not carry when its turn fails.
            const toSeat = (sendOpts as SeatSendKeys | undefined)?.__onUsage;
            if (typeof toSeat === 'function') {
              try {
                toSeat({ ...u });
              } catch (error) {
                console.warn("[agentos] gmi(): a seat's usage hand-off failed:", error);
              }
            }
          },
        };
      };

      // Either signal can stop the turn until it commits. Only close() ends the session.
      const turnSignal = (callerSignal: AbortSignal | undefined): AbortSignal =>
        callerSignal ? AbortSignal.any([stopTurns.signal, callerSignal]) : stopTurns.signal;

      /**
       * A turn's budget: the one its send carries (settings make a new one) in place of the agent's. A seat's turn
       * (sessionSeat(), launch_agency) is held to the agent's own as well: each call is checked against both and charged
       * to both, a budget both draw on once, so a member's cap holds on the turns it serves in a team; a refusal by the
       * agent's own reaches the carried budget's `onLimitReached` function, as a launch's budget hears of it.
       */
      const turnBudget = (carried: SpendBudget | SpendBudgetOptions | undefined): SpendBudget | undefined => {
        const budget = asSpendBudget(carried);
        if (!budget) return agentBudget;
        return seat && agentBudget ? bothBudgets(budget, agentBudget) : budget;
      };

      /** Requests a stop, waits for the turn and shuts the session's GMI down once. */
      const shutdown = (): Promise<void> =>
        (closing ??= (async () => {
          if (sessions.get(sessionId) === entry) sessions.delete(sessionId);
          // A seat session's tally goes with it: the agent's tally holds its usage (each turn adds to both). One the
          // agent's own earlier session of this id left stays.
          if (seat && ownsTally && sessionTallies.get(sessionId) === tally) sessionTallies.delete(sessionId);
          stopTurns.abort();
          const release = await lock.acquire();
          try {
            const built = await own.peek()?.catch(() => undefined);
            try {
              await built?.gmi.shutdown();
            } finally {
              await endLearnerSession(await learner.peek()?.catch(() => undefined));
            }
          } finally {
            release();
          }
        })());
      /**
       * With memory.store, ends the generation the session opened, once it is recorded: the id's next opening, in this
       * process or another, reads the next one. A failure is the close()'s error and is tried again by the next
       * close() and by the id's next opening on this agent.
       */
      const end: GenerationEnd | undefined = generation
        ? retryingOnce<void>(async () => {
            const current = storeBrain!;
            try {
              const opened = await generation.get();
              const { brain } = await current.get();
              await endSessionGeneration(brain, sessionId, namespace, opened);
            } catch (error) {
              throw Object.assign(
                new Error(
                  `gmi(): memory.store did not record that session '${sessionId}' ended (${error instanceof Error ? error.message : String(error)}); the id's next opening on this agent records it before its first turn, and close() tries again.`,
                ),
                { cause: error },
              );
            }
            if (unrecordedEnds.get(generationKey!) === end) unrecordedEnds.delete(generationKey!);
          })
        : undefined;
      let endRegistered = false;

      const session = {
        id: sessionId,
        startedAt,
        elapsedMs: (): number => Math.max(0, Date.now() - startedAt),
        send: async (input: MessageContent, sendOpts?: SessionSendOptions<GmiTurnOptions['responseSchema']>) => {
          refuseGuards(sendOpts);
          // The time the turn's words were said; a time it refuses starts no turn.
          const at = sessionTurnTimeOf(sendOpts, 'send');
          const callerSignal = sendOpts?.abortSignal;
          // A send whose signal has already aborted starts no turn.
          callerSignal?.throwIfAborted();
          const options = Object.fromEntries(
            Object.entries({
              toolChoice: sendOpts?.toolChoice,
              requestTimeout: sendOpts?.requestTimeout,
              cacheDiagnostics: sendOpts?.cacheDiagnostics,
              cache: sendOpts?.cache,
              maxTokens: sendOpts?.maxTokens,
            }).filter(([, v]) => v !== undefined),
          );
          // A turn the caller's signal stopped rejects with its reason, as
          // agent()'s send does, and a failure that came before the stop keeps
          // its own error (sendGmiTurn decides when the turn's failure is
          // recorded); a turn that close() alone ended keeps the GMI's error.
          return sendGmiTurn(deps('agent.session.send', sendOpts, at), input, {
            options,
            responseSchema: sendOpts?.responseSchema,
            schemaName: sendOpts?.schemaName,
            maxValidationRetries: sendOpts?.maxValidationRetries,
            blockLabel: sendOpts?.blockLabel,
            abortSignal: turnSignal(callerSignal),
            ...(callerSignal ? { callerSignal } : {}),
            budget: turnBudget(sendOpts?.budget),
            ...(sendOpts?.guards ? { guards: sendOpts.guards } : {}),
            // The host's note rides each request of the turn and is kept nowhere.
            ...(sendOpts?.applicationNote !== undefined ? { applicationNote: sendOpts.applicationNote } : {}),
            // The turn's memory files and recalls at its time.
            ...(at !== undefined ? { at } : {}),
            ...seatTurnOf(sendOpts),
          });
        },
        // As in send(), the turn takes the caller's budget and the gate, tool names and hooks a seat puts on its calls.
        stream: (
          input: MessageContent,
          streamOpts?: { abortSignal?: AbortSignal; budget?: SpendBudget | SpendBudgetOptions; guards?: GenerateTextOptions['guards']; applicationNote?: string; at?: number },
        ) => {
          refuseGuards(streamOpts);
          // Thrown when called, as a refused guard is.
          const at = sessionTurnTimeOf(streamOpts, 'stream');
          return streamGmiTurn(deps('agent.session.stream', streamOpts, at), input, {
            abortSignal: turnSignal(streamOpts?.abortSignal),
            ...(streamOpts?.abortSignal ? { callerSignal: streamOpts.abortSignal } : {}),
            budget: turnBudget(streamOpts?.budget),
            ...(streamOpts?.guards ? { guards: streamOpts.guards } : {}),
            ...(streamOpts?.applicationNote !== undefined ? { applicationNote: streamOpts.applicationNote } : {}),
            ...(at !== undefined ? { at } : {}),
            ...seatTurnOf(streamOpts),
          });
        },
        messages: (): SessionTranscriptMessage[] => history?.messages() ?? [],
        reseed: (snapshot: SessionTranscriptMessage[]) => {
          if (!history) throw new Error('reseed requires session history (history: false is set on this agent)');
          // Checked before the store is touched: a refused snapshot leaves the history as it was.
          refuseUncarriedRows(snapshot);
          history.reseed(snapshot);
          syncGmiHistory();
        },
        drainHistoryEvents: () => history?.drainHistoryEvents() ?? [],
        usage: async () => {
          const persisted = await recordedUsage(ledger, sessionId);
          return persisted ?? { ...tally };
        },
        // An outside cost is charged to the agent's budget, as agent()'s session charges it; without one it does nothing.
        recordExternalCost: (costUSD: number, meta?: { kind?: string }) => agentBudget?.recordExternal(costUSD, meta?.kind ?? 'external'),
        clear: () => {
          history?.reseed([]);
          syncGmiHistory();
        },
        // An uncommitted turn ends on the stop and keeps its finished steps as partial. A committed turn finishes
        // its after-turn work. Once the turn has ended, the session's GMI is shut down. The next agent.session(id)
        // builds a new session, which starts empty. With memory.store, close() also records in the store that the
        // id's generation ended, and rejects when the store does not record it.
        close: async (): Promise<void> => {
          relationshipEngine?.clearSessionState(sessionId);
          if (!end) return shutdown();
          // Registered before the session leaves the agent's list, so an opening of the id made while this closes, or
          // after the store refused the end, records it first.
          if (!endRegistered) {
            endRegistered = true;
            unrecordedEnds.set(generationKey!, end);
          }
          const [shut, ended] = await Promise.allSettled([shutdown(), end.get()]);
          if (shut.status === 'rejected') throw shut.reason;
          if (ended.status === 'rejected') throw ended.reason;
        },
      } as unknown as AgentSession;
      if (soulStore && history) {
        // A souled agent's deletion of the session's person empties the session through this. The messages go at once,
        // so a turn running now writes nothing more into them. Under the session's lock, once no turn runs, they go
        // again (a turn that was waiting for the lock ran meanwhile, on a GMI that forgot the person as it began: see
        // `forgetOwed`) and the session's GMI forgets the person. The wait
        // for the lock ends at the deadline: the session is then emptied when the lock comes, and a failure there has
        // no report left to go in. A deletion called from a hook or a tool of the session's own turn does not wait: that
        // turn ends only once the call returns. A session that keeps no history builds a GMI for each turn and holds
        // nothing between its turns: it registers none.
        registerSessionEvictor(session, async (deadlineMs): Promise<SessionEviction> => {
          history.reseed([]);
          forgetOwed = true;
          const emptied = lock.acquire().then(async (release) => {
            try {
              if (history.messages().length > 0) history.reseed([]);
              const built = await own.peek()?.catch(() => undefined);
              // The last turn's prompt and recalled memory, which the GMI's hooks read, until a next turn sets its own.
              built?.prepare({ prompt: undefined, memoryContext: undefined });
              await built?.gmi.forgetPerson?.();
              forgetOwed = false;
            } finally {
              release();
            }
          });
          if (!lock.heldByCaller() && (await settlesWithin(emptied, deadlineMs))) return 'evicted';
          void emptied.catch((error: unknown) => memoryLog.warn('memory.session_evict_failed', errorFields(error)));
          return 'running';
        });
        // A correction or a retention sweep of the person's traces drops them from the session's working memory, at
        // once: a slot holds a trace's id and no words, and the trace's row is gone, so no turn recalls it again. A
        // turn running now may have ranked one of them before the delete and focus it as its recall ends: they go
        // again under the session's lock, once no turn runs. That second drop is not waited for, so a correction
        // called from a hook or a tool of the session's own turn does not wait for the turn that waits for it.
        registerSessionTraceDropper(session, async (traceIds) => {
          const drop = async (): Promise<void> => {
            const built = await own.peek()?.catch(() => undefined);
            built?.gmi.getCognitiveMemoryManager?.()?.getWorkingMemory().dropTraces(traceIds);
          };
          await drop();
          void lock
            .acquire()
            .then(async (release) => {
              try {
                await drop();
              } finally {
                release();
              }
            })
            .catch((error: unknown) => memoryLog.warn('memory.session_evict_failed', errorFields(error)));
        });
      }
      const entry: SessionEntry = { session, userId, shutdown };
      sessions.set(sessionId, entry);
      return session;
    },

    async usage(sessionId?: string): Promise<AgentOSUsageAggregate> {
      const persisted = await recordedUsage(ledger, sessionId);
      const inMemory = sessionId ? sessionTallies.get(sessionId) ?? createEmptyUsageAggregate(sessionId) : agentTally;
      return persisted ?? { ...inMemory };
    },

    /**
     * Closes every session (each stops its running turn first, see
     * `session.close()`), then the cognitive memory they shared, including one
     * that a turn still setting up built while the sessions closed; a session
     * opened from now on builds a new one. It ends no session id's memory, as a
     * restart ends none: with `memory.store` an id opened again recalls what it
     * filed, and in process memory the new memory starts empty. Recall configuration
     * writes and calls to `agent.learning` finish before the memory closes. With
     * `memory.store` on a file, the Brain is closed last, after the learning
     * store lets go of it and the ends a session's close() is recording finish;
     * the next session or host call opens the file again. A host's adapter is
     * never closed. The tools stay as the caller passed them: the orchestrator
     * is not shut down, because shutting it down would shut down the caller's
     * tools.
     */
    async close(): Promise<void> {
      const closingMemory = memory;
      const closingBrain = storeBrain;
      // A file's Brain is one per memory generation; a host's adapter keeps its Brain.
      if (!legacyStore && memoryStore && 'path' in memoryStore) storeBrain = openStoreBrain();
      memory = buildMemory(soulBrain ? undefined : storeBrain);
      // Together with the memory, so a session opened while this closes the others is recorded in the new one.
      openedSessionIds.clear();
      // Each session closes without ending its id's memory, which a restart keeps too.
      await Promise.all([...sessions.values()].map((entry) => entry.shutdown()));
      // An end a session's close() is recording finishes on the Brain it started on before that Brain closes.
      await Promise.allSettled([...unrecordedEnds.values()].map((end) => end.peek()));
      // A host call already running finishes on the memory and the Brain it holds before they close.
      await Promise.allSettled([...runningHostCalls]);
      // Drain tracked-async relationship writes before closing the memory manager or Brain.
      await relationshipEngine?.drain();
      const mem = await closingMemory.close()?.catch(() => undefined);
      // The soul's mind stores the turns its sessions finished before it shuts down, within the soul's close deadline:
      // a write still running would otherwise fail on a manager that is shut.
      if (mem && soulBrain) await soulStore!.drainWrites();
      try {
        await mem?.close();
      } finally {
        // The layer reaches the closed memory no more: a deletion asks the memory open now.
        if (mem && layer && !soulBrain) releaseLearningMemory(layer, mem.manager);
        if (mem && soulBrain) soulStore!.memoryClosed(mem.manager);
      }
      if (closingBrain && closingBrain !== storeBrain) {
        // The learning store ran on this Brain: its next use opens it on the next generation's.
        if (layer) releaseLearningStore(layer);
        relationshipEngine?.clearCache();
        const opened = await closingBrain.peek()?.catch(() => undefined);
        await opened?.close();
      }
    },

    export(metadata, options) {
      return exportAgentConfig(handle, metadata, options);
    },
    exportJSON(metadata, options) {
      return exportAgentConfigJSON(handle, metadata, options);
    },
    getAvatarBindings(userId?: string) {
      if (!relationshipEngine || !relationshipEngine.config.consumers.avatarBindings) {
        return {} as ReturnType<Agent['getAvatarBindings']>;
      }
      const snap = relationshipEngine.getCachedSnapshot(userId);
      return {
        trust: snap ? snap.axes.trust / 100 : 0,
        affection: snap && snap.axes.affection !== null ? snap.axes.affection / 100 : 0,
        relationshipWarmth: snap ? snap.warmth : 0,
      } as ReturnType<Agent['getAvatarBindings']>;
    },
    setAvatarBindingOverrides() {
      // avatar is not available on the GMI path
    },
    ...(relationshipEngine
      ? {
          getRelationship: (userId: string) => relationshipEngine.getRelationship(userId),
          recordRelationshipEvent: (userId: string, event: RelationshipEventInput) =>
            relationshipEngine.recordRelationshipEvent(userId, event),
          supersedeRelationshipEvent: (
            userId: string,
            eventId: string,
            replacement: RelationshipEventInput,
          ) => relationshipEngine.supersedeRelationshipEvent(userId, eventId, replacement),
          getRelationshipHistory: (
            userId: string,
            historyOpts?: { limit?: number; sinceMs?: number },
          ) => relationshipEngine.getRelationshipHistory(userId, historyOpts),
          resetRelationship: (userId: string) => relationshipEngine.resetRelationship(userId),
          getAgentRelationship: (peerAgentId: string) =>
            relationshipEngine.getAgentRelationship(peerAgentId),
          recordAgentRelationshipEvent: (peerAgentId: string, event: RelationshipEventInput) =>
            relationshipEngine.recordAgentRelationshipEvent(peerAgentId, event),
          resetAgentRelationship: (peerAgentId: string) =>
            relationshipEngine.resetAgentRelationship(peerAgentId),
        }
      : {}),
    // With learning on: the layer as the agent's host reads it and the operator's calls, with the agent's key and
    // namespace filled in. agent.close() ends every session's learner session as it closes the session, without ending
    // the session id's memory, and leaves the layer open, because the agent serves sessions opened after close().
    ...(layer ? { learning: learningHostCalls(
          layer,
          { agentKey: async () => learningConfig?.agentKey?.trim() || (await learnersKey.get()) || undefined, namespace: learningConfig?.namespace ?? '' },
          memoryForForget,
          runningHostCalls,
          soulRelCtx ? undefined : relationshipEngine ?? undefined,
        ) } : {}),
  };
  Object.defineProperty(handle, '__config', { value: opts, enumerable: false, configurable: true });
  // The mark sessionSeat() and agencies.members read: this handle is a gmi() agent.
  Object.defineProperty(handle, '__gmiHandle', { value: true, enumerable: false, configurable: true });
  // The pair its persona resolved, which a launch seating this agent as a member counts its seat's calls on.
  Object.defineProperty(handle, '__route', { value: resolvedRoute, enumerable: false, configurable: true });
  return handle;
}

/** Alias of {@link gmi}. */
export const createGmi = gmi;
