// File: backend/agentos/cognitive_substrate/IGMI.ts
/**
 * @fileoverview Defines the core interface (IGMI) for a Generalized Mind Instance,
 * its configuration, inputs, outputs, states, and related data structures.
 * The GMI is the central cognitive engine in AgentOS.
 * @module backend/agentos/cognitive_substrate/IGMI
 */

import { IPersonaDefinition } from './personas/IPersonaDefinition';
import { IWorkingMemory } from './memory/IWorkingMemory';
import type { IPromptEngine, PromptCacheLayout } from '../../core/llm/IPromptEngine';
import { IRetrievalAugmentor } from '../rag/IRetrievalAugmentor';
import type { ConversationMessage } from '../../core/conversation/ConversationMessage';
import type { NormalizedUserFeedback } from './userFeedback';
// Assuming AIModelProviderManager is correctly exported from this path
import { AIModelProviderManager } from '../../core/llm/providers/AIModelProviderManager';
import { IUtilityAI } from '../nlp/ai_utilities/IUtilityAI';
// Assuming IToolOrchestrator is correctly exported from this path
import { IToolOrchestrator } from '../../core/tools/IToolOrchestrator';
import type { ToolEffectRecord } from '../../core/tools/ITool';
import type { ChatMessage, ModelUsage, ThinkingBlock } from '../../core/llm/providers/IProvider';
import type { HexacoTraitValues } from './personas/hexaco';
import type { ILearnerSession } from '../learning/types.js';
import type { AgencyLaunchFrame } from '../../api/runtime/agencyLaunch/types';
import type { SoulTurnMemory } from './soulTurnMemory';
import type { GuardrailMemoryLookup } from '../../safety/guardrails/IGuardrailService';
import type { TurnPremiseGuardOutcome } from '../../safety/guardrails/builtin/PremiseContradictionGuardrail';

/**
 * Defines the possible moods a GMI can be in, influencing its behavior and responses.
 * These moods can be adapted based on interaction context or self-reflection.
 * @enum {string}
 */
export enum GMIMood {
  NEUTRAL = 'neutral',
  FOCUSED = 'focused',
  EMPATHETIC = 'empathetic',
  CURIOUS = 'curious',
  ASSERTIVE = 'assertive',
  ANALYTICAL = 'analytical',
  FRUSTRATED = 'frustrated',
  CREATIVE = 'creative',
  HELPFUL = 'helpful',
  PATIENT = 'patient',
}

/**
 * Defines the primary operational states of a GMI.
 * @enum {string}
 */
export enum GMIPrimeState {
  IDLE = 'idle',
  INITIALIZING = 'initializing',
  READY = 'ready',
  PROCESSING = 'processing',
  AWAITING_TOOL_RESULT = 'awaiting_tool_result',
  REFLECTING = 'reflecting', // Added based on GMI.ts usage
  ERRORED = 'errored',
  SHUTTING_DOWN = 'shutting_down',
  SHUTDOWN = 'shutdown',
}

/**
 * Represents the contextual information about the user interacting with the GMI.
 * @interface UserContext
 */
export interface UserContext {
  userId: string;
  /** The subject the turn's conversation memory is keyed by: the session's user, else the session. Set by `agent()` and `gmi()`. */
  memorySubject?: { kind: 'user' | 'session'; id: string };
  skillLevel?: string;
  preferences?: Record<string, any>;
  pastInteractionSummary?: string;
  currentSentiment?: string;
  [key: string]: any;
}

/**
 * Represents the contextual information about the task the GMI is currently handling.
 * @interface TaskContext
 */
export interface TaskContext {
  taskId: string;
  domain?: string;
  complexity?: string;
  goal?: string;
  status?: 'not_started' | 'in_progress' | 'blocked' | 'requires_clarification' | 'completed' | 'failed';
  requirements?: string;
  progress?: number;
  [key: string]: any;
}

/**
 * Bounded turn-posture adaptation synthesized from a reflective metaprompt
 * (`gmi_frustration_recovery`, `gmi_confusion_clarification`, `gmi_error_recovery`,
 * or a custom metaprompt directive). Injected into the volatile turn envelope
 * (`stability: 'turn'`, `priority: 65`) without modifying the cached static prefix.
 */
export interface ActiveMetapromptAdaptation {
  sourceMetapromptId: string;
  kind:
    | 'frustration_recovery'
    | 'confusion_clarification'
    | 'error_recovery'
    | 'self_reflection'
    | 'custom';
  strategy: string;
  rationale?: string;
  mood?: GMIMood;
  userSkillLevel?: string;
  taskComplexity?: string;
  /** Content key of the latest user turn when the adaptation was recorded, used to preserve state across rebuilt GMI session hydration. */
  anchorUserMessageKey?: string;
  /** Remaining calm user turns before automatic decay to baseline. */
  remainingTurns: number;
}

/**
 * Describes a request from the LLM to call a specific tool/function.
 * @interface ToolCallRequest
 */
export interface ToolCallRequest {
  id: string;
  name: string;
  arguments: Record<string, any>;
  /**
   * Gemini thought signature for this call, kept so the next Gemini 3 turn can
   * replay it. See `ChatMessage.tool_calls[].thoughtSignature`.
   */
  thoughtSignature?: string;
}

/**
 * Represents the result of a tool execution, structured to be sent back to the LLM.
 * @interface ToolCallResult
 */
export interface ToolCallResult {
  toolCallId: string;
  /** The host still owes the result of this checked call. */
  awaitsHost?: boolean;
  /** The arguments that passed validation for a host call. @internal */
  hostArguments?: ToolCallRequest['arguments'];
  toolName: string;
  output: any;
  isError?: boolean;
  errorDetails?: any;
  /** The call's effects, as the tool's result carried them (see `ToolExecutionResult.effects`). */
  effects?: ToolEffectRecord[];
}

/**
 * Why a {@link GMIToolCallGate} refused a call.
 * @interface GMIToolCallRefusal
 */
export interface GMIToolCallRefusal {
  /** Why the call was refused. The model reads it in the refused tool result. */
  reason: string;
  /** A machine-readable code for the rule that refused the call. */
  reasonCode?: string;
  /** The id of the guardrail that refused the call, when it has one. */
  guardrailId?: string;
}

