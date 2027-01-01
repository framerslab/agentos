// File: backend/agentos/api/AgentOSOrchestrator.ts
/**
 * @fileoverview Implements the `AgentOSOrchestrator`, which acts as the central
 * coordinator between the public-facing `AgentOS` API and the internal `GMI`
 * instances. It manages the full lifecycle of an interaction turn, including
 * GMI selection, input preparation, handling GMI's streaming output, and
 * coordinating tool execution and result feedback.
 * @module backend/agentos/api/AgentOSOrchestrator
 */

import { createLogger } from '../../core/logging/loggerFactory.js';
import { AgentOSInput, ProcessingOptions } from '../types/AgentOSInput';
import {
  TaskOutcomeTelemetryManager,
  evaluateTaskOutcome,
  resolveTaskOutcomeTelemetryConfig,
  resolveAdaptiveExecutionConfig,
  type TaskOutcomeAssessment,
  type ResolvedTaskOutcomeTelemetryConfig,
  type ResolvedAdaptiveExecutionConfig,
} from './TaskOutcomeTelemetryManager';
import { StreamChunkEmitter } from './StreamChunkEmitter';
// Turn-phase helpers (rolling-summary, prompt-profile, long-term-memory,
// conversation-history) now used by TurnExecutionPipeline
import {
  AgentOSResponseChunkType,
  type AgentOSAgencyUpdateChunk,
} from '../types/AgentOSResponse';
import type {
  AgentOSPendingExternalToolRequest,
  AgentOSResumeExternalToolRequestOptions,
} from '../types/AgentOSExternalToolRequest';
// AGENTOS_PENDING_EXTERNAL_TOOL_REQUEST_METADATA_KEY now used only by ExternalToolResultHandler
import type { AgentOSToolResultInput } from '../types/AgentOSToolResult';
import {
  IGMI,
  GMIOutput,
  GMIOutputChunkType,
  type GMIOutputChunk,
  type GMIToolCallRefusal,
} from '../../cognition/substrate/IGMI';
import type { GuardrailToolCallGate } from '../../safety/guardrails/guardrailDispatcher';
import { ConversationContext } from '../../core/conversation/ConversationContext';
import { conversationFor, namedUser } from '../../core/conversation/conversationOwner.js';
// IToolOrchestrator — referenced via AgentOSOrchestratorDependencies
// uuidv4 — now used by GMIChunkTransformer
import { GMIError, GMIErrorCode } from '../../core/utils/errors.js';
import type { SpendOutcome } from '../../safety/runtime/SpendMeter';
import { type StreamId } from '../../core/streaming/StreamingManager';
import { normalizeUsage, snapshotPersonaDetails } from '../../orchestration/turn-planner/helpers';
import type { WorkflowProgressUpdate } from '../../orchestration/workflows/WorkflowTypes';
// AIModelProviderManager — referenced via AgentOSOrchestratorDependencies
import {
  DEFAULT_ROLLING_SUMMARY_COMPACTION_CONFIG,
} from '../../core/conversation/RollingSummaryCompactor';
// IRollingSummaryMemorySink, RollingSummaryMemoryUpdate — now used by TurnExecutionPipeline
// ILongTermMemoryRetriever — referenced via AgentOSOrchestratorDependencies
// ResolvedLongTermMemoryPolicy — referenced via TurnExecutionPipeline
import {
  recordAgentOSTurnMetrics,
  recordExceptionOnActiveSpan,
  runWithSpanContext,
  startAgentOSSpan,
  withAgentOSSpan,
} from '../../safety/evaluation/observability/otel';
// ITurnPlanner, TurnPlan — now used by TurnExecutionPipeline
// CapabilityContextAssembler, filterCapabilityDiscoveryResultByDisabledSkills — now used by GMIChunkTransformer
import { ExternalToolResultHandler } from './ExternalToolResultHandler';
import { GMIChunkTransformer } from './GMIChunkTransformer';
import {
  isTurnOrPersonaStructured,
  type PremiseTurnCoordinator,
} from './premiseTurnCoordinator';
import { TurnExecutionPipeline } from './TurnExecutionPipeline';
import { gmiToolCallGateFor } from './toolCallGate';
import { externalToolPauseCalls, streamedRequestForPause, streamsActionableToolCalls } from './externalToolPause';
import { addReplyToConversation, finalResponseFieldsOf, keepPausedMemoryRecall, memoryRecallFieldOf } from './turnFinalResponse';

// Public config types extracted to types/OrchestratorConfig.ts
export type {
  RollingSummaryCompactionProfileDefinition,
  RollingSummaryCompactionProfilesConfig,
  LongTermMemoryRecallProfile,
  AgentOSLongTermMemoryRecallConfig,
  TenantRoutingMode,
  AgentOSTenantRoutingConfig,
  TaskOutcomeTelemetryScope,
  AgentOSTaskOutcomeTelemetryConfig,
  AgentOSAdaptiveExecutionConfig,
  TaskOutcomeKpiWindowEntry,
  ITaskOutcomeTelemetryStore,
  AgentOSOrchestratorConfig,
  AgentOSOrchestratorDependencies,
} from '../types/OrchestratorConfig';

import type {
  LongTermMemoryRecallProfile,
  AgentOSLongTermMemoryRecallConfig,
  TenantRoutingMode,
  AgentOSTenantRoutingConfig,
  AgentOSOrchestratorConfig,
  AgentOSOrchestratorDependencies,
} from '../types/OrchestratorConfig';

type ResolvedLongTermMemoryRecallConfig = {
  profile: LongTermMemoryRecallProfile;
  cadenceTurns: number;
  forceOnCompaction: boolean;
  maxContextChars: number;
  topKByScope: Record<'user' | 'persona' | 'organization', number>;
};

type ResolvedTenantRoutingConfig = {
  mode: TenantRoutingMode;
  defaultOrganizationId?: string;
  strictOrganizationIsolation: boolean;
};

// ResolvedTaskOutcomeTelemetryConfig, ResolvedAdaptiveExecutionConfig,
// TaskOutcomeAssessment, TaskOutcomeKpiSummary, TaskOutcomeKpiAlert,
// AdaptiveExecutionDecision — imported from TaskOutcomeTelemetryManager

// TaskOutcomeKpiWindowEntry imported from types/OrchestratorConfig.ts

// AdaptiveExecutionDecision imported from TaskOutcomeTelemetryManager

// ITaskOutcomeTelemetryStore imported from types/OrchestratorConfig.ts

const RECALL_PROFILE_DEFAULTS: Record<
  LongTermMemoryRecallProfile,
  Omit<ResolvedLongTermMemoryRecallConfig, 'profile'>
> = {
  aggressive: {
    cadenceTurns: 2,
    forceOnCompaction: true,
    maxContextChars: 4200,
    topKByScope: { user: 8, persona: 8, organization: 8 },
  },
  balanced: {
    cadenceTurns: 4,
    forceOnCompaction: true,
    maxContextChars: 3200,
    topKByScope: { user: 6, persona: 6, organization: 6 },
  },
  conservative: {
    cadenceTurns: 8,
    forceOnCompaction: false,
    maxContextChars: 2200,
    topKByScope: { user: 4, persona: 4, organization: 4 },
  },
};

// normalizeTaskOutcomeOverride, normalizeRequestedToolFailureMode
// moved to TaskOutcomeTelemetryManager

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

