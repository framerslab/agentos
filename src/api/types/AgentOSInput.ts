// File: backend/agentos/api/types/AgentOSInput.ts
/**
 * @fileoverview Defines the unified input structure for the AgentOS API.
 * This interface encapsulates all possible data and options a user or
 * client might provide when interacting with an AgentOS instance.
 * It emphasizes clarity, type safety, and comprehensive data capture for
 * sophisticated GMI interactions.
 *
 * @module backend/agentos/api/types/AgentOSInput
 * @see ../../cognitive_substrate/IGMI.ts For VisionInputData and AudioInputData definitions.
 */

import {
  VisionInputData,
  AudioInputData,
  type UserContext,
} from '../../cognition/substrate/IGMI';
import type { AgentOSMemoryControl } from '../../core/conversation/LongTermMemoryPolicy';

/**
 * Defines the structure for user-provided feedback on a GMI's performance or a specific message.
 * This feedback is crucial for the GMI's adaptive learning capabilities and for system analytics.
 *
 * @interface UserFeedbackPayload
 */
export interface UserFeedbackPayload {
  /** Polarity label. When set, it decides the polarity even if `score` disagrees. */
  rating?: 'positive' | 'negative' | 'neutral';
  /**
   * Numeric rating on a 1 to 5 scale, read when `rating` is absent: 4 and
   * above is positive, 2 and below is negative, anything in between is neutral.
   */
  score?: number;
  /** Free-text comment. Stored in the user's cognitive memory when configured. */
  text?: string;
  tags?: string[];
  /**
   * The answer the user says the assistant should have given. Stored as a
   * semantic memory of the user so later turns can recall it.
   */
  correctedContent?: string;
  /** Identifier of the message the feedback refers to. */
  targetMessageId?: string;
  customData?: Record<string, any>;
}

/**
 * Encapsulates all data and options for a single interaction turn with AgentOS.
 * This structure is designed to be comprehensive, supporting multimodal inputs,
 * persona selection, explicit feedback, conversation
 * management, and fine-grained processing controls.
 *
 * @interface AgentOSInput
 */
export interface WorkflowInvocationRequest {
  definitionId: string;
  workflowId?: string;
  conversationId?: string;
  context?: Record<string, unknown>;
  roleAssignments?: Record<string, string>;
  metadata?: Record<string, unknown>;
}

/**
 * Describes a request to create or join an Agency (multi-GMI collective).
 */
export interface AgencyInvocationRequest {
  /**
   * Existing agency identifier to join. If omitted, a new agency is instantiated.
   */
  agencyId?: string;
  /**
   * Optional workflow identifier to bind the agency to.
   */
  workflowId?: string;
  /**
   * High-level description of the shared objective.
   */
  goal?: string;
  /**
   * Desired seats within the agency along with their preferred personas.
   */
  participants?: Array<{ roleId: string; personaId?: string }>;
  /**
   * Arbitrary metadata for agency initialization.
   */
  metadata?: Record<string, unknown>;
}