/**
 * What the GMI tells a {@link GMIToolCallGate} beside the call it asks about.
 * @interface GMIToolCallGateContext
 */
export interface GMIToolCallGateContext {
  /**
   * Every call of the model step the call belongs to, in the order the model asked for them, the call among them. The
   * GMI asks about each call of a step before the first of them runs and passes the same array with each question, so
   * a gate can judge the calls together as well as one by one.
   */
  stepCalls?: readonly ToolCallRequest[];
  /** Calls in this step that the host runs. @internal */
  hostCalls?: ReadonlySet<ToolCallRequest>;
  /**
   * The sources the turn retrieved for the model. A live continuation keeps them.
   * After a restart the gate receives the sources retrieved again for this turn.
   */
  ragSources?: import('../rag/IRetrievalAugmentor.js').RagRetrievedChunk[];
}

/**
 * Asked before the GMI runs a call of its own tool round. Resolving to null lets the call run. A refusal turns the call
 * into a refused tool result that the model reads (an error with the code `AUTH_PERMISSION_DENIED`, as a permission
 * refusal is recorded), and the tool is not called; a gate that throws refuses the call too. The GMI asks about every
 * call of a step, with the step's calls and the turn's retrieved sources in `context`, before any call of the step
 * runs. AgentOS builds one from its output guardrails that set `config.evaluateToolCalls`: it judges each call alone,
 * then the calls of the step that pass alone together, as the stream's `TOOL_CALL_REQUEST` chunk for the step holds
 * them, each time with the turn's sources; a block on the calls together refuses each of them.
 */
export type GMIToolCallGate = (call: ToolCallRequest, context?: GMIToolCallGateContext) => Promise<GMIToolCallRefusal | null>;

/** Early turn-evidence notification fired once a model step's memory/RAG context and route are ready. */
export interface GMIMemoryContextReadyInfo {
  stepIndex: number;
  hop: number;
  memoryContext?: string;
  ragSources?: import('../rag/IRetrievalAugmentor.js').RagRetrievedChunk[];
  /** Effective `responseFormat` sent to the provider on this hop, when configured or overridden. */
  responseFormat?: unknown;
  providerId: string;
  modelId: string;
  lookupMemory?: GuardrailMemoryLookup;
}

/** Pre-commit reply check decision returned synchronously or asynchronously by `onTurnReply`. */
export type GMITurnReplyDecision =
  | { kind: 'accepted'; text: string; premiseGuardOutcome?: TurnPremiseGuardOutcome }
  | { kind: 'repair'; text: string; prompt: string }
  | { kind: 'rejected' };

/** Pre-commit reply check callback invoked before a turn commits to history and memory persistence. */
export type GMITurnReplyHook = (
  canRepair: boolean,
  draftText?: string,
) => GMITurnReplyDecision | Promise<GMITurnReplyDecision>;

/** The serializable part of one turn through its last tool step. @internal */
export interface GMIPausedTurn {
  interactionId: string;
  inputType: GMIInteractionType;
  inputMessageId?: string;
  userContextOverride?: GMITurnInput['userContextOverride'];
  taskContextOverride?: GMITurnInput['taskContextOverride'];
  messages: ChatMessage[];
  steps: number;
  limit: number;
  usage: CostAggregator;
  options: import('../../api/runtime/externalToolPause').SavedTurnOptions;
  turnTime?: number;
  executionPolicy?: NonNullable<GMITurnInput['metadata']>['executionPolicy'];
  capabilityDiscovery?: NonNullable<GMITurnInput['metadata']>['capabilityDiscovery'];
  skillPromptContext?: string;
  /** Values the conversation row cannot update in an append-only store. */
  appendOnlyPrompt?: {
    policy: import('../../core/conversation/LongTermMemoryPolicy').ResolvedLongTermMemoryPolicy | null;
    summaryState?: Record<string, unknown>;
  };
  recalled?: boolean;
  mode?: string;
  relationship?: import('../relationship/types.js').RelationshipTurnPrepResult;
  soulAnswer?: import('./soulTurnMemory').SoulTurnAnswer;
  promptProfile?: NonNullable<GMITurnInput['metadata']>['promptProfile'];
  pinnedStaticPrefixMaxTokens?: number;
  cacheDiagnostics?: { previousMessageId: string | null };
  structuredAttempts: number;
}

/**
 * Options for the continuation a tool result starts.
 * @interface GMIToolResultOptions
 */
export interface GMIToolResultOptions {
  /** The saved turn with its prepared prompt and a fresh signal. @internal */
  continuation?: GMITurnInput;
  /** The turn's processing options. The two model fields below take precedence when supplied. */
  options?: import('../../api/types/AgentOSInput').ProcessingOptions;
  /** The orchestrator can stop the continuation for another host call. @internal */
  hostRunsTools?: boolean;
  /** Asked before each call of the continuation's own tool round. Unset, the continuation asks the gate of the turn it continues. */
  toolCallGate?: GMIToolCallGate;
  /**
   * The model the continuation's model calls go to, with `preferredProviderId`, as the turn named them
   * (`AgentOSInput.options`). Unset with `preferredProviderId`, the continuation calls the model and the provider of
   * the turn it continues, which a GMI that did not run that turn does not hold.
   */
  preferredModelId?: string;
  /** The provider the continuation's model calls go to, with `preferredModelId`. */
  preferredProviderId?: string;
  /**
   * The note the continuation's requests carry: the host's note of the turn it continues (`AgentOSInput.applicationNote`).
   * Unset, they carry none.
   */
  applicationNote?: string;
  /**
   * The time the turn it continues was said (that turn's `GMITurnInput.metadata.turnTime`), in Unix milliseconds: the
   * continuation's reply is filed at it, so one turn's memories carry one time. The GMI keeps no turn's time between
   * calls; unset, the reply is filed now.
   */
  turnTime?: number;
  /** Optional early evidence callback invoked once continuation memory/RAG context and route are ready. @internal */
  onMemoryContextReady?: (info: GMIMemoryContextReadyInfo) => void;
  /** Optional sync or async pre-commit reply hook invoked before continuation memory persistence commits. @internal */
  onTurnReply?: GMITurnReplyHook;
}

/**
 * Payload for providing tool results, abstracting success/error.
 * @export
 * @interface ToolResultPayload
 */