function normalizeOrganizationId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function resolveLongTermMemoryRecallConfig(
  config: AgentOSLongTermMemoryRecallConfig | undefined
): ResolvedLongTermMemoryRecallConfig {
  const profile: LongTermMemoryRecallProfile =
    config?.profile === 'balanced' || config?.profile === 'conservative'
      ? config.profile
      : 'aggressive';

  const defaults = RECALL_PROFILE_DEFAULTS[profile];
  return {
    profile,
    cadenceTurns: clampInteger(config?.cadenceTurns, defaults.cadenceTurns, 1, 100),
    forceOnCompaction:
      typeof config?.forceOnCompaction === 'boolean'
        ? config.forceOnCompaction
        : defaults.forceOnCompaction,
    maxContextChars: clampInteger(config?.maxContextChars, defaults.maxContextChars, 300, 12000),
    topKByScope: {
      user: clampInteger(config?.topKByScope?.user, defaults.topKByScope.user, 1, 50),
      persona: clampInteger(config?.topKByScope?.persona, defaults.topKByScope.persona, 1, 50),
      organization: clampInteger(
        config?.topKByScope?.organization,
        defaults.topKByScope.organization,
        1,
        50
      ),
    },
  };
}

function resolveTenantRoutingConfig(
  config: AgentOSTenantRoutingConfig | undefined
): ResolvedTenantRoutingConfig {
  return {
    mode: config?.mode === 'single_tenant' ? 'single_tenant' : 'multi_tenant',
    defaultOrganizationId: normalizeOrganizationId(config?.defaultOrganizationId),
    strictOrganizationIsolation: Boolean(config?.strictOrganizationIsolation),
  };
}

// evaluateTaskOutcome, resolveTaskOutcomeTelemetryConfig, resolveAdaptiveExecutionConfig
// imported from TaskOutcomeTelemetryManager

// AgentOSOrchestratorConfig and AgentOSOrchestratorDependencies imported from types/OrchestratorConfig.ts

/**
 * Internal state for managing an active stream of GMI interaction.
 * @interface ActiveStreamContext
 * @private
 */
interface ActiveStreamContext {
  gmi: IGMI;
  userId: string;
  sessionId: string; // AgentOS session ID
  personaId: string;
  conversationId: string; // Can be same as sessionId or a more specific conversation thread ID
  organizationId?: string;
  conversationContext: ConversationContext;
  userApiKeys?: Record<string, string>;
  processingOptions?: ProcessingOptions;
  languageNegotiation?: any; // multilingual negotiation metadata
  /** The sources the stream's turn retrieved, as the stream announced them; a continuation of the turn reads them. */
  ragSources?: import('../../cognition/rag/IRetrievalAugmentor.js').RagRetrievedChunk[];
  /** The recall capture the stream announced for its turn; the turn's FINAL_RESPONSE (or its continuation's) carries it. */
  streamedMemoryRecall?: import('../../cognition/memory/retrieval/recall/capture.js').MemoryRecallCapture;
  /** The host's note for the stream's turn, trimmed; a continuation of the turn sends it. Unset when the turn has none. */
  applicationNote?: string;
  /** Emit internal-only `__guardrailMemoryContext` updates when output guardrails are active on this stream. */
  emitGuardrailMemory?: boolean;
  // Iterator is managed within the orchestrateTurn method directly
}

function buildToolCallChunkMetadata(
  streamContext: ActiveStreamContext,
  extra?: Record<string, unknown>
): Record<string, unknown> {
  const metadata: Record<string, unknown> = {
    sessionId: streamContext.sessionId,
    conversationId: streamContext.conversationId,
    ...extra,
  };

  if (streamContext.organizationId) {
    metadata.organizationId = streamContext.organizationId;
  }

  return metadata;
}

/** Guardrail and lifecycle options for turns and continuations. */
export interface AgentOSOrchestratorGuards {
  /**
   * Judges the calls the GMI runs itself before any call of their model step runs: each call alone as a
   * TOOL_CALL_REQUEST chunk holding it, then the step's calls that pass alone together, as the stream's chunk for the
   * step holds them, each time with the sources the turn retrieved; a blocking evaluation refuses the calls it judged.
   * Unset when no output guardrail sets `config.evaluateToolCalls`.
   */
  toolCallGate?: GuardrailToolCallGate;
  /**
   * The attempt the spend meter's `reserve()` answered for the turn's `operationId`. The turn's own settle names it,
   * so a turn that ends after its operation was released and reserved again (a reply an output guardrail blocked and
   * the caller retried) leaves the newer reservation to the retry. Read by `orchestrateTurn` alone.
   */
  spendAttempt?: number;
  /** Called synchronously immediately before a continuation or resume takes its pause. */
  onContinuationTaken?: (conversationId: string) => void;
  /** Emit internal-only `__guardrailMemoryContext` updates for output guardrails on this stream. */
  emitGuardrailMemory?: boolean;
  /** Per-turn premise preflight and pre-commit `onTurnReply` coordinator. */
  premiseCoordinator?: PremiseTurnCoordinator;
}

type ResolvedAgentOSOrchestratorConfig = Required<
  Omit<
    AgentOSOrchestratorConfig,
    'longTermMemoryRecall' | 'tenantRouting' | 'taskOutcomeTelemetry' | 'adaptiveExecution'
  >
> & {
  longTermMemoryRecall: ResolvedLongTermMemoryRecallConfig;
  tenantRouting: ResolvedTenantRoutingConfig;
  taskOutcomeTelemetry: ResolvedTaskOutcomeTelemetryConfig;
  adaptiveExecution: ResolvedAdaptiveExecutionConfig;
};

/**
 * @class AgentOSOrchestrator
 * @description
 * The `AgentOSOrchestrator` is responsible for unifying the request handling
 * pipeline for AgentOS. It bridges the high-level `AgentOSInput` from the
 * public API to the internal `GMI` processing logic. It ensures that user
 * requests are routed to the correct GMI, manages the GMI's turn lifecycle,
 * and handles the complex dance of tool calls and streaming responses.
 */
export class AgentOSOrchestrator {
  // capabilityContextAssembler — moved to GMIChunkTransformer

  private initialized: boolean = false;
  private config!: ResolvedAgentOSOrchestratorConfig;
  private dependencies!: AgentOSOrchestratorDependencies;
  private telemetry!: TaskOutcomeTelemetryManager;
  private chunks!: StreamChunkEmitter;
  private toolResultHandler!: ExternalToolResultHandler;
  private chunkTransformer!: GMIChunkTransformer;
  private turnPipeline!: TurnExecutionPipeline;

  /**
   * A map to hold ongoing stream contexts.
   * Key: streamId (generated by orchestrator for this interaction flow).
   * Value: ActiveStreamContext.
   * @private
   */
  private activeStreamContexts: Map<string, ActiveStreamContext> = new Map();

  /**
   * The run of each stream's turn or resumed turn, until it ends. A turn can save its pause after it streams the call
   * it stops for, so a verdict on that call waits for the run before it reads the pause.
   */
  private readonly streamRuns: Map<string, Promise<void>> = new Map();

  private readonly logger = createLogger('AgentOSOrchestrator');

  constructor() {}

