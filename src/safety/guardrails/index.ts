/**
 * @module guardrails
 *
 * Guardrails system for content safety and policy enforcement.
 *
 * Guardrails intercept content at two points:
 * 1. **Input** - Before user messages enter the orchestration pipeline
 * 2. **Output** - Before agent responses are streamed to the client
 *
 * @example Basic guardrail
 * ```typescript
 * import {
 *   IGuardrailService,
 *   GuardrailAction,
 *   type GuardrailInputPayload
 * } from '@framers/agentos/safety/guardrails';
 *
 * class ContentFilter implements IGuardrailService {
 *   async evaluateInput({ input }: GuardrailInputPayload) {
 *     if (containsProhibitedContent(input.textInput)) {
 *       return {
 *         action: GuardrailAction.BLOCK,
 *         reason: 'Content policy violation'
 *       };
 *     }
 *     return null;
 *   }
 * }
 * ```
 *
 * @example Cross-agent supervision
 * ```typescript
 * import {
 *   ICrossAgentGuardrailService,
 *   GuardrailAction
 * } from '@framers/agentos/safety/guardrails';
 *
 * class SupervisorGuardrail implements ICrossAgentGuardrailService {
 *   observeAgentIds = ['worker-1', 'worker-2'];
 *   canInterruptOthers = true;
 *
 *   async evaluateCrossAgentOutput({ sourceAgentId, chunk }) {
 *     // Supervise worker agents' outputs
 *   }
 * }
 * ```
 */

// Core guardrail interface and types
export {
  GuardrailAction,
  type GuardrailConfig,
  type GuardrailContext,
  type GuardrailEvaluationResult,
  type GuardrailHold,
  type GuardrailInputPayload,
  type GuardrailMemoryLookup,
  type GuardrailMemoryLookupHit,
  type GuardrailMemoryLookupQuery,
  type GuardrailOutputPayload,
  type GuardrailOutputPreflightPayload,
  type GuardrailOutputPreflightResult,
  type IGuardrailService,
} from './IGuardrailService';

// Guardrail dispatcher functions
export {
  computePreflightEvidenceDigest,
  createGuardrailBlockedStream,
  createToolCallGate,
  evaluateInputGuardrails,
  guardrailOutcomeOf,
  holdResult,
  isGuardrailHold,
  toModerationEvaluation,
  type GuardrailInputOutcome,
  type GuardrailMetadataEntry,
  type GuardrailOutcome,
  type GuardrailOutputOptions,
  type GuardrailOutputVerdict,
  type GuardrailPreflightEntryState,
  type GuardrailToolCallGate,
  type ModerationEvaluation,
  wrapOutputGuardrails,
} from './guardrailDispatcher';

// Guards a deployment requires: the boot and request checks and the fail-closed posture; the moderation posture
export {
  assertRequiredGuardrails,
  checkRequiredGuardrails,
  preflightFailureBlockOf,
  settledPreflight,
  unwrapGuardrailService,
  withModerationPosture,
  withRequiredPosture,
  type ActiveGuardrail,
  type GuardrailStage,
  type ModerationPostureOptions,
  type RequiredGuardrailReport,
  type RequiredGuardrailSpec,
} from './requiredGuardrails';

// Content between people: one entry point, a closed posture, a typed context
export {
  moderateContent,
  type ContentUnderReview,
  type ModerateContentOptions,
  type ModerationDecision,
  type ModerationOutcome,
} from './contentModeration';
export { assertModerationContext, type ModerationContext, type ModerationSurface } from './ModerationContext';

// Text a person wrote, framed so a model reads it as data
export { UNTRUSTED_EVIDENCE_NOTICE, frameUntrustedEvidence, type FramedEvidence } from './untrustedEvidence';

// Two-phase parallel guardrail dispatcher
export { ParallelGuardrailDispatcher, type GuardrailToolCallVerdict } from './ParallelGuardrailDispatcher';

