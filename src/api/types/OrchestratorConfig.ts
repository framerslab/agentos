/**
 * @fileoverview Configuration types for the AgentOSOrchestrator.
 * Extracted from AgentOSOrchestrator.ts for readability.
 */

import type { RollingSummaryCompactionConfig } from '../../core/conversation/RollingSummaryCompactor';
import type { PromptProfileConfig } from '../structured/prompting/PromptProfileRouter';
import type { GMIManager } from '../../cognition/substrate/GMIManager';
import type { IToolOrchestrator } from '../../core/tools/IToolOrchestrator';
import type { ConversationManager } from '../../core/conversation/ConversationManager';
import type { StreamingManager } from '../../core/streaming/StreamingManager';
import type { AIModelProviderManager } from '../../core/llm/providers/AIModelProviderManager';
import type { ITurnPlanner } from '../../orchestration/turn-planner/TurnPlanner';
import type { IRollingSummaryMemorySink } from '../../core/conversation/IRollingSummaryMemorySink';
import type { ILongTermMemoryRetriever } from '../../core/conversation/ILongTermMemoryRetriever';
import type { ISpendMeter } from '../../safety/runtime/SpendMeter';

// ---------------------------------------------------------------------------
// Rolling Summary Compaction Profiles
// ---------------------------------------------------------------------------

export interface RollingSummaryCompactionProfileDefinition {
  config: RollingSummaryCompactionConfig;
  systemPrompt?: string;
}

/**
 * Rolling-summary compaction profiles, one picked for each turn by the turn's mode (`customFlags.mode`, else the persona
 * id): the profile `defaultProfileByMode` maps the mode to, else `defaultProfileId`. The profiles share the
 * conversation's one summary state (`rollingSummaryStateKey`), and the `headMessagesToKeep` of the pass that first
 * wrote it stays the conversation's head under every profile.
 */
export interface RollingSummaryCompactionProfilesConfig {
  defaultProfileId: string;
  defaultProfileByMode?: Record<string, string>;
  profiles: Record<string, RollingSummaryCompactionProfileDefinition>;
}

// ---------------------------------------------------------------------------
// Long-Term Memory Recall
// ---------------------------------------------------------------------------

export type LongTermMemoryRecallProfile =
  | 'aggressive'
  | 'balanced'
  | 'conservative';

export interface AgentOSLongTermMemoryRecallConfig {
  profile?: LongTermMemoryRecallProfile;
  cadenceTurns?: number;
  forceOnCompaction?: boolean;
  maxContextChars?: number;
  topKByScope?: Partial<Record<'user' | 'persona' | 'organization', number>>;
}

// ---------------------------------------------------------------------------
// Tenant Routing
// ---------------------------------------------------------------------------

export type TenantRoutingMode = 'multi_tenant' | 'single_tenant';

export interface AgentOSTenantRoutingConfig {
  mode?: TenantRoutingMode;
  defaultOrganizationId?: string;
  strictOrganizationIsolation?: boolean;
}

// ---------------------------------------------------------------------------
// Task Outcome Telemetry
// ---------------------------------------------------------------------------

export type TaskOutcomeTelemetryScope =
  | 'global'
  | 'organization'
  | 'organization_persona';

export interface AgentOSTaskOutcomeTelemetryConfig {
  enabled?: boolean;
  rollingWindowSize?: number;
  scope?: TaskOutcomeTelemetryScope;
  emitAlerts?: boolean;
  alertBelowWeightedSuccessRate?: number;
  alertMinSamples?: number;
  alertCooldownMs?: number;
}

// ---------------------------------------------------------------------------
// Adaptive Execution
// ---------------------------------------------------------------------------

export interface AgentOSAdaptiveExecutionConfig {
  enabled?: boolean;
  minSamples?: number;
  minWeightedSuccessRate?: number;
  forceAllToolsWhenDegraded?: boolean;
  /** Allow a degraded turn to relax fail_closed unless the request explicitly requires it. Defaults to false. */
  forceFailOpenWhenDegraded?: boolean;
}

// ---------------------------------------------------------------------------
// Telemetry Store Interface
// ---------------------------------------------------------------------------

export type TaskOutcomeKpiWindowEntry = {
  status: 'success' | 'partial' | 'failed';
  score: number;
  timestamp: number;
};

export interface ITaskOutcomeTelemetryStore {
  loadWindows(): Promise<Record<string, TaskOutcomeKpiWindowEntry[]>>;
  saveWindow(scopeKey: string, entries: TaskOutcomeKpiWindowEntry[]): Promise<void>;
}

// ---------------------------------------------------------------------------
// Orchestrator Config & Dependencies
// ---------------------------------------------------------------------------

export interface AgentOSOrchestratorConfig {
  /** Maximum model steps per turn. Defaults to five. */
  maxToolCallIterations?: number;
  /** Milliseconds from preparation until the turn commits. A positive finite limit stops the turn with SYS_TIMEOUT. */
  defaultAgentTurnTimeoutMs?: number;
  /** initialize() defaults to true. AgentOS.create() keeps its factory's ENABLE_PERSISTENCE value unless the host sets this field. */
  enableConversationalPersistence?: boolean;
  /** Unset or null means no profile. Pass DEFAULT_PROMPT_PROFILE_CONFIG to opt into the built-in profile set. */
  promptProfileConfig?: PromptProfileConfig | null;
  rollingSummaryCompactionConfig?: RollingSummaryCompactionConfig | null;
  rollingSummaryCompactionProfilesConfig?: RollingSummaryCompactionProfilesConfig | null;
  rollingSummarySystemPrompt?: string;
  /**
   * The conversation metadata key that holds the rolling summary's state (`rollingSummaryState` by default): the
   * summary, its boundary and the head it was built with. Every compaction profile reads and writes this one state.
   */
  rollingSummaryStateKey?: string;
  longTermMemoryRecall?: AgentOSLongTermMemoryRecallConfig;
  tenantRouting?: AgentOSTenantRoutingConfig;
  taskOutcomeTelemetry?: AgentOSTaskOutcomeTelemetryConfig;
  adaptiveExecution?: AgentOSAdaptiveExecutionConfig;
}

export interface AgentOSOrchestratorDependencies {
  gmiManager: GMIManager;
  toolOrchestrator: IToolOrchestrator;
  conversationManager: ConversationManager;
  streamingManager: StreamingManager;
  modelProviderManager: AIModelProviderManager;
  turnPlanner?: ITurnPlanner;
  rollingSummaryMemorySink?: IRollingSummaryMemorySink;
  longTermMemoryRetriever?: ILongTermMemoryRetriever;
  taskOutcomeTelemetryStore?: ITaskOutcomeTelemetryStore;
  /** The spend meter `processRequest` reserved against; the turn heartbeats and settles the reservation by `input.operationId`. */
  spendMeter?: ISpendMeter;
  /** Refuses a new turn while a continuation owns the conversation. */
  assertContinuationIdle?: (conversationId: string) => void;
  /** Claims the conversation before a turn shuts down its session's GMI. Returns the setup release. */
  holdPersonaRefresh?: (conversationId: string) => () => void;
}