  /**
   * Initializes the AgentOSOrchestrator with its configuration and dependencies.
   * This method must be called successfully before orchestrating any turns.
   *
   * @public
   * @async
   * @param {AgentOSOrchestratorConfig} config - Configuration settings for the orchestrator.
   * @param {AgentOSOrchestratorDependencies} dependencies - Required services.
   * @returns {Promise<void>} A Promise that resolves when initialization is complete.
   * @throws {GMIError} If any critical dependency is missing or config is invalid.
   */
  public async initialize(
    config: AgentOSOrchestratorConfig,
    dependencies: AgentOSOrchestratorDependencies
  ): Promise<void> {
    if (this.initialized) {
      console.warn('AgentOSOrchestrator already initialized. Skipping re-initialization.');
      return;
    }

    if (
      !dependencies.gmiManager ||
      !dependencies.toolOrchestrator ||
      !dependencies.conversationManager ||
      !dependencies.streamingManager ||
      !dependencies.modelProviderManager
    ) {
      throw new GMIError(
        'AgentOSOrchestrator: Missing essential dependencies (gmiManager, toolOrchestrator, conversationManager, streamingManager, modelProviderManager).',
        GMIErrorCode.CONFIGURATION_ERROR
      );
    }

    this.config = {
      maxToolCallIterations: config.maxToolCallIterations ?? 5,
      defaultAgentTurnTimeoutMs: config.defaultAgentTurnTimeoutMs ?? 120000,
      enableConversationalPersistence: config.enableConversationalPersistence ?? true,
      // No profile unless the host names one: DEFAULT_PROMPT_PROFILE_CONFIG is the built-in set, passed explicitly.
      promptProfileConfig: config.promptProfileConfig ?? null,
      rollingSummaryCompactionConfig:
        config.rollingSummaryCompactionConfig === null
          ? null
          : {
              ...DEFAULT_ROLLING_SUMMARY_COMPACTION_CONFIG,
              ...(config.rollingSummaryCompactionConfig ?? {}),
            },
      rollingSummaryCompactionProfilesConfig: config.rollingSummaryCompactionProfilesConfig ?? null,
      rollingSummarySystemPrompt: config.rollingSummarySystemPrompt ?? '',
      rollingSummaryStateKey: config.rollingSummaryStateKey ?? 'rollingSummaryState',
      longTermMemoryRecall: resolveLongTermMemoryRecallConfig(config.longTermMemoryRecall),
      tenantRouting: resolveTenantRoutingConfig(config.tenantRouting),
      taskOutcomeTelemetry: resolveTaskOutcomeTelemetryConfig(config.taskOutcomeTelemetry),
      adaptiveExecution: resolveAdaptiveExecutionConfig(config.adaptiveExecution),
    };
    this.dependencies = dependencies;
    this.chunks = new StreamChunkEmitter(
      dependencies.streamingManager,
      this.activeStreamContexts as Map<string, any>
    );
    this.telemetry = new TaskOutcomeTelemetryManager(
      this.config.taskOutcomeTelemetry,
      this.config.adaptiveExecution,
      dependencies.taskOutcomeTelemetryStore
    );
    this.chunkTransformer = new GMIChunkTransformer(
      this.activeStreamContexts as Map<string, any>,
      this.chunks,
      this.dependencies,
      this.config.enableConversationalPersistence,
      // clearPendingRequest callback — wired after toolResultHandler is created below
      async () => {},
    );
    this.toolResultHandler = new ExternalToolResultHandler(
      this.activeStreamContexts as Map<string, any>,
      this.chunks,
      this.dependencies,
      this.config.enableConversationalPersistence,
      this.chunkTransformer.processGMIOutput.bind(this.chunkTransformer),
      this.resolveOrganizationContext.bind(this),
    );
    // Wire the chunkTransformer's clearPendingRequest to the toolResultHandler
    this.chunkTransformer.setClearPendingRequestCallback(
      this.toolResultHandler.clearPendingExternalToolRequest.bind(this.toolResultHandler),
    );
    this.turnPipeline = new TurnExecutionPipeline(
      this.activeStreamContexts as Map<string, any>,
      this.chunks,
      this.dependencies,
      this.config,
      this.chunkTransformer,
      this.telemetry,
      this.resolveOrganizationContext.bind(this),
      this.toolResultHandler.endPendingExternalToolRequestForNewTurn.bind(this.toolResultHandler),
    );
    await this.telemetry.loadPersistedWindows();
    this.initialized = true;
    console.log('AgentOSOrchestrator initialized.');
  }

  /**
   * Ensures the orchestrator is initialized.
   * @private
   * @throws {GMIError} If not initialized.
   */
  private ensureInitialized(): void {
    if (!this.initialized) {
      throw new GMIError(
        'AgentOSOrchestrator is not initialized. Call initialize() first.',
        GMIErrorCode.NOT_INITIALIZED
      );
    }
  }

  private resolveOrganizationContext(inputOrganizationId: unknown): string | undefined {
    const inbound = normalizeOrganizationId(inputOrganizationId);
    const tenantConfig = this.config.tenantRouting;

    if (tenantConfig.mode === 'single_tenant') {
      const fallback = tenantConfig.defaultOrganizationId;
      if (tenantConfig.strictOrganizationIsolation && inbound && fallback && inbound !== fallback) {
        throw new GMIError(
          `organizationId '${inbound}' does not match configured single-tenant org '${fallback}'.`,
          GMIErrorCode.VALIDATION_ERROR,
          {
            mode: tenantConfig.mode,
            inboundOrganizationId: inbound,
            configuredOrganizationId: fallback,
          }
        );
      }
      const resolved = inbound ?? fallback;
      if (tenantConfig.strictOrganizationIsolation && !resolved) {
        throw new GMIError(
          'Single-tenant mode requires an organizationId or tenantRouting.defaultOrganizationId.',
          GMIErrorCode.VALIDATION_ERROR,
          { mode: tenantConfig.mode }
        );
      }
      return resolved;
    }

    return inbound;
  }

  // Task outcome telemetry methods delegated to this.telemetry (TaskOutcomeTelemetryManager)

  // pushChunkToStream, pushErrorChunk, emitExecutionLifecycleUpdate
  // delegated to this.chunks (StreamChunkEmitter)

  /** Sends workflow progress to the open streams of its conversation. */
  public async broadcastWorkflowUpdate(update: WorkflowProgressUpdate): Promise<void> {
    const { workflowId, definitionId, conversationId, status } = update.workflow;
    await this.broadcastToConversation(conversationId, update.workflow.createdByUserId, AgentOSResponseChunkType.WORKFLOW_UPDATE, {
      workflow: update,
      metadata: { workflowId, definitionId, conversationId, status },
    });
  }

  /** Sends seat progress without ending the chat turn. */
  public async broadcastAgencyUpdate(agency: AgentOSAgencyUpdateChunk['agency'], userId?: string): Promise<void> {
    await this.broadcastToConversation(agency.conversationId, userId, AgentOSResponseChunkType.AGENCY_UPDATE, { agency });
  }

  /** Only the named owner can receive progress, even when several people share a chat. */
  private async broadcastToConversation(
    conversationId: string | undefined,
    userId: string | undefined,
    type: AgentOSResponseChunkType.WORKFLOW_UPDATE | AgentOSResponseChunkType.AGENCY_UPDATE,
    data: { workflow: WorkflowProgressUpdate; metadata: Record<string, unknown> } | { agency: AgentOSAgencyUpdateChunk['agency'] }
  ): Promise<void> {
    this.ensureInitialized();
    if (!conversationId || !namedUser(userId)) return;
    const targets: Array<{ streamId: StreamId; context: ActiveStreamContext }> = [];
    for (const [streamId, context] of this.activeStreamContexts.entries()) {
      if (context.conversationId === conversationId && context.userId === userId) targets.push({ streamId, context });
    }

    await Promise.allSettled(
      targets.map(async ({ streamId, context }) => {
        // Each stream can add its own language to the update's metadata.
        const payload = 'metadata' in data ? { ...data, metadata: { ...data.metadata } } : data;
        await this.chunks.pushChunk(streamId, type, context.gmi.getGMIId(), context.personaId, false, payload);
      })
    );
  }

  /** Who a live stream belongs to, for the guardrails that judge its continuation; null once the stream has ended. */
  public getStreamIdentity(streamId: StreamId): {
    userId: string;
    sessionId: string;
    personaId: string;
    conversationId: string;
    structured: boolean;
  } | null {
    const ctx = this.activeStreamContexts.get(streamId);
    if (!ctx) return null;
    let personaDefaults:
      | { responseFormat?: unknown; customModelParams?: Record<string, unknown> }
      | undefined;
    try {
      personaDefaults = ctx.gmi?.getPersona?.()?.defaultModelCompletionOptions as
        | { responseFormat?: unknown; customModelParams?: Record<string, unknown> }
        | undefined;
    } catch {
      personaDefaults = undefined;
    }
    return {
      userId: ctx.userId,
      sessionId: ctx.sessionId,
      personaId: ctx.personaId,
      conversationId: ctx.conversationId,
      structured: isTurnOrPersonaStructured(
        ctx.processingOptions as
          | { structuredReply?: unknown; responseFormat?: unknown; customModelParams?: Record<string, unknown> }
          | undefined,
        personaDefaults,
      ),
    };
  }