// A guard over a reviewed phrase list, with a judge behind it and a fixed reply per rule
export {
  PhraseListGuardrail,
  StaticPhraseListSource,
  createLlmPhraseJudge,
  createPhraseListPack,
  normalizePhraseText,
  phraseMatches,
  type PhraseEntry,
  type PhraseJudge,
  type PhraseJudgeVerdict,
  type PhraseListGuardrailOptions,
  type PhraseListSnapshot,
  type PhraseListSource,
} from './builtin/PhraseListGuardrail';

// A guard over an input's images: match checks first, one capture, a closed default
export {
  ImageGuardrail,
  type ImageCheck,
  type ImageCheckResult,
  type ImageGuardrailOptions,
  type ImageUnderReview,
} from './builtin/ImageGuardrail';

// Unicode-safe reversible profanity masking, financial integrity, broadcast sink gate, escalation & degraded failover
export {
  DEFAULT_MILD_PROFANITY_TERMS,
  DEFAULT_STRONG_PROFANITY_TERMS,
  ProfanityMaskGuardrail,
  buildNormalizedOffsetMap,
  maskProfanityText,
  type ProfanityMaskGuardrailOptions,
  type ProfanityMaskOptions,
  type ProfanityMaskResult,
} from './builtin/ProfanityMaskGuardrail';

export {
  FINANCIAL_INTEGRITY_REASON_CODES,
  FinancialIntegrityGuardrail,
  type FinancialIntegrityGuardrailOptions,
  type FinancialIntegrityReasonCode,
} from './builtin/FinancialIntegrityGuardrail';

export {
  BROADCAST_SAFE_REASON_CODES,
  BroadcastSafeGuardrail,
  type BroadcastSafeGuardrailOptions,
} from './builtin/BroadcastSafeGuardrail';

export {
  ModerationEscalationTracker,
  OPAQUE_SAFETY_BLOCK_MESSAGE,
  type EscalationTier,
  type ModerationEscalationDecision,
  type ModerationEscalationOptions,
} from './ModerationEscalationTracker';

export {
  resolveDegradedModeration,
  type DegradedModerationOptions,
  type DegradedModerationPolicy,
  type DegradedResolution,
  type ModerationHealthState,
} from './degradedModeration';

// Active false-premise contradiction guard: cue-gated two-stage verification and Phase-1 sanitization
export {
  DEFAULT_PRIOR_CLAIM_CUES,
  PREMISE_CONTRADICTION_REASON_CODES,
  PremiseClaimVerdictSchema,
  PremiseContradictionGuardrail,
  PremiseDraftVerdictSchema,
  PremiseKindSchema,
  computePremiseVerifierMaxTokens,
  createLlmClaimVerifier,
  createLlmDraftEvaluator,
  createLlmPremiseChecker,
  createPremiseContradictionPack,
  extractPremiseGuardOutcome,
  hasPriorClaimCue,
  mergePremiseGuardOutcome,
  parsePremiseVerdictJson,
  verifyContradictingQuote,
  type LlmPremiseCheckerOptions,
  type PremiseCheckInput,
  type PremiseChecker,
  type PremiseClaimCheckInput,
  type PremiseClaimVerdict,
  type PremiseClaimVerifier,
  type PremiseContradictionGuardrailOptions,
  type PremiseDraftEvalInput,
  type PremiseDraftEvaluator,
  type PremiseDraftVerdict,
  type PremiseGuardVerdict,
  type PremiseKind,
  type PremiseVerdict,
  type TurnPremiseGuardOutcome,
} from './builtin/PremiseContradictionGuardrail';