export type ToolResultPayload =
  | { type: 'success'; result: any }
  | { type: 'error'; error: { code: string; message: string; details?: any } };


/**
 * Configuration for visual input data.
 * @export
 * @interface VisionInputData
 */
export interface VisionInputData {
    type: 'image_url' | 'base64';
    data: string; // URL string or base64 encoded string
    mimeType?: string; // e.g., 'image/jpeg', 'image/png'
    description?: string; // Optional description for the GMI
}

/**
 * Configuration for audio input data.
 * @export
 * @interface AudioInputData
 */
export interface AudioInputData {
    type: 'audio_url' | 'base64' | 'transcription';
    data: string; // URL string, base64 encoded string, or text transcription
    mimeType?: string; // e.g., 'audio/mpeg', 'audio/wav'; not applicable for 'transcription'
    languageCode?: string; // BCP-47 language code, e.g., 'en-US'
}

/**
 * Structure for aggregating cost and token usage.
 * @export
 * @interface CostAggregator
 */
export interface CostAggregator {
    totalTokens: number;
    promptTokens: number;
    completionTokens: number;
    totalCostUSD?: number;
    /**
     * Prompt-cache counts summed over the turn's billed model steps, each only when a provider reported it (a
     * reported zero is kept; a count no step reported is absent): prompt tokens read from the cache, written to it,
     * of those writes the ones with the longer lifetime, and all input tokens with the cached ones included.
     */
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    cacheCreationExtendedTokens?: number;
    inclusiveInputTokens?: number;
    breakdown?: Array<{
        providerId: string;
        modelId: string;
        tokens: number;
        promptTokens: number;
        completionTokens: number;
        costUSD?: number;
    }>;
}


/** What `GMIBaseConfig.beforeModelCall` receives for one model attempt. */
export interface GMIModelCallContext {
  turnId: string;
  /** 0-based model step within the turn, as on the step's STEP_FINISHED. */
  stepIndex: number;
  /** 0 for the primary, n for the n-th fallback hop. */
  hop: number;
  providerId: string;
  modelId: string;
  /** The validation feedback that prompted this model step, on a schema repair. @internal */
  schemaRepairPrompt?: string;
  /** The attempt's prompt, system messages included. A copy: return the messages to send instead. */
  messages: ChatMessage[];
}

/**
 * What a host's `beforeModelCall` adds to one attempt's prompt after the prompt is built, as text the GMI can count
 * before it builds that prompt (`GMIBaseConfig.modelCallAdditions`).
 *
 * @internal
 */
export interface GMIModelCallAdditions {
  /** Texts the hook writes into the prompt's system text, each joined to it with a blank line. */
  systemTexts?: readonly string[];
  /** Texts the hook inserts as messages of their own, one message a text. */
  messageTexts?: readonly string[];
}

/**
 * Base configuration required to initialize a GMI instance.
 * @interface GMIBaseConfig
 */
export interface GMIBaseConfig {
  workingMemory: IWorkingMemory;
  promptEngine: IPromptEngine;
  /**
   * Defaults to system-split. On engines that support strict-prefix, opting in
   * moves turn-specific instructions into a user message after history. Only
   * persona and conversation instructions, usage guidance and hard limits
   * retain system authority. Use the default for turn-specific system rules.
   */
  promptCacheLayout?: PromptCacheLayout;
  llmProviderManager: AIModelProviderManager;
  utilityAI: IUtilityAI;
  toolOrchestrator: IToolOrchestrator;
  retrievalAugmentor?: IRetrievalAugmentor;
  /** Cognitive memory system (personality-affected encoding/retrieval with Ebbinghaus decay). */
  cognitiveMemory?: import('../memory/CognitiveMemoryManager.js').ICognitiveMemoryManager;
  /** Optional opt-in per-user RelationshipEngine instance for closed-loop turn orchestration. */
  relationshipEngine?: import('../relationship/RelationshipEngine.js').RelationshipEngine;
  defaultLlmProviderId?: string;
  defaultLlmModelId?: string;
  /**
   * Maximum number of tool-loop iterations before the safety break engages.
   * Prevents runaway tool loops in `processTurnStream()`. Defaults to `5`.
   */
  maxToolLoopIterations?: number;
  /**
   * Runtime default for the reasoning trace's entry cap when the persona sets no
   * `reasoningTraceConfig.maxEntries`. Defaults to `500`.
   */
  defaultReasoningTraceMaxEntries?: number;
  /** Runtime default for the characters kept per trace message. Defaults to `1000`. */
  defaultReasoningTraceMaxMessageLength?: number;
  customSettings?: Record<string, any>;
  /**
   * One model layer for the turn. When set, the GMI resolves the hop through it
   * before it builds the prompt, streams through it, and moves to the next hop
   * when an attempt fails before any output with a retryable error.
   * `llmProviderManager` is then a
   * `GatewayProviderManager` (see `src/api/runtime/gatewayProviderManager.ts`).
   */
  completionGateway?: import('../../api/runtime/completionGateway.js').CompletionGateway;
  /**
   * Called for every model attempt after its prompt is built and before it is
   * sent, a fallback hop's rebuilt prompt included. Messages it returns replace
   * that attempt's prompt and do not enter the history; a hook that throws or
   * returns an empty list is recorded on the reasoning trace and the built
   * prompt is sent. `agent({ runtime: 'gmi' })` routes `onBeforeGeneration` here.
   */
  beforeModelCall?: (context: GMIModelCallContext) => Promise<ChatMessage[] | void> | ChatMessage[] | void;
  /**
   * What `beforeModelCall` will add to an attempt's prompt, asked before that prompt is built. The GMI asks it for a
   * later model call of a turn (after a tool round or a repair) that sizes a memory block, counts the texts with the
   * prompt engine's estimate (a system text with the blank line that joins it, a message with a message's overhead)
   * and adds the count to what the request carries beside its prompt: the block is sized, and the earlier history
   * and the other retrieved context reduced, with those tokens taken off the model's context. A turn's first model
   * call asks nothing and is sized as before. A function that throws, or returns nothing, reserves nothing.
   * `agent({ runtime: 'gmi' })` answers with the texts its own hook adds: the chain-of-thought instruction of a call
   * that offers tools, an agent response schema's instruction, and a `memoryProvider`'s recall message. What a host's
   * `onBeforeGeneration` adds cannot be known in advance and is never counted.
   *
   * @internal
   */
  modelCallAdditions?: (context: Omit<GMIModelCallContext, 'messages'>) => GMIModelCallAdditions | undefined | void;
  /**
   * How long `shutdown()` waits, in milliseconds, for the turns it stopped to
   * end before it closes the GMI's memories anyway. Defaults to `8000`.
   * `GMIManager` passes its own `shutdownTimeoutMs`.
   */
  shutdownTimeoutMs?: number;
  /**
   * The session's learner session, passed by a host whose `learning` option is on. The GMI asks it once per user
   * turn, before the tool loop, for the personality section (a system prompt at priority 2, after the persona's base
   * prompt) and tells each tool call the turn's learner and mode (`sessionData.learning`). A session that fails or
   * does not answer within 2,000 ms never fails the turn. The host that passes the session ends it.
   */
  learning?: ILearnerSession;
  /**
   * The persona's traits as the GMI renders them itself, when it has no learner session or the session did not
   * answer: `authored` is the registry persona's traits and `overlay` a workflow role overlay's patch. They are read
   * once, at `initialize()`, never from the persona copy `setPersonalityTrait()` replaces. Honesty-humility and
   * emotionality always come from `authored`; an overlay that names either is not applied to it, and the trace says
   * so. Without this field the GMI renders no personality section of its own.
   */
  personaTraits?: { authored: HexacoTraitValues; overlay?: HexacoTraitValues };
}