  /**
   * Orchestrates a full logical turn for a user request.
   * This involves managing GMI interaction, tool calls, and streaming responses.
   * Instead of directly yielding, it uses the StreamingManager to push chunks.
   *
   * @public
   * @async
   * @param {AgentOSInput} input - The comprehensive input for the current turn.
   * @param onPrepared - Starts any workflow requested with this turn after preparation succeeds.
   * @returns {Promise<StreamId>} The ID of the stream to which responses will be pushed.
   * @throws {GMIError} If critical initialization or setup fails.
   */
  public async orchestrateTurn(
    input: AgentOSInput,
    guards: AgentOSOrchestratorGuards = {},
    onPrepared?: (organizationId?: string) => Promise<void>,
  ): Promise<StreamId> {
    this.ensureInitialized();
    const agentOSStreamId = await this.dependencies.streamingManager.createStream();
    try {
      // A continuation can take the pause while the turn waits in the facade or for stream setup.
      this.dependencies.assertContinuationIdle?.(input.conversationId || input.sessionId);
    } catch (error) {
      await this.dependencies.streamingManager
        .closeStream(agentOSStreamId, 'The conversation is continuing.')
        .catch(() => undefined);
      throw error;
    }
    console.log(
      `AgentOSOrchestrator: Starting turn for AgentOS Stream ${agentOSStreamId}, User ${input.userId}, Session ${input.sessionId}`
    );

    const rootSpan = startAgentOSSpan('agentos.turn', {
      attributes: {
        'agentos.stream_id': agentOSStreamId,
        'agentos.user_id': input.userId,
        'agentos.session_id': input.sessionId,
        'agentos.conversation_id': input.conversationId ?? '',
        'agentos.persona_id': input.selectedPersonaId ?? '',
      },
    });

    const run = async () => this._processTurnInternal(
      agentOSStreamId,
      input,
      guards.toolCallGate,
      guards.spendAttempt,
      guards.emitGuardrailMemory,
      guards.premiseCoordinator,
      onPrepared,
    );

    const promise = rootSpan ? runWithSpanContext(rootSpan, run) : run();

    // Execute the turn processing asynchronously without awaiting it here,
    // so this method can return the streamId quickly.
    this.trackStreamRun(agentOSStreamId, promise
      .catch(async (criticalError: any) => {
        if (rootSpan) {
          try {
            rootSpan.recordException(criticalError);
          } catch {
            // ignore
          }
        }

        console.error(
          `AgentOSOrchestrator: Critical unhandled error in _processTurnInternal for stream ${agentOSStreamId}:`,
          criticalError
        );
        await this.endStreamOnCriticalError(
          agentOSStreamId,
          input.selectedPersonaId || 'unknown_persona',
          'orchestrator_critical',
          criticalError,
          'A critical orchestration error occurred',
          'Critical orchestrator error'
        );
        this.activeStreamContexts.delete(agentOSStreamId);
      })
      .finally(() => {
        try {
          rootSpan?.end();
        } catch {
          // ignore
        }
      }));

    return agentOSStreamId;
  }

  /**
   * Resumes a pause from its snapshot on a new stream. The pause is taken before the stream is made or the session's
   * GMI acquired, so a resume of a pause the conversation no longer holds, whose stream an output guardrail blocked, or
   * that another resume holds, or with a result for a call the pause does not hold, is refused with nothing changed.
   *
   * @returns The new stream's id.
   * @throws {GMIError} `INVALID_STATE` when the pause is not taken.
   */
  public async orchestrateResumedToolResults(
    pendingRequest: AgentOSPendingExternalToolRequest,
    toolResults: AgentOSToolResultInput[],
    options: AgentOSResumeExternalToolRequestOptions = {},
    guards: AgentOSOrchestratorGuards = {}
  ): Promise<StreamId> {
    this.ensureInitialized();
    const releasePause = await this.toolResultHandler.claimPendingExternalToolRequest(
      pendingRequest,
      toolResults,
      guards.onContinuationTaken
    );
    let agentOSStreamId: StreamId;
    try {
      agentOSStreamId = await this.dependencies.streamingManager.createStream();
    } catch (error) {
      releasePause();
      throw error;
    }
    console.log(
      `AgentOSOrchestrator: Resuming external tool request for conversation ${pendingRequest.conversationId} on new stream ${agentOSStreamId}.`
    );

    const rootSpan = startAgentOSSpan('agentos.resume_external_tool_request', {
      attributes: {
        'agentos.stream_id': agentOSStreamId,
        'agentos.user_id': pendingRequest.userId,
        'agentos.session_id': pendingRequest.sessionId,
        'agentos.conversation_id': pendingRequest.conversationId,
        'agentos.persona_id': pendingRequest.personaId,
        'agentos.tool_result_count': toolResults.length,
      },
    });

    const run = async () => {
      try {
        await this.toolResultHandler.resumeToolResultsInternal(
          agentOSStreamId,
          pendingRequest,
          toolResults,
          options,
          guards.toolCallGate,
          guards.emitGuardrailMemory,
          guards.premiseCoordinator,
        );
      } finally {
        releasePause();
      }
    };

    const promise = rootSpan ? runWithSpanContext(rootSpan, run) : run();
    this.trackStreamRun(agentOSStreamId, promise
      .catch(async (criticalError: any) => {
        if (rootSpan) {
          try {
            rootSpan.recordException(criticalError);
          } catch {
            // ignore
          }
        }

        console.error(
          `AgentOSOrchestrator: Critical unhandled error in _resumeToolResultsInternal for stream ${agentOSStreamId}:`,
          criticalError
        );
        await this.endStreamOnCriticalError(
          agentOSStreamId,
          pendingRequest.personaId || 'unknown_persona',
          pendingRequest.gmiInstanceId || 'orchestrator_resume_critical',
          criticalError,
          'A critical external-tool resume error occurred',
          'Critical external-tool resume error'
        );
        this.activeStreamContexts.delete(agentOSStreamId);
      })
      .finally(() => {
        try {
          rootSpan?.end();
        } catch {
          // ignore
        }
      }));

    return agentOSStreamId;
  }

  /**
   * Ends a stream whose run failed outside its own error handling: pushes an `INTERNAL_SERVER_ERROR` chunk, then closes
   * the stream even when that push fails, so the caller never waits on a stream nothing will close. The thrown value
   * may be anything, `undefined` and objects without a message included.
   */
  private async endStreamOnCriticalError(
    streamId: StreamId,
    personaId: string,
    gmiInstanceId: string,
    criticalError: unknown,
    messagePrefix: string,
    closeReason: string
  ): Promise<void> {
    let described: string;
    try {
      described = criticalError instanceof Error ? criticalError.message : String(criticalError);
    } catch {
      described = Object.prototype.toString.call(criticalError);
    }
    try {
      await this.chunks.pushError(
        streamId,
        personaId,
        gmiInstanceId,
        GMIErrorCode.INTERNAL_SERVER_ERROR,
        `${messagePrefix}: ${described}`,
        criticalError instanceof Error ? { name: criticalError.name, stack: criticalError.stack } : { value: described }
      );
    } catch (pushError: unknown) {
      console.error(`AgentOSOrchestrator: could not push the critical error to stream ${streamId}:`, pushError);
    }
    try {
      await this.dependencies.streamingManager.closeStream(streamId, closeReason);
    } catch (closeError: unknown) {
      console.error(`AgentOSOrchestrator: could not close stream ${streamId} after a critical error:`, closeError);
    }
  }