export interface AgentOSInput {
  /**
   * The user the turn runs for, as the host authenticated them. A conversation or session another user started is
   * refused with `PERMISSION_DENIED`; `conversationManagerConfig.allowSharedConversations` allows it.
   */
  userId: string;
  /** Optional organization context used for org-scoped memory + multi-tenant routing. */
  organizationId?: string;
  sessionId: string;
  textInput: string | null;
  visionInputs?: VisionInputData[];
  audioInput?: AudioInputData;
  selectedPersonaId?: string;
  /** Optional explicit language hint from UI (BCP-47 or ISO 639-1). */
  languageHint?: string;
  /** Optional detected languages supplied externally (highest confidence first). */
  detectedLanguages?: Array<{ code: string; confidence: number }>;
  /** Optional target language override (skips negotiation if supported). */
  targetLanguage?: string;
  /** @deprecated the host's configured provider key serves the turn. */
  userApiKeys?: Record<string, string>;
  /** Feedback on an earlier reply. Send it here or through receiveFeedback() once per correction. */
  userFeedback?: UserFeedbackPayload;
  conversationId?: string;
  /**
   * Optional memory control input. Stored in conversation metadata so settings persist across turns.
   * Use this to disable long-term memory for a conversation or enable user/org scope when desired.
   */
  memoryControl?: AgentOSMemoryControl;
  workflowRequest?: WorkflowInvocationRequest;
  /** @deprecated use agency(), or launch_agency. */
  agencyRequest?: AgencyInvocationRequest;
  options?: ProcessingOptions;
  /**
   * The product's durable id for this request. With a spend meter configured it is required: the meter reserves
   * against it, and a retry with the same id replays its reservation instead of charging again.
   */
  operationId?: string;
  userContextOverride?: Partial<UserContext>;
  /** The runtime fills this from the skills enabled in the session, in place of a value a host sends. */
  skillPromptContext?: string;
  /**
   * Text from the host for this reply only. It rides the newest user message in the application note
   * (`APPLICATION_NOTE_FRAME`), before the memory block and any retrieved text, in each request this turn's own model
   * calls send, the continuations of an external tool result included. It never enters the system prompt, the stored
   * history or the memory block's share, and it is never cut to fit: a request over the model's budget after the
   * earlier history and the retrieved text are reduced goes out with the note whole, as one with long words from the
   * person does. Agents the turn launches and the runtime's side calls do not receive it. Leading and trailing
   * whitespace is trimmed; a blank note sends nothing.
   */
  applicationNote?: string;
  /** The runtime fills this from the skills disabled in the session, in place of a value a host sends. */
  disabledSessionSkillIds?: string[];
}

/**
 * The name of the {@link AgentOSInput} field that carries a host's note for one reply (`applicationNote`). A host that
 * is handed an AgentOS module tests for this export to learn whether the module carries the field.
 */
export const APPLICATION_NOTE_INPUT_FIELD = 'applicationNote' as const;

/**
 * Defines fine-grained control options for how AgentOS processes an individual turn.
 * These options can override system defaults or persona-specific settings for the duration
 * of the current request, allowing for dynamic adjustments to GMI behavior and output.
 *
 * @interface ProcessingOptions
 */
export interface ProcessingOptions {
  /** @deprecated it has no effect. */
  streamUICommands?: boolean;
  /**
   * Stops this turn before it commits. The model call is aborted, no further step starts and the
   * stream ends with one error chunk. A tool already running may finish.
   */
  abortSignal?: AbortSignal;
  /** A positive whole number can lower the host's step limit for this turn. */
  maxToolCallIterations?: number;
  /** The model for this turn's model calls, over the persona's `defaultModelId` and the config's default model. */
  preferredModelId?: string;
  /**
   * The provider for this turn's model calls, over the persona's `defaultProviderId` and the config's default
   * provider. Name it with a `preferredModelId` of another provider than the persona's. The tool results that continue
   * the turn (`handleToolResult()`, `handleToolResults()`, `resumeExternalToolRequest()`) keep both.
   */
  preferredProviderId?: string;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  responseFormat?: { type: 'text' | 'json_object' | string; [key: string]: unknown };
  /** @deprecated it has no effect. */
  disableAdaptation?: boolean;
  /** @deprecated it has no effect. */
  debugMode?: boolean;
  /** @deprecated send a new `sessionId`: an agent keeps its session's history. */
  forceNewConversation?: boolean;
  customFlags?: Record<string, any>;
  /**
   * A reply that must match a schema: the model is instructed, its reply parsed and checked, a reply that does not
   * match asked for again inside the turn, and the final chunk carries the parsed value (`structured`). See
   * `src/api/runtime/structuredReply.ts`.
   */
  structuredReply?: import('../runtime/structuredReply').StructuredReplySpec;
}