/**
 * Defines the type of interaction or input being provided to the GMI.
 * @enum {string}
 */
export enum GMIInteractionType {
  TEXT = 'text',
  MULTIMODAL_CONTENT = 'multimodal_content',
  TOOL_RESPONSE = 'tool_response',
  SYSTEM_MESSAGE = 'system_message',
  LIFECYCLE_EVENT = 'lifecycle_event',
}

/**
 * Represents a single turn of input to the GMI.
 * @interface GMITurnInput
 */
export interface GMITurnInput {
  interactionId: string;
  userId: string;
  sessionId?: string; // GMI specific session/conversation ID
  type: GMIInteractionType;
  content: string | ToolCallResult | ToolCallResult[] | Record<string, any> | Array<Record<string, any>>;
  timestamp?: Date;
  userContextOverride?: Partial<UserContext>;
  taskContextOverride?: Partial<TaskContext>;
  metadata?: Record<string, any> & {
    /** The orchestrator can stop this turn for the host to run a tool. @internal */
    hostRunsTools?: boolean;
    /** The turn being continued and the answers the model reads after it. @internal */
    pausedTurn?: GMIPausedTurn;
    hostResults?: ToolCallResult[];
    options?: Partial<ModelCompletionOptions & { preferredModelId?: string; preferredProviderId?: string; maxToolCallIterations?: number; toolChoice?: any; responseFormat?: any }>; // Added for GMI.ts usage
    userApiKeys?: Record<string, string>; // Added for GMI.ts usage
    userFeedback?: any; // Added for GMI.ts usage
    explicitPersonaSwitchId?: string; // Added for GMI.ts usage
    /**
     * The end-user id this turn's model calls send to the provider (OpenAI's
     * `user` / `safety_identifier`). Unset, the GMI sends the turn's `userId`;
     * `null` sends none. Pass an opaque or hashed id: the provider receives it.
     */
    providerUserId?: string | null;
    /**
     * True when no request of the turn may carry the user's id: the user's message is recorded with no `name`, which
     * would be its `userId` and which OpenAI's Chat Completions API receives with the message. A souled agent on the GMI
     * runtime sets it unless its host opts in to sending the end user's id (`sendUserIdToProvider`), with
     * `providerUserId: null`.
     */
    withholdUserId?: boolean;
    /**
     * The ids the turn's cognitive memory files and recalls traces under, in
     * place of the turn's `userId` and `sessionId` (the session also stands in
     * for the conversation when no `conversationId` is given). Where no
     * learning layer gives the turn's scope ids, the session's key within the
     * `user` scope is written in the session form (a leading `/`) and the
     * user's in the plain form (`/`, `%` and `:` percent-encoded), so a
     * session id that equals another person's user id names another key, and
     * the turn reads those two keys alone in that scope. Tools, the user
     * context and the reasoning trace keep the turn's own ids. Unset, memory
     * uses the turn's ids.
     */
    memoryScope?: { userId?: string; sessionId?: string } | null;
    /**
     * True on a turn that names no user: a `gmi()` session opened with no user id, `generate()` and `stream()` run as
     * their own session id, which is no user's. A learning layer reads such a turn's user as `null`.
     */
    noTurnUser?: boolean;
    /** Early evidence notification invoked once step memory/RAG context and serving route are ready. @internal */
    onMemoryContextReady?: (info: GMIMemoryContextReadyInfo) => void;
    /** Checks a completed reply after the host's generation hook, before the turn commits. @internal */
    onTurnReply?: GMITurnReplyHook;
    /** Called at the GMI's commit point, before after-turn work starts. @internal */
    onTurnCommitted?: () => void;
    /**
     * A souled agent's view of its memory rules for this turn (`souledAgent()` on the GMI runtime): the GMI asks for the
     * turn's answer once, before it scores the user's message for sentiment, and skips the analysis when the answer
     * says so, as it does for a subject whose id no memory key can be built from. A tool continuation keeps the answer
     * of the turn it continues. Internal.
     *
     * @internal
     */
    soulMemory?: SoulTurnMemory;
    /** Turn memory hook context shared across policy and relationship checks for this turn. @internal */
    turnMemoryContext?: unknown;
    /**
     * The time this turn's words were said, in Unix milliseconds (a session's `send()` and `stream()` set it from
     * their `at`). The GMI's cognitive memory recalls at it before the turn's first model call, dates the memory block's
     * lines from it (a fallback hop's block too), and files the turn's two sides at it: their `createdAt`,
     * `provenance.sourceTimestamp` and first `lastAccessedAt`. Unset, the turn runs now. The memory manager refuses a
     * value that is not a whole number of milliseconds after the epoch and no more than a day after the wall clock; the
     * turn's recall and filing then trace the failure and go on without memory. A tool continuation through
     * `handleToolResult()` or `handleToolResults()` files its reply at the time its options name
     * ({@link GMIToolResultOptions.turnTime}), since the GMI keeps no turn's time between calls. It is not
     * {@link GMITurnInput.timestamp}, which the GMI does not read.
     */
    turnTime?: number;
    /**
     * The launched team this turn's GMI sits in (`launch_agency`): the launch, the seat's role and the team's level.
     * The GMI hands each tool call of the turn a frozen copy in `sessionData.agencyLaunch`, where a launch from that
     * call reads its parent; a tool continuation that names none keeps the frame of the turn it continues.
     */
    agencyLaunch?: AgencyLaunchFrame;
    /**
     * Asked before each call of this turn's tool round runs (see {@link GMIToolCallGate}). A tool continuation that names
     * none asks the gate of the turn it continues.
     */
    toolCallGate?: GMIToolCallGate;
    /**
     * Optional conversation history snapshot to use for prompt construction.
     * When provided, the GMI should prefer this over any internal ephemeral history so
     * persona switches share conversation memory.
     */
    conversationHistoryForPrompt?: any[];
    /**
     * Optional rolling summary block (text + structured metadata) maintained by ConversationContext
     * and injected into prompts for long conversations.
     */
    rollingSummary?: { text?: string; json?: any } | null;
    /**
     * Optional prompt-profile selection for this turn (e.g., concise/deep_dive/planner/reviewer).
     */
    promptProfile?: { id: string; systemInstructions?: string; reason?: string } | null;
    /**
     * Optional planner-selected execution policy for this turn.
     */
    executionPolicy?: {
      plannerVersion?: string;
      toolFailureMode?: 'fail_open' | 'fail_closed';
      toolSelectionMode?: 'all' | 'discovered';
    } | null;
    /**
     * Optional capability discovery payload for this turn.
     * `result` is intentionally `any` to avoid hard-coupling the GMI contract to
     * a specific discovery-engine type.
     */
    capabilityDiscovery?: {
      query?: string;
      kind?: string;
      selectedToolNames?: string[];
      promptContext?: string;
      fallbackReason?: string;
      result?: any;
    } | null;
  };
}