  /** Keeps a stream's run until it ends, for the verdicts that wait for it (see {@link discardBlockedToolCalls}). */
  private trackStreamRun(streamId: StreamId, run: Promise<unknown>): void {
    const settled = run.then(
      () => undefined,
      () => undefined
    );
    this.streamRuns.set(streamId, settled);
    void settled.then(() => {
      if (this.streamRuns.get(streamId) === settled) {
        this.streamRuns.delete(streamId);
      }
    });
  }

  /**
   * Waits for the current turn on a stream, including its allowance settlement. A turn paused for host tools
   * finishes this work while leaving its stream open; an already finished turn has nothing left to wait for.
   * @param streamId - The stream whose current turn must finish.
   */
  public async waitForTurnCompletion(streamId: StreamId): Promise<void> {
    await this.streamRuns.get(streamId);
  }

  /**
   * Drops the pause a stream saved after an output guardrail blocked the stream. With `toolCallIds`, the calls the
   * block withheld from the caller (the verdict's `toolCallIds`), it drops the pause that holds one of them; without,
   * for a block that withheld no call (a streamed delta, or the chunk of calls the runtime runs itself, after which the
   * turn goes on inside the runtime), it drops the pause the stream saves whatever calls it holds. It waits for the
   * stream's turn or resumed turn to end, since a turn can save its pause after it streams the call or after the
   * block; then, when the conversation's pending request is this stream's, it records a refused tool result for each
   * call of the pause, clears the pending request and closes the stream, so the call can be neither continued on the
   * stream nor resumed from the conversation. Anything else is left as it is. From the call until the drop ends, the
   * stream is held as blocked (see {@link isStreamBlocked}): a pause the turn saves meanwhile is not offered, resumed
   * or continued. The stream is closed even when the store refuses the conversation's save; the stored conversation
   * then keeps the pause until the conversation is saved again.
   *
   * @param agentOSStreamId - The stream the guardrail blocked.
   * @param toolCallIds - The ids of the calls the block withheld, or undefined for a block that withheld none.
   * @param refusal - What the refused tool results say.
   * @returns Whether a pause was dropped.
   * @throws The store's error when it refuses the save, after the pause is dropped in memory and the stream closed.
   */
  public async discardBlockedToolCalls(
    agentOSStreamId: StreamId,
    toolCallIds: readonly string[] | undefined,
    refusal: GMIToolCallRefusal
  ): Promise<boolean> {
    this.ensureInitialized();
    // held before the first wait, so the stream is blocked by the time the verdict reaches the caller
    const releaseStream = this.toolResultHandler.holdBlockedStream(agentOSStreamId);
    try {
      await this.streamRuns.get(agentOSStreamId);
      const streamContext = this.activeStreamContexts.get(agentOSStreamId);
      if (!streamContext) {
        return false;
      }
      return await this.toolResultHandler.discardPendingExternalToolRequest(
        agentOSStreamId,
        streamContext,
        toolCallIds,
        refusal
      );
    } finally {
      releaseStream();
    }
  }

  /**
   * Whether an output guardrail blocked the stream and the pause it saves is being dropped: until the drop ends, that
   * pause is not offered by `getPendingExternalToolRequest()`, a resume of it is refused, and tool results do not
   * continue the stream. Before `initialize()` no stream has run, so none is blocked.
   */
  public isStreamBlocked(agentOSStreamId: StreamId): boolean {
    return this.toolResultHandler?.isBlockedStream(agentOSStreamId) ?? false;
  }

