/**
 * @fileoverview Emergent Capability Engine — public API barrel.
 * @module @framers/agentos/emergent
 *
 * Re-exports all types, interfaces, and constants from the emergent module.
 * Import from this barrel to avoid deep path coupling to internal files.
 *
 * @example
 * ```ts
 * import type { EmergentTool, ForgeToolRequest, DEFAULT_EMERGENT_CONFIG } from '@framers/agentos/emergent';
 * ```
 */

export * from './types.js';
// The tool forge's own result. The package root's `ForgeResult` is the agent forge's (below), so hosts read this one
// under a name of its own.
export type { ForgeResult as ToolForgeResult } from './types.js';
// The forge trace: one typed record of a forge, whatever its outcome.
export { FORGE_TRACE_VERSION, FORGE_TRACE_STAGES } from './ForgeTrace.js';
export type {
  ForgeTraceOutcome,
  KnownForgeTraceStage,
  ForgeTraceStage,
  ForgeTraceCut,
  ForgeTraceUnserializable,
  ForgeTraceValue,
  ForgeTraceText,
  ForgeTraceRequest,
  ForgeTraceTest,
  ForgeTraceTestRun,
  ForgeTraceJudgeDetail,
  ForgeTraceExecutor,
  ForgeTraceAuthor,
  ForgeTraceVerdict,
  ForgeTraceProvenance,
  ForgeTraceSizes,
  ForgeTrace,
} from './ForgeTrace.js';
export {
  type SelfImprovementConfig,
  type SelfImprovementOverrides,
  DEFAULT_SELF_IMPROVEMENT_CONFIG,
  resolveSelfImprovementConfig,
} from './SelfImprovementConfig.js';
export { ComposableToolBuilder } from './ComposableToolBuilder.js';
export { createStepGate, checkChainable, COMPOSE_NEEDS_GATE_MESSAGE, MAX_COMPOSITION_DEPTH } from './StepGate.js';
export type { StepGate, StepGateOptions, Chainability, ChainRefusalCode } from './StepGate.js';
export { SandboxedToolForge } from './SandboxedToolForge.js';
export type { SandboxedToolForgeConfig } from './SandboxedToolForge.js';
export { InProcessExecutor } from './executor/InProcessExecutor.js';
export { QuickJSExecutor, QuickJSUnavailableError, QUICKJS_VERSION } from './executor/QuickJSExecutor.js';
export type { ExecutorRunRequest, ExecutorRunResult, ForgedCodeExecutor } from './executor/types.js';
export { CAPABILITY_NAMES, CAPABILITY_ALIASES, normalizeAllowlist, toSandboxApis } from './capabilities.js';
export { CeilingError, checkRequest, grantedCapabilities, narrowToForge, resolveCeiling, CEILING_DEFAULTS } from './ceiling.js';
export type { CeilingErrorCode, ResolvedCeiling } from './ceiling.js';
export {
  parsePersistedSource,
  inferRequestFromCode,
  requestFromImplementation,
  parseStoredRequest,
} from './persisted-source.js';
export type { PersistedSource } from './persisted-source.js';
export { EmergentToolRegistry } from './EmergentToolRegistry.js';
export type {
  IStorageAdapter as EmergentRegistryStorageAdapter,
  AuditEntry,
} from './EmergentToolRegistry.js';
export {
  EMERGENT_TOOL_PACKAGE_SCHEMA_VERSION,
  buildEmergentToolPackage,
  serializeEmergentToolPackage,
  parseEmergentToolPackage,
  materializeEmergentToolFromPackage,
} from './ToolPackage.js';
export type {
  PortableSandboxImplementation,
  PortableToolImplementation,
  EmergentToolPackageManifest,
  BuildEmergentToolPackageOptions,
  MaterializeEmergentToolFromPackageOptions,
} from './ToolPackage.js';
export { EmergentJudge } from './EmergentJudge.js';
export type { ToolCandidate, EmergentJudgeConfig } from './EmergentJudge.js';
export { EmergentCapabilityEngine } from './EmergentCapabilityEngine.js';
export type {
  EmergentCapabilityEngineDeps,
  EmergentExecutableTool,
  FailedToolLoad,
  LoadedToolOutcome,
  LoadPersistedToolsOptions,
  LoadPersistedToolsResult,
} from './EmergentCapabilityEngine.js';
export { ForgeToolMetaTool } from './ForgeToolMetaTool.js';
export type { ForgeToolInput } from './ForgeToolMetaTool.js';
export { EMERGENT_CONFIG_SWITCHES, resolveEmergentTooling } from './emergentTooling.js';
export type { EmergentConfigSwitch, EmergentToolingConfig, EmergentToolingDecision } from './emergentTooling.js';
export {
  exportToolAsSkill,
  buildCapabilityYaml,
  writeSkillFile,
  exportToolAsSkillPack,
  SkillExportRefusedError,
} from './SkillExporter.js';
export { InvalidToolNameError } from './ToolName.js';
export type { ToolNameProblem } from './ToolName.js';
export { AdaptPersonalityTool } from './AdaptPersonalityTool.js';
export { ManageSkillsTool } from './ManageSkillsTool.js';
export { CreateWorkflowTool } from './CreateWorkflowTool.js';
export { SelfEvaluateTool } from './SelfEvaluateTool.js';
export { PersonalityMutationStore } from './PersonalityMutationStore.js';
export type { PersonalityMutation, PersonalityMutationStoreOptions, RecordMutationInput, DecayResult } from './PersonalityMutationStore.js';
export type { SelfImprovementToolDeps } from './EmergentCapabilityEngine.js';

// Forge observability — instrumentation for consumers that want live
// visibility into forge health (rejection-reason histogram, shape-check
// pre-validator, schema inference from testCases, capture wrapper,
// aggregator).
export {
  classifyForgeRejection,
  type ForgeRejectionCategory,
} from './ForgeRejectionClassifier.js';
export {
  validateForgeShape,
  type ForgeShapeRequest,
} from './ForgeShapeValidator.js';
export {
  inferSchemaFromTestCases,
  type ForgeSchemaInferenceRequest,
} from './ForgeSchemaInference.js';
export {
  wrapForgeTool,
  type CapturedForge,
  type ForgeLogEvent,
  type WrapForgeToolOptions,
} from './wrapForgeTool.js';
export {
  ForgeStatsAggregator,
  emptyForgeStats,
  type ForgeStats,
} from './ForgeStatsAggregator.js';

// Emergent agent synthesis — used by the hierarchical strategy when
// emergent.enabled is true to spawn new specialist sub-agents at runtime.
export { EmergentAgentForge } from './EmergentAgentForge.js';
export type {
  AgentSpec,
  ForgeDefaults,
  ForgeResult,
} from './EmergentAgentForge.js';
export { EmergentAgentJudge } from './EmergentAgentJudge.js';
export type {
  EmergentAgentJudgeConfig,
  AgentVerdict,
  JudgeGenerateText,
} from './EmergentAgentJudge.js';