/**
 * Defines the type of content in a `GMIOutputChunk`.
 * @enum {string}
 */
export enum GMIOutputChunkType {
  TEXT_DELTA = 'text_delta',
  TOOL_CALL_REQUEST = 'tool_call_request',
  REASONING_STATE_UPDATE = 'reasoning_state_update',
  FINAL_RESPONSE_MARKER = 'final_response_marker',
  ERROR = 'error',
  SYSTEM_MESSAGE = 'system_message', // Renamed from GMI.ts's SystemProgress to match Orchestrator
  USAGE_UPDATE = 'usage_update',
  LATENCY_REPORT = 'latency_report',
  UI_COMMAND = 'ui_command',
  /**
   * Emitted after a successful RAG retrieval during a turn so downstream
   * consumers (guardrails, grounding verification, UI source panels) can
   * see the retrieved chunks before the LLM call produces text deltas.
   * The chunk content is `{ ragSources: RagRetrievedChunk[] }`.
   */
  RAG_SOURCES_AVAILABLE = 'rag_sources_available',
  /**
   * Emitted once a user turn's memory block is assembled, only when the
   * memory manager's `recall.capture` is `'metadata+stream'`. The chunk
   * content is `{ memorySources: MemoryRecallCapture }`: ids, ranks, scores,
   * counts and timings, never a memory's text or the query's.
   */
  MEMORY_SOURCES_AVAILABLE = 'memory_sources_available',
  /**
   * One per model step that completes: the step's text, finish reason, provider, model, hop and usage.
   * A step that fails emits none: a USAGE_UPDATE with `metadata.attemptFailed: true` reports what it was
   * billed, when the provider reported that, and the turn's ERROR chunk follows. Content: StepFinishedChunkPayload.
   */
  STEP_FINISHED = 'step_finished',
  /**
   * One per result the GMI records for a call of its own tool round, failures included. Results a host
   * passes to `handleToolResults()` produce none. Content: ToolResultChunkPayload.
   */
  TOOL_RESULT = 'tool_result',
}

/**
 * Represents a chunk of output streamed from the GMI during turn processing.
 * @interface GMIOutputChunk
 */
export interface GMIOutputChunk {
  type: GMIOutputChunkType;
  content: any;
  chunkId?: string;
  interactionId: string;
  timestamp: Date;
  isFinal?: boolean;
  finishReason?: string;
  usage?: ModelUsage;
  errorDetails?: any; // Can hold GMIError.toPlainObject()
  metadata?: Record<string, any>;
}

/** Content of a STEP_FINISHED chunk. */
export interface StepFinishedChunkPayload {
  /** 0-based index of the model step within the turn. */
  stepIndex: number;
  /** The step's text: its deltas joined, or the final message content when the provider sent no deltas. */
  text: string;
  finishReason: string | null;
  providerId: string;
  modelId: string;
  /** 0 for the primary, n for the n-th fallback hop. */
  hop: number;
  usage?: ModelUsage;
  /** Model id the provider reported serving the step. */
  responseModel?: string;
  serviceTier?: string;
  /** Provider message id of the step's final chunk. */
  providerMessageId?: string;
  cacheDiagnostics?: unknown;
  /**
   * The step's schema answer when the turn asked for structured output and a completion-gateway hop
   * on Anthropic returned it, as JSON text on the JSON output format or as a forced schema tool call,
   * and it parsed; other hops return the JSON as the step's text. An answer that does not parse, and any
   * answer the output limit stopped (`max_tokens`), whose JSON can parse though it was cut, is not set
   * here: it stays the step's text, with the step's own finish reason.
   */
  structuredOutput?: unknown;
  /**
   * Set when the step's answer held the model's refusal (a provider refusal field, such as OpenAI's `refusal`). Its
   * `text` and `structuredOutput` are then no answer. Read this flag to tell a refused step; {@link refusal} holds
   * the message.
   */
  refused?: true;
  /**
   * The model's refusal message, possibly the empty string: set on a step marked {@link refused}, and only there.
   * The GMI writes both from one value, so they never disagree.
   */
  refusal?: string;
  /** The step's extended-thinking blocks (Anthropic), so a session store can replay the step. */
  thinkingBlocks?: ThinkingBlock[];
  /** The assembled cognitive memory block sent on the hop that served this step, if any. */
  memoryContext?: string;
  /** Effective `responseFormat` sent to the provider on the hop that served this step, when configured or overridden. */
  responseFormat?: unknown;
}