  /**
   * Internal processing logic for a turn, designed to be called without await by `orchestrateTurn`.
   * @private
   */
  private async _processTurnInternal(
    agentOSStreamId: StreamId,
    input: AgentOSInput,
    toolCallGate?: GuardrailToolCallGate,
    spendAttempt?: number,
    emitGuardrailMemory?: boolean,
    premiseCoordinator?: PremiseTurnCoordinator,
    onPrepared?: (organizationId?: string) => Promise<void>,
  ): Promise<void> {
    const turnStartedAt = Date.now();
    let turnMetricsStatus: 'ok' | 'error' = 'ok';
    let turnMetricsPersonaId: string | undefined = input.selectedPersonaId;
    let turnMetricsTaskOutcome: TaskOutcomeAssessment | undefined;
    let turnMetricsUsage:
      | {
          totalTokens?: number;
          promptTokens?: number;
          completionTokens?: number;
          totalCostUSD?: number;
        }
      | undefined;

    let gmi: IGMI | undefined;
    let conversationContext: ConversationContext | undefined;
    let currentPersonaId = input.selectedPersonaId;
    let gmiInstanceIdForChunks = 'gmi_pending_init';
    let organizationIdForMemory: string | undefined;
    let didForceTerminate = false;
    let lifecycleDegraded = false;
    let keepStreamContextActive = false;
    // the requests for host calls the GMI streamed: the host stops reading at the first, so they wait for the GMI's output
    const streamedHostToolCallRequests: GMIOutputChunk[] = [];
    // the spend meter: processRequest reserved this turn under input.operationId; the turn keeps the lease alive and settles it
    const spendMeter = this.dependencies.spendMeter;
    const meteredOperationId = spendMeter && typeof input.operationId === 'string' && input.operationId.trim() ? input.operationId.trim() : undefined;
    let outputReached = false;
    // set while the turn's error handling still owes the stream its error chunk: handling that fails before the chunk
    // leaves the stream open for orchestrateTurn's fallback, which reports the failure and closes the stream
    let errorReportOwed = false;

    try {
      // --- Pre-LLM pipeline (phases 1-12) delegated to TurnExecutionPipeline ---
      let releasePersonaRefresh: (() => void) | undefined;
      const prepared = await this.turnPipeline.prepareTurn(agentOSStreamId, input, () => {
        releasePersonaRefresh = this.dependencies.holdPersonaRefresh?.(input.conversationId || input.sessionId);
      }).finally(() => releasePersonaRefresh?.());

      gmi = prepared.gmi;
      conversationContext = prepared.conversationContext;
      currentPersonaId = prepared.currentPersonaId;
      gmiInstanceIdForChunks = prepared.gmiInstanceIdForChunks;
      organizationIdForMemory = prepared.organizationIdForMemory;
      lifecycleDegraded = prepared.lifecycleDegraded;
      turnMetricsPersonaId = currentPersonaId;

      const { gmiInput, streamContext } = prepared;
      const longTermMemoryFeedbackPayload = prepared.longTermMemoryFeedbackPayload;

      // The output guardrails' tool-call gate, which the GMI asks before each call it runs itself. The stream keeps it
      // for a continuation given none of its own, whatever GMI that continuation runs on.
      if (toolCallGate) {
        streamContext.toolCallGate = toolCallGate;
      }
      if (emitGuardrailMemory || premiseCoordinator) {
        streamContext.emitGuardrailMemory = true;
      }
      const gmiToolCallGate = gmiToolCallGateFor(toolCallGate, agentOSStreamId, gmiInstanceIdForChunks, streamContext);
      if (gmiToolCallGate) {
        gmiInput.metadata = { ...(gmiInput.metadata ?? {}), toolCallGate: gmiToolCallGate };
      }
      if (premiseCoordinator) {
        premiseCoordinator.bindStreamId(agentOSStreamId);
        const prevReady = gmiInput.metadata?.onMemoryContextReady;
        const prevReply = gmiInput.metadata?.onTurnReply;
        gmiInput.metadata = {
          ...(gmiInput.metadata ?? {}),
          onMemoryContextReady: (info) => {
            prevReady?.(info);
            premiseCoordinator.onMemoryContextReady(info);
            void this.chunks
              .pushChunk(
                agentOSStreamId,
                AgentOSResponseChunkType.METADATA_UPDATE,
                gmiInstanceIdForChunks,
                streamContext.personaId,
                false,
                {
                  updates: {
                    __guardrailMemoryContext: info.memoryContext ?? '',
                  },
                },
              )
              .catch(() => undefined);
          },
          onTurnReply: async (canRepair, draftText) => {
            if (prevReply) {
              const prior = await prevReply(canRepair, draftText);
              if (prior.kind !== 'accepted') return prior;
              return premiseCoordinator.onTurnReply(prior.text);
            }
            return premiseCoordinator.onTurnReply(draftText ?? '');
          },
        };
      }

      // Preparation registers the stream and checks the tenant and the turn plan.
      if (onPrepared) await onPrepared(organizationIdForMemory);
      let currentToolCallIteration = 0;
      let continueProcessing = true;
      let lastGMIOutput: GMIOutput | undefined; // To store the result from handleToolResult or final processTurnStream result

      await this.chunks.emitLifecycleUpdate({
        streamId: agentOSStreamId,
        gmiInstanceId: gmiInstanceIdForChunks,
        personaId: currentPersonaId,
        phase: 'executing',
        status: lifecycleDegraded ? 'degraded' : 'ok',
        details: {
          maxToolCallIterations: this.config.maxToolCallIterations,
        },
      });

      while (continueProcessing && currentToolCallIteration < this.config.maxToolCallIterations) {
        currentToolCallIteration++;
        if (spendMeter && meteredOperationId) {
          await spendMeter.heartbeat(meteredOperationId).catch((heartbeatError: unknown) => {
            console.warn(`AgentOSOrchestrator: the spend meter's heartbeat failed for stream ${agentOSStreamId}.`, heartbeatError);
          });
        }

        if (lastGMIOutput?.toolCalls && lastGMIOutput.toolCalls.length > 0) {
          // This case should be handled by external call to orchestrateToolResult.
          // If GMI's handleToolResult itself requests more tools *synchronously* in its GMIOutput,
          // the orchestrator needs to initiate those.
          // For now, we assume gmi.processTurnStream is the entry point for a 'thought cycle'.
          // This part of the loop might need to re-evaluate if GMI.handleToolResult directly returns new tool_calls.
          // Based on GMI.ts, handleToolResult calls processTurnStream internally and returns a final GMIOutput for that step.
          // So, we'd take the tool_calls from that GMIOutput and then break this loop to let orchestrateToolResult handle them.
          await this.chunkTransformer.processGMIOutput(
            agentOSStreamId,
            streamContext,
            lastGMIOutput,
            true /*isContinuation*/
          );
          if (lastGMIOutput.toolCalls && lastGMIOutput.toolCalls.length > 0) {
            // Yield tool call requests and expect external call to orchestrateToolResult
            continueProcessing = false; // Exit this loop, further action via orchestrateToolResult
            break;
          }
          continueProcessing = !lastGMIOutput.isFinal; // isFinal comes from GMIOutput
          if (!continueProcessing) break;
          // If not final and no tool calls, what's the next GMI input? This implies GMI yielded intermediate text.
          // The GMI itself should manage its internal state for continuation.
          // Here we assume processTurnStream will pick up from where it left.
          // For simplicity in this refactor, we'll assume after handleToolResult, if not final & no tools, it's an error or unexpected state.
          // A robust solution might require GMI to provide a continuation token or explicit next step.
          console.warn(
            `AgentOSOrchestrator: GMI output after tool result was not final and had no tool calls. Ending turn for stream ${agentOSStreamId}.`
          );
          continueProcessing = false;
          break;
        }

        if (!gmi) {
          throw new Error('AgentOSOrchestrator: GMI not initialized (unexpected).');
        }
        const gmiForTurn = gmi;
        // The GMI records the turn in its own history, which a continuation of another conversation on the session
        // must not read.
        this.toolResultHandler.noteTurnOnGmi(gmiForTurn, streamContext.conversationId);

        await withAgentOSSpan('agentos.gmi.process_turn_stream', async (span) => {
          span?.setAttribute('agentos.stream_id', agentOSStreamId);
          span?.setAttribute('agentos.gmi_id', gmiInstanceIdForChunks);
          span?.setAttribute('agentos.tool_call_iteration', currentToolCallIteration);

          const gmiStreamIterator = gmiForTurn.processTurnStream(gmiInput); // For initial turn or if GMI internally continues

          // Consume the async generator manually so we can capture its return value (GMIOutput).
          // `for await...of` does not expose the generator return value, which caused placeholder
          // FINAL_RESPONSE payloads (e.g. "Turn processing sequence complete.").
          while (true) {
            const { value, done } = await gmiStreamIterator.next();
            if (done) {
              lastGMIOutput = value;
              continueProcessing = false;
              break;
            }

            const gmiChunk = value;
            if (gmiChunk.type === GMIOutputChunkType.TEXT_DELTA && typeof gmiChunk.content === 'string' && gmiChunk.content.length > 0) {
              outputReached = true;
            }
            // A request for calls the host runs waits for the GMI's output, which names the calls the turn stops for:
            // the host stops reading at the first such request and runs only its calls. A request for calls the GMI
            // runs itself is informational, and the host reads on past it.
            if (streamsActionableToolCalls(gmiChunk)) {
              streamedHostToolCallRequests.push(gmiChunk);
            } else {
              await this.chunkTransformer.transformAndPushGMIChunk(agentOSStreamId, streamContext, gmiChunk);
              if (
                premiseCoordinator &&
                !premiseCoordinator.holdUntilFinal &&
                gmiChunk.type === GMIOutputChunkType.TEXT_DELTA &&
                typeof gmiChunk.content === 'string' &&
                gmiChunk.content.length > 0
              ) {
                premiseCoordinator.markAlreadyStreamed();
              }
            }

            // NOTE: Tool calls may be executed internally by the GMI/tool orchestrator. Do not stop
            // streaming on TOOL_CALL_REQUEST; treat it as informational for observers/UI.
            if (gmiChunk.isFinal || gmiChunk.type === GMIOutputChunkType.FINAL_RESPONSE_MARKER) {
              // Still keep consuming to capture the generator's return value.
              continueProcessing = false;
            }
          }
        });

        if (!continueProcessing) break; // Exit the while loop
      } // End while

      if (currentToolCallIteration >= this.config.maxToolCallIterations && continueProcessing) {
        console.warn(
          `AgentOSOrchestrator: Max tool call iterations reached for stream ${agentOSStreamId}. Forcing termination.`
        );
        didForceTerminate = true;
        await this.chunks.pushError(
          agentOSStreamId,
          currentPersonaId,
          gmiInstanceIdForChunks,
          GMIErrorCode.RATE_LIMIT_EXCEEDED, // Or a more specific code
          'Agent reached maximum tool call iterations.',
          { maxIterations: this.config.maxToolCallIterations }
        );
      }

      // Final processing at the end of the turn or if no more continuation.
      // This should use the true GMIOutput returned by GMI (either initial or after tool handling)
      // For now, this relies on the fact that the last interaction with GMI (processTurnStream or handleToolResult)
      // updated the conversation context, and we generate a final response summary.

      // Send a final response chunk if not already implicitly sent by an error or final GMI chunk transform.
      // This part needs careful consideration of what `lastGMIOutput` represents here.
      // It should represent the *actual* TReturn from the GMI's processing.
      const finalGMIStateForResponse: GMIOutput = lastGMIOutput || {
        isFinal: true,
        responseText: gmi ? 'Processing complete.' : 'Processing ended.',
      };

      // The turn stops for the host by the rule its continuations share; the calls a final output lists ran, or were
      // refused, in the GMI's own tool rounds.
      const pauseCalls = externalToolPauseCalls(finalGMIStateForResponse);
      if (pauseCalls) {
        keepStreamContextActive = true;
        // The continuation's FINAL_RESPONSE carries the record of the hop that served this output.
        keepPausedMemoryRecall(finalGMIStateForResponse, streamContext);

        if (conversationContext) {
          await this.toolResultHandler.persistPendingExternalToolRequest(
            agentOSStreamId,
            streamContext,
            gmiInstanceIdForChunks,
            pauseCalls,
            finalGMIStateForResponse.responseText ||
              'Agent requires tool execution before it can complete the turn.'
          );
        }

        // One request reaches the host, after the pause is saved, naming the calls as the turn saved them: the GMI's
        // own when it streamed one request for exactly these calls, and the turn's otherwise.
        const streamedRequest = streamedRequestForPause(streamedHostToolCallRequests, pauseCalls);
        if (streamedRequest) {
          await this.chunkTransformer.transformAndPushGMIChunk(agentOSStreamId, streamContext, {
            ...streamedRequest,
            content: pauseCalls,
          });
        } else {
          await this.chunks.pushChunk(
            agentOSStreamId,
            AgentOSResponseChunkType.TOOL_CALL_REQUEST,
            gmiInstanceIdForChunks,
            currentPersonaId,
            false,
            {
              toolCalls: pauseCalls,
              rationale:
                finalGMIStateForResponse.responseText ||
                'Agent requires tool execution before it can complete the turn.',
              executionMode: 'external',
              requiresExternalToolResult: true,
              metadata: buildToolCallChunkMetadata(streamContext),
            }
          );
        }

        return;
      }

      if (streamedHostToolCallRequests.length > 0) {
        // the turn waits on no call, and a request would stop the host's read before the reply
        console.warn(
          `AgentOSOrchestrator: the GMI streamed ${streamedHostToolCallRequests.length} request(s) for host calls on stream ${agentOSStreamId}, but its output does not stop the turn; they were not streamed.`
        );
      }

      const normalizedUsage = normalizeUsage(finalGMIStateForResponse.usage);
      if (normalizedUsage) {
        turnMetricsUsage = {
          totalTokens: normalizedUsage.totalTokens,
          promptTokens: normalizedUsage.promptTokens,
          completionTokens: normalizedUsage.completionTokens,
          totalCostUSD:
            typeof normalizedUsage.totalCostUSD === 'number'
              ? normalizedUsage.totalCostUSD
              : undefined,
        };
      }
      if (didForceTerminate || Boolean(finalGMIStateForResponse.error)) {
        turnMetricsStatus = 'error';
      }
      const taskOutcome = evaluateTaskOutcome({
        finalOutput: finalGMIStateForResponse,
        didForceTerminate,
        degraded: lifecycleDegraded,
        customFlags: input.options?.customFlags,
      });
      turnMetricsTaskOutcome = taskOutcome;
      const taskOutcomeKpi = this.telemetry.updateKpi({
        outcome: taskOutcome,
        organizationId: organizationIdForMemory,
        personaId: currentPersonaId,
      });
      const taskOutcomeAlert = this.telemetry.maybeBuildAlert(taskOutcomeKpi);
      await this.chunks.pushChunk(
        agentOSStreamId,
        AgentOSResponseChunkType.METADATA_UPDATE,
        gmiInstanceIdForChunks,
        currentPersonaId,
        false,
        {
          updates: {
            taskOutcome,
            taskOutcomeKpi,
            taskOutcomeAlert,
          },
        }
      );
      if (turnMetricsStatus === 'error') {
        await this.chunks.emitLifecycleUpdate({
          streamId: agentOSStreamId,
          gmiInstanceId: gmiInstanceIdForChunks,
          personaId: currentPersonaId,
          phase: 'errored',
          status: 'error',
          details: {
            didForceTerminate,
            hasFinalError: Boolean(finalGMIStateForResponse.error),
            taskOutcomeStatus: taskOutcome.status,
            taskOutcomeScore: taskOutcome.score,
          },
        });
      } else {
        if (lifecycleDegraded) {
          await this.chunks.emitLifecycleUpdate({
            streamId: agentOSStreamId,
            gmiInstanceId: gmiInstanceIdForChunks,
            personaId: currentPersonaId,
            phase: 'recovered',
            status: 'ok',
            details: {
              recovery: 'Turn completed with fallback path.',
            },
          });
        }
        await this.chunks.emitLifecycleUpdate({
          streamId: agentOSStreamId,
          gmiInstanceId: gmiInstanceIdForChunks,
          personaId: currentPersonaId,
          phase: 'completed',
          status: 'ok',
          details: {
            toolIterations: currentToolCallIteration,
            taskOutcomeStatus: taskOutcome.status,
            taskOutcomeScore: taskOutcome.score,
          },
        });
      }

      if (conversationContext) {
        await this.toolResultHandler.clearPendingExternalToolRequest(conversationContext);
      }

      if (
        typeof finalGMIStateForResponse.responseText === 'string' &&
        finalGMIStateForResponse.responseText.trim() &&
        longTermMemoryFeedbackPayload !== undefined &&
        typeof this.dependencies.longTermMemoryRetriever?.recordRetrievalFeedback === 'function'
      ) {
        const feedbackQueryText = prepared.longTermMemoryQueryText ?? '';

        try {
          await this.dependencies.longTermMemoryRetriever.recordRetrievalFeedback({
            queryText: feedbackQueryText,
            responseText: finalGMIStateForResponse.responseText,
            feedbackPayload: longTermMemoryFeedbackPayload,
          });
        } catch (feedbackError: any) {
          console.warn(
            `AgentOSOrchestrator: Failed to record long-term memory feedback for stream ${agentOSStreamId}.`,
            feedbackError
          );
        }
      }

      // Persist assistant output into ConversationContext for durable memory / prompt reconstruction: the reply, as a
      // continuation stores it, and never the calls of the GMI's own tool rounds, whose results only the GMI holds.
      if (this.config.enableConversationalPersistence && conversationContext) {
        const persistContext = conversationContext;
        try {
          addReplyToConversation(conversationContext, finalGMIStateForResponse, currentPersonaId);

          await withAgentOSSpan('agentos.conversation.save', async (span) => {
            span?.setAttribute('agentos.stage', 'assistant_output');
            span?.setAttribute('agentos.stream_id', agentOSStreamId);
            await this.dependencies.conversationManager.saveConversation(persistContext);
          });
        } catch (persistError: any) {
          console.warn(
            `AgentOSOrchestrator: Failed to persist assistant output to ConversationContext for stream ${agentOSStreamId}.`,
            persistError
          );
        }
      }

      await this.chunks.pushChunk(
        agentOSStreamId,
        AgentOSResponseChunkType.FINAL_RESPONSE,
        gmiInstanceIdForChunks,
        currentPersonaId,
        true,
        {
          // built from the output as a continuation's final response is
          ...finalResponseFieldsOf(finalGMIStateForResponse),
          ...memoryRecallFieldOf(finalGMIStateForResponse, streamContext),
          updatedConversationContext: conversationFor(
            conversationContext,
            input.userId,
            this.dependencies.conversationManager?.sharedConversationsAllowed,
          ),
          activePersonaDetails: snapshotPersonaDetails(gmi?.getPersona?.()),
        }
      );
    } catch (error: any) {
      turnMetricsStatus = 'error';
      // the stream closes below and no result continues it: a pause the turn saved before it failed ends below, so
      // the stream's context goes and the turn settles as a failed turn
      keepStreamContextActive = false;
      errorReportOwed = true;
      const continuationRefusal =
        error instanceof GMIError &&
        error.code === GMIErrorCode.INVALID_STATE &&
        error.component === 'AgentOS.processRequest';
      if (continuationRefusal) {
        this.logger.warn('Turn setup refused while the conversation is busy', {
          streamId: agentOSStreamId,
          code: error.code,
        });
        await this.chunks.pushError(
          agentOSStreamId,
          currentPersonaId ?? 'unknown_persona',
          gmiInstanceIdForChunks,
          error.code,
          error.message,
          error.details
        );
        errorReportOwed = false;
        return;
      }
      recordExceptionOnActiveSpan(error, `Error in orchestrateTurn for stream ${agentOSStreamId}`);
      const gmiErr =
        GMIError.wrap?.(
          error,
          GMIErrorCode.GMI_PROCESSING_ERROR,
          `Error in orchestrateTurn for stream ${agentOSStreamId}`
        ) ||
        new GMIError(
          `Error in orchestrateTurn for stream ${agentOSStreamId}: ${error.message}`,
          GMIErrorCode.GMI_PROCESSING_ERROR,
          error
        );
      turnMetricsTaskOutcome = {
        status: 'failed',
        score: 0,
        reason: `Exception before completion: ${gmiErr.code}`,
        source: 'heuristic',
      };
      const taskOutcomeKpi = this.telemetry.updateKpi({
        outcome: turnMetricsTaskOutcome,
        organizationId: organizationIdForMemory,
        personaId: currentPersonaId,
      });
      const taskOutcomeAlert = this.telemetry.maybeBuildAlert(taskOutcomeKpi);
      console.error(
        `AgentOSOrchestrator: Error during _processTurnInternal for stream ${agentOSStreamId}:`,
        gmiErr
      );
      await this.chunks.pushChunk(
        agentOSStreamId,
        AgentOSResponseChunkType.METADATA_UPDATE,
        gmiInstanceIdForChunks,
        currentPersonaId ?? 'unknown_persona',
        false,
        {
          updates: {
            taskOutcome: turnMetricsTaskOutcome,
            taskOutcomeKpi,
            taskOutcomeAlert,
          },
        }
      );
      await this.chunks.emitLifecycleUpdate({
        streamId: agentOSStreamId,
        gmiInstanceId: gmiInstanceIdForChunks,
        personaId: currentPersonaId ?? 'unknown_persona',
        phase: 'errored',
        status: 'error',
        details: {
          code: gmiErr.code,
          message: gmiErr.message,
          taskOutcomeStatus: turnMetricsTaskOutcome.status,
          taskOutcomeScore: turnMetricsTaskOutcome.score,
        },
      });
      await this.chunks.pushError(
        agentOSStreamId,
        currentPersonaId ?? 'unknown_persona',
        gmiInstanceIdForChunks,
        gmiErr.code,
        gmiErr.message,
        gmiErr.details
      );
      errorReportOwed = false;
      // a pause the turn saved before it failed never reached the host: its calls are answered as not run, so the
      // next turn sends the model no call without its result
      await this.toolResultHandler.endPauseOfFailedStream(agentOSStreamId, conversationContext, currentPersonaId);
    } finally {
      // The turn counts when it finished, when it stopped for a tool the host runs (its continuation reserves nothing)
      // or when any of its text reached the stream before an error; a turn that failed before any output is released,
      // a turn that failed while it saved its pause included, since the host never read the request.
      if (spendMeter && meteredOperationId) {
        const outcome: SpendOutcome = keepStreamContextActive || turnMetricsStatus === 'ok' || outputReached ? 'consumed' : 'released';
        try {
          await spendMeter.settle({
            operationId: meteredOperationId,
            outcome,
            ...(spendAttempt === undefined ? {} : { attempt: spendAttempt }),
            usage: outcome === 'consumed' ? turnMetricsUsage : undefined,
          });
        } catch (settleError) {
          console.warn(`AgentOSOrchestrator: the spend meter could not settle stream ${agentOSStreamId}; its reconciler will.`, settleError);
        }
      }
      recordAgentOSTurnMetrics({
        durationMs: Date.now() - turnStartedAt,
        status: turnMetricsStatus,
        personaId: turnMetricsPersonaId,
        usage: turnMetricsUsage,
        taskOutcomeStatus: turnMetricsTaskOutcome?.status,
        taskOutcomeScore: turnMetricsTaskOutcome?.score,
      });

      // Close only after settlement, so stream readers can immediately read the turn's charge or release.
      // A host-tool pause keeps the stream and its context for the continuation. A turn whose error handling failed
      // before its error chunk is left open: its failure leaves this method, and orchestrateTurn's fallback pushes
      // the error to the stream and closes it, so the caller never reads a clean end in place of the error.
      if (!keepStreamContextActive) {
        if (!errorReportOwed) {
          await this.dependencies.streamingManager.closeStream(
            agentOSStreamId,
            turnMetricsStatus === 'error' ? 'Error during turn processing.' : 'Processing complete.'
          );
        }
        this.activeStreamContexts.delete(agentOSStreamId);
        console.log(
          `AgentOSOrchestrator: Finished processing for AgentOS Stream ${agentOSStreamId}. Context removed.`
        );
      } else {
        console.log(
          `AgentOSOrchestrator: Stream ${agentOSStreamId} retained for external tool continuation.`
        );
      }
    }
  }