// Standalone drop-in false-premise guard & write-back memory gating for any LLM or memory stack
export {
  createPremiseGuard,
  verifyPremise,
  type PremiseCheckAction,
  type PremiseCheckResult,
  type PremiseCheckTurnInput,
  type PremiseDraftSource,
  type PremiseGuard,
  type PremiseGuardCallTrace,
  type PremiseGuardLlmCallback,
  type PremiseGuardLlmRequest,
  type PremiseGuardLlmResponse,
  type PremiseGuardLlmStage,
  type PremiseGuardLlmUsage,
  type PremiseGuardOptions,
  type PremiseGuardUsage,
  type PremiseHistoryMessage,
  type PremiseInput,
  type PremiseMemoryMessage,
  type PremiseMemoryPlan,
  type PremiseMemoryReplacement,
  type PremisePreflightMemoryPlan,
  type PremisePreflightStatus,
  type PremisePreflightVerdict,
  type PremiseRecordItem,
  type PremiseRecordObject,
  type PremiseRecordResolver,
  type PremiseRecordSource,
  type PremiseRecordValue,
  type PremiseUserMessageFields,
} from './standalonePremiseGuard';

// Standalone zero-dependency Tier-0 PII & secret guard with reversible vaulting
export {
  ALL_STANDALONE_PII_CATEGORIES,
  CLINICAL_PII_CATEGORIES,
  FINANCIAL_PII_CATEGORIES,
  PERSONAL_PII_CATEGORIES,
  ReversiblePiiVault,
  SECRET_PII_CATEGORIES,
  createPiiGuard,
  formatStandalonePiiMatch,
  isSecretPiiCategory,
  isValidAbaRoutingNumber,
  isValidIban,
  isValidLuhn,
  isValidNpi,
  redactPii,
  type ImmuneSpan,
  type PiiGuard,
  type PiiGuardServiceAdapterOptions,
  type ReversibleVaultOptions,
  type StandalonePiiAuditReceipt,
  type StandalonePiiCategory,
  type StandalonePiiGuardOptions,
  type StandalonePiiMatch,
  type StandalonePiiPreset,
  type StandalonePiiRedactResult,
  type StandalonePiiScanResult,
  type StandaloneRedactionStyle,
  type VaultRestoreResult,
} from './standalonePiiGuard';

// Bounded sliding-window streaming PII & secret redaction for AsyncIterable & Web Streams
export {
  StreamGuardBlockedError,
  StreamingPiiRedactor,
  createGuardTransformStream,
  guardStream,
  type StreamGuardOptions,
  type StreamGuardReceipt,
} from './guardStream';

// Official GUARDS.md frontmatter parser & monotonic-tightening inheritance merger
export {
  GuardsPolicyParseError,
  createDefaultGuardsPolicy,
  mergeGuardsPolicies,
  parseGuardsPolicy,
  parseGuardsPolicySafe,
  type GuardsBoundariesPolicy,
  type GuardsPiiPolicy,
  type GuardsPolicy,
  type GuardsPolicyMode,
  type GuardsPolicyPreset,
  type GuardsPremisePolicy,
  type MemoryWriteBoundaryAction,
  type TextBoundaryAction,
  type ToolCallBoundaryAction,
} from './guardsPolicy';

// Framework-agnostic 5-boundary guardrails pipeline
export {
  createGuardPipeline,
  type GuardAuditEvent,
  type GuardBoundaryName,
  type GuardInputResult,
  type GuardMemoryWriteResult,
  type GuardPipeline,
  type GuardPipelineOptions,
  type GuardToolCallResult,
  type GuardToolOutputResult,
} from './createGuardPipeline';

// Cross-agent guardrail interface and types
export {
  type CrossAgentOutputPayload,
  type ICrossAgentGuardrailService,
  isCrossAgentGuardrail,
  shouldObserveAgent,
} from './ICrossAgentGuardrailService';

// Sentence boundary buffer for streaming evaluation
export { SentenceBoundaryBuffer } from './SentenceBoundaryBuffer';

// Cross-agent guardrail dispatcher
export {
  type CrossAgentEvaluationResult,
  type CrossAgentGuardrailContext,
  evaluateCrossAgentGuardrails,
  filterCrossAgentGuardrails,
  wrapWithCrossAgentGuardrails,
} from './crossAgentGuardrailDispatcher';