/** Content of a TOOL_RESULT chunk. */
export interface ToolResultChunkPayload {
  toolCallId: string;
  name: string;
  result: unknown;
  isError: boolean;
  errorDetails?: unknown;
}

/**
 * Defines configuration for audio output (Text-to-Speech).
 * @export
 * @interface AudioOutputConfig
 */
export interface AudioOutputConfig {
    provider: string;
    voiceId?: string;
    textToSpeak: string;
    url?: string;
    format?: string;
    languageCode?: string;
    customParams?: Record<string, any>;
}

/**
 * Defines configuration for generated image output.
 * @export
 * @interface ImageOutputConfig
 */
export interface ImageOutputConfig {
    provider?: string;
    promptUsed?: string;
    imageUrl?: string;
    base64Data?: string;
    format?: string;
    metadata?: Record<string, any>;
}

/**
 * Defines a command for the UI, to be interpreted by the client.
 * @export
 * @interface UICommand
 */
export interface UICommand {
    commandId: string;
    targetElementId?: string;
    payload: Record<string, any>;
    metadata?: Record<string, any>;
}

/**
 * Represents the complete, non-chunked output of a GMI turn or significant processing step.
 * This is typically the TReturn type of an AsyncGenerator yielding GMIOutputChunk.
 * @export
 * @interface GMIOutput
 */
export interface GMIOutput {
    /** Present when a checked call waits for the host. @internal */
    pausedTurn?: GMIPausedTurn;
    /**
     * `false` with `toolCalls` stops the turn for the host: the runtime saves the pending request, and the host runs
     * those calls and passes their results back. Any other output, final or naming no calls, ends the turn, or the
     * tool-result continuation, with `FINAL_RESPONSE`.
     */
    isFinal: boolean;
    responseText?: string | null;
    /** `'tool-calls'` means the step limit ran out while the model was still asking for tools. */
    finishReason?: import('../../core/llm/providers/finish-reason.js').FinishReason;
    /**
     * On an output with `isFinal: false`, the calls the host runs: the runtime reads every one of them as a call that
     * waits on the host, since a call carries no mode of its own, so a GMI leaves out of such an output the calls it ran
     * itself. On a final output, the calls of the GMI's own tool rounds, each one run or refused by the tool-call gate:
     * `FINAL_RESPONSE.finalToolCalls` lists them, and nothing waits on them.
     */
    toolCalls?: ToolCallRequest[];
    uiCommands?: UICommand[];
    audioOutput?: AudioOutputConfig;
    imageOutput?: ImageOutputConfig;
    usage?: CostAggregator;
    reasoningTrace?: ReasoningTraceEntry[]; // Included for final consolidated trace
    error?: { code: string; message: string; details?: any };
    /**
     * The sources the model saw, carried in the final response for verification.
     * A live continuation reuses them. A restart retrieves them again because
     * the stored pause contains no retrieved chunks.
     */
    ragSources?: import('../rag/IRetrievalAugmentor.js').RagRetrievedChunk[];
    /**
     * The recall capture of the turn, when the GMI assembled a memory block and
     * the memory manager's `recall.capture` is not `'off'`, on a turn that
     * fails after the assembly as on one that completes: the record of the last
     * model hop the turn's prompt was built for (on a completed turn, the hop
     * that served it), with that hop's `budget` and `delivery`; the assembly's
     * record when the turn failed before a prompt was built. The
     * `MEMORY_SOURCES_AVAILABLE` chunk carries the assembly's record. A tool
     * continuation assembles none and carries none.
     */
    memoryRecall?: import('../memory/retrieval/recall/capture.js').MemoryRecallCapture;
    /** The trace text and attribution included in the serving hop's memory block under `'metadata+text'`; on a failed turn, the hop last tried. */
    memoryShown?: import('../../api/runtime/memoryWriteRecord.js').MemoryShownItem[];
    /** The assembled cognitive memory block sent on the last serving hop of the turn, if any. */
    memoryContext?: string;
    /**
     * The conversation history the turn's requests left out to fit the prompt engine's history budget: of the
     * requests that served the turn's steps, the one that left the most messages out (a fallback hop's prompt that
     * served nothing does not count). Unset when every one of them carried the whole history. Set on a turn that
     * fails after such a step too.
     */
    historyOmitted?: import('../../core/llm/IPromptEngine.js').PromptHistoryOmission;
    /** On a structured turn: the parsed value and its check (see `api/runtime/structuredReply`). */
    structuredOutput?: import('../../api/runtime/structuredReply.js').StructuredReplyOutput;
    /**
     * On a turn of a souled agent's mind that carried the agent's view of its memory rules (`metadata.soulMemory`): the
     * record of the turn's memory writes, one entry for each side that had text. The turn does not wait for it: it
     * settles once the view has answered for both sides, and never rejects. Unset on any other turn, and on a turn
     * that failed or stopped before it was filed.
     *
     * @internal
     */
    memoryWrite?: Promise<import('../../api/runtime/memoryWriteRecord.js').MemoryWriteRecord>;
}


/**
 * Types of entries that can appear in a GMI's reasoning trace.
 * @enum {string}
 */