  /**
   * Handles the result of an external tool execution, feeding it back into the
   * relevant GMI instance for continued processing.
   * Delegates to {@link ExternalToolResultHandler}.
   */
  public async orchestrateToolResult(
    agentOSStreamId: StreamId,
    toolCallId: string,
    toolName: string,
    toolOutput: any,
    isSuccess: boolean,
    errorMessage?: string
  ): Promise<void> {
    this.ensureInitialized();
    return this.toolResultHandler.orchestrateToolResult(
      agentOSStreamId, toolCallId, toolName, toolOutput, isSuccess, errorMessage
    );
  }

  /**
   * Handles one or more external tool results in batch.
   * Delegates to {@link ExternalToolResultHandler}.
   */
  public async orchestrateToolResults(
    agentOSStreamId: StreamId,
    toolResults: AgentOSToolResultInput[],
    guards: AgentOSOrchestratorGuards = {}
  ): Promise<void> {
    this.ensureInitialized();
    return this.toolResultHandler.orchestrateToolResults(
      agentOSStreamId,
      toolResults,
      guards.toolCallGate,
      guards.onContinuationTaken,
      guards.emitGuardrailMemory,
      guards.premiseCoordinator,
    );
  }

  // processGMIOutput, transformAndPushGMIChunk, constructGMITurnInput, and
  // filterTurnPlanForDisabledSessionSkills — delegated to this.chunkTransformer (GMIChunkTransformer)

  /**
   * Shuts down the AgentOSOrchestrator.
   * Currently, this mainly involves clearing active stream contexts.
   * Dependencies like GMIManager are assumed to be shut down by AgentOS.
   *
   * @public
   * @async
   * @returns {Promise<void>} A promise that resolves when shutdown is complete.
   */
  public async shutdown(): Promise<void> {
    console.log('AgentOSOrchestrator: Shutting down...');
    // Notify and close streams managed by StreamingManager for contexts held here
    for (const streamId of this.activeStreamContexts.keys()) {
      try {
        await this.dependencies.streamingManager.closeStream(
          streamId,
          'Orchestrator shutting down.'
        );
      } catch (e: any) {
        console.error(
          `AgentOSOrchestrator: Error closing stream ${streamId} during shutdown: ${e.message}`
        );
      }
    }
    this.activeStreamContexts.clear();
    this.streamRuns.clear();
    this.telemetry?.kpiWindows.clear();
    this.telemetry?.alertState.clear();
    this.initialized = false;
    console.log('AgentOSOrchestrator: Shutdown complete.');
  }
}