export enum ReasoningEntryType { // Must be imported into GMIManager if used there
  LIFECYCLE = 'LIFECYCLE',
  INTERACTION_START = 'INTERACTION_START',
  INTERACTION_END = 'INTERACTION_END',
  STATE_CHANGE = 'STATE_CHANGE',
  PROMPT_CONSTRUCTION_START = 'PROMPT_CONSTRUCTION_START',
  PROMPT_CONSTRUCTION_DETAIL = 'PROMPT_CONSTRUCTION_DETAIL',
  PROMPT_CONSTRUCTION_COMPLETE = 'PROMPT_CONSTRUCTION_COMPLETE',
  LLM_CALL_START = 'LLM_CALL_START',
  LLM_CALL_COMPLETE = 'LLM_CALL_COMPLETE',
  LLM_RESPONSE_CHUNK = 'LLM_RESPONSE_CHUNK',
  LLM_USAGE = 'LLM_USAGE',
  TOOL_CALL_REQUESTED = 'TOOL_CALL_REQUESTED',
  TOOL_PERMISSION_CHECK_START = 'TOOL_PERMISSION_CHECK_START',
  TOOL_PERMISSION_CHECK_RESULT = 'TOOL_PERMISSION_CHECK_RESULT',
  TOOL_ARGUMENT_VALIDATION = 'TOOL_ARGUMENT_VALIDATION',
  TOOL_EXECUTION_START = 'TOOL_EXECUTION_START',
  TOOL_EXECUTION_RESULT = 'TOOL_EXECUTION_RESULT',
  RAG_QUERY_START = 'RAG_QUERY_START',
  RAG_QUERY_DETAIL = 'RAG_QUERY_DETAIL',
  RAG_QUERY_RESULT = 'RAG_QUERY_RESULT',
  RAG_INGESTION_START = 'RAG_INGESTION_START',
  RAG_INGESTION_DETAIL = 'RAG_INGESTION_DETAIL',
  RAG_INGESTION_COMPLETE = 'RAG_INGESTION_COMPLETE',
  SELF_REFLECTION_TRIGGERED = 'SELF_REFLECTION_TRIGGERED',
  SELF_REFLECTION_START = 'SELF_REFLECTION_START',
  SELF_REFLECTION_DETAIL = 'SELF_REFLECTION_DETAIL',
  SELF_REFLECTION_COMPLETE = 'SELF_REFLECTION_COMPLETE',
  SELF_REFLECTION_SKIPPED = 'SELF_REFLECTION_SKIPPED',
  MEMORY_LIFECYCLE_EVENT_RECEIVED = 'MEMORY_LIFECYCLE_EVENT_RECEIVED',
  MEMORY_LIFECYCLE_NEGOTIATION_START = 'MEMORY_LIFECYCLE_NEGOTIATION_START',
  MEMORY_LIFECYCLE_RESPONSE_SENT = 'MEMORY_LIFECYCLE_RESPONSE_SENT',
  HEALTH_CHECK_REQUESTED = 'HEALTH_CHECK_REQUESTED',
  HEALTH_CHECK_RESULT = 'HEALTH_CHECK_RESULT',
  WARNING = 'WARNING',
  ERROR = 'ERROR',
  DEBUG = 'DEBUG',
}

/**
 * A single entry in the GMI's reasoning trace, providing an auditable log of its operations.
 * @interface ReasoningTraceEntry
 */
export interface ReasoningTraceEntry {
  timestamp: Date;
  type: ReasoningEntryType;
  message: string;
  details?: Record<string, any>;
}

/**
 * The complete reasoning trace for a GMI instance or a specific turn.
 * @interface ReasoningTrace
 */
export interface ReasoningTrace {
  gmiId: string;
  personaId: string;
  turnId?: string; // Made optional as per GMI.ts usage
  sessionId?: string; // Added based on GMI.ts usage (Error 41)
  conversationId?: string;
  organizationId?: string;
  entries: ReasoningTraceEntry[];
}

/**
 * Represents an event related to memory lifecycle management that the GMI needs to be aware of or act upon.
 * @interface MemoryLifecycleEvent
 */
export interface MemoryLifecycleEvent {
  eventId: string;
  timestamp: Date;
  type: 'EVICTION_PROPOSED' | 'ARCHIVAL_PROPOSED' | 'DELETION_PROPOSED' | 'SUMMARY_PROPOSED' | 'RETENTION_REVIEW_PROPOSED' | 'NOTIFICATION' | 'EVALUATION_PROPOSED';
  gmiId: string;
  personaId?: string;
  itemId: string;
  dataSourceId: string;
  category?: string;
  itemSummary: string;
  reason: string;
  proposedAction: LifecycleAction;
  negotiable: boolean;
  metadata?: Record<string, any>;
}

/**
 * Defines the possible actions a GMI can take or that can be proposed/taken regarding a memory item.
 * @enum {string}
 */
export type LifecycleAction =
  | 'ALLOW_ACTION'
  | 'PREVENT_ACTION'
  | 'DELETE'
  | 'ARCHIVE'
  | 'SUMMARIZE_AND_DELETE'
  | 'SUMMARIZE_AND_ARCHIVE'
  | 'RETAIN_FOR_DURATION'
  | 'MARK_AS_CRITICAL'
  | 'NO_ACTION_TAKEN'
  | 'ACKNOWLEDGE_NOTIFICATION';


/**
 * The GMI's response to a `MemoryLifecycleEvent`.
 * @interface LifecycleActionResponse
 */
export interface LifecycleActionResponse {
  gmiId: string;
  eventId: string;
  actionTaken: LifecycleAction;
  rationale?: string;
  requestedRetentionDuration?: string;
  metadata?: Record<string, any>;
}

/**
 * A report on the GMI's health, including its sub-components.
 * @interface GMIHealthReport
 */
export interface GMIHealthReport {
  gmiId: string;
  personaId: string;
  timestamp: Date;
  overallStatus: 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY' | 'ERROR';
  currentState: GMIPrimeState;
  memoryHealth?: {
    overallStatus: 'OPERATIONAL' | 'DEGRADED' | 'ERROR' | 'LIMITED';
    workingMemoryStats?: { itemCount: number; [key: string]: any };
    ragSystemStats?: { isHealthy: boolean; details?: any };
    lifecycleManagerStats?: { isHealthy: boolean; details?: any };
    issues?: Array<{ severity: 'critical' | 'warning' | 'info'; description: string; component: string; details?: any }>;
  };
  dependenciesStatus?: Array<{
    componentName: string;
    status: 'HEALTHY' | 'UNHEALTHY' | 'DEGRADED' | 'UNKNOWN' | 'ERROR'; // Added 'ERROR'
    details?: any;
  }>;
  recentErrors?: ReasoningTraceEntry[];
  uptimeSeconds?: number;
  activeTurnsProcessed?: number;
}

/**
 * Options for LLM completion, compatible with IProvider.ModelCompletionOptions.
 * @interface ModelCompletionOptions
 */
export interface ModelCompletionOptions extends Record<string, any> {
    temperature?: number;
    maxTokens?: number;
    topP?: number;
    topK?: number;
    presencePenalty?: number;
    frequencyPenalty?: number;
    stopSequences?: string[];
    responseFormat?: { type: 'text' | 'json_object' }; // Simplified example
    stream?: boolean;
    userId?: string;
    tools?: any[]; // Simplified, should align with IProvider if more specific tool definition is used there
    toolChoice?: any; // Simplified
}

/**
 * @interface IGMI
 * @description Defines the contract for a Generalized Mind Instance (GMI).
 */
export interface IGMI {
  readonly gmiId: string; // Corrected: was instanceId in AgentOSOrchestrator
  readonly creationTimestamp: Date;
  /** When its last turn ended, in Unix ms. The idle clean-up counts from there, or from the turn's start without it. */
  readonly lastTurnEndedAt?: number;

  initialize(persona: IPersonaDefinition, config: GMIBaseConfig): Promise<void>;
  getPersona(): IPersonaDefinition; // Corrected: was getCurrentPersonaDefinition in AgentOSOrchestrator
  getCurrentPrimaryPersonaId(): string; // Added for AgentOSOrchestrator
  getGMIId(): string; // This or gmiId property directly.
  getCurrentState(): GMIPrimeState;
  processTurnStream(turnInput: GMITurnInput): AsyncGenerator<GMIOutputChunk, GMIOutput, undefined>; // Corrected TReturn to GMIOutput

  handleToolResult(
    toolCallId: string,
    toolName: string,
    resultPayload: ToolResultPayload,
    userId: string,
    userApiKeys?: Record<string, string>,
    options?: GMIToolResultOptions,
  ): Promise<GMIOutput>;

  /**
   * Continues the turn with several tool results at once: a batch the host passes, or a pause the host answers in
   * part. For a pause answered in part, the results hold, after the host's, one error result for each call of the
   * pause the host left out (`isError: true`, `errorDetails.code` `EXTERNAL_TOOL_NOT_RUN`), so the GMI's own history
   * answers every call of the pause before it writes again. An `IGMI` without it takes one result at a time: a pause
   * answered in part continues it through `handleToolResult()` with the host's result alone, and a batch of several
   * results ends the continuation with an error.
   */
  handleToolResults?(
    toolResults: ToolCallResult[],
    userId: string,
    userApiKeys?: Record<string, string>,
    options?: GMIToolResultOptions,
  ): Promise<GMIOutput>;

  /** Replaces the history, including when loading a legacy pause without a turn record. */
  hydrateConversationHistory?(
    conversationHistory: ConversationMessage[],
  ): void;

  /** The conversation history as the GMI holds it. */
  getConversationHistory?(): ConversationMessage[];

  /** The messages from the last turn's input onwards, when that input is still in history. */
  getLastTurnHistory?(): ConversationMessage[];

  /**
   * Makes `messages` the whole conversation history. An empty array is authoritative.
   * `GMI` also drops what it recorded about the turns the new history no longer holds
   * (the details of their trace entries, the input excerpts of their sentiment records).
   */
  replaceHistory?(messages: ConversationMessage[]): void;
  /** Empties the conversation history; `GMI` drops what it recorded about its turns, as for `replaceHistory`. */
  clearHistory?(): void;
  /**
   * Drops what the GMI holds of the person its session serves, for a deletion of that person: the conversation
   * history as `clearHistory()` drops it, and whatever else the implementation keeps of the person between turns.
   * `GMI` also drops its reasoning trace, the input and the retrieved sources of its last turn, the working-memory
   * slots of its cognitive memory, its sentiment history and events, the user context's `currentSentiment` and the
   * memory imprints its metaprompts wrote, and no metaprompt queued or running applies its results. A runtime calls it
   * between turns, and it rejects when a store it writes to fails.
   */
  forgetPerson?(): Promise<void>;

  /**
   * Sets the turn a tool continuation goes on with: the session, conversation and organization the continuation runs
   * under, and the sources the paused turn retrieved (`ragSources`), which its tool calls and reply are judged with.
   * The runtime calls it when it calls `hydrateConversationHistory()`, and also when the conversation holds no history
   * to set. A blank organization means the turn has none; an empty `ragSources` means it retrieved none; a field left
   * out keeps what the GMI holds. A conversation other than the one of the GMI's last turn also drops what `GMI` kept
   * for that turn (its memory scope, tool-call gate, learning preparation, model hop and sources), so the continuation
   * starts as on a GMI built for it.
   */
  hydrateTurnContext?(
    context: {
      sessionId?: string;
      conversationId?: string;
      organizationId?: string;
      ragSources?: import('../rag/IRetrievalAugmentor.js').RagRetrievedChunk[];
    },
  ): void;

  /**
   * Records user feedback on this instance's session: a reasoning-trace entry
   * and, when cognitive memory is configured, memories scoped to the user.
   * GMIManager calls it with feedback normalized by `normalizeUserFeedback`.
   * Optional so that custom IGMI implementations keep compiling.
   *
   * @param feedback - Normalized feedback plus the id of the user who sent it.
   */
  recordUserFeedback?(feedback: NormalizedUserFeedback & { userId: string }): Promise<void>;

  /**
   * Sets one personality trait on this instance without mutating the persona
   * definition shared with other sessions. Used by the self-improvement
   * `adapt_personality` tool. Optional so that custom IGMI implementations
   * keep compiling; without it, personality adaptation reports that the
   * caller could not be resolved.
   *
   * @param trait - Trait key, e.g. `openness` or `honesty`.
   * @param value - New trait value.
   */
  setPersonalityTrait?(trait: string, value: number): void;

  /**
   * The learner session this instance was built with (`GMIBaseConfig.learning`), or `undefined` when its host has
   * no learning layer. Optional so that custom IGMI implementations keep compiling.
   */
  getLearnerSession?(): ILearnerSession | undefined;

  getReasoningTrace(): Readonly<ReasoningTrace>;
  getWorkingMemorySnapshot(): Promise<Record<string, any>>;
  getCognitiveMemoryManager(): import('../memory/CognitiveMemoryManager.js').ICognitiveMemoryManager | undefined;
  _triggerAndProcessSelfReflection(): Promise<void>;
  onMemoryLifecycleEvent(event: MemoryLifecycleEvent): Promise<LifecycleActionResponse>;
  analyzeAndReportMemoryHealth(): Promise<GMIHealthReport['memoryHealth']>;
  getOverallHealth(): Promise<GMIHealthReport>;
  shutdown(): Promise<void>;
}
