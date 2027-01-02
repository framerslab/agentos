/**
 * @fileoverview Implements the Generalized Mind Instance (GMI), the core cognitive
 * engine of the AgentOS platform. This version integrates concrete IUtilityAI methods
 * for tasks like JSON parsing in self-reflection and summarization for RAG ingestion,
 * alongside its full suite of capabilities including tool orchestration, RAG interaction,
 * and adaptive state management.
 *
 * @module backend/agentos/cognitive_substrate/GMI
 * @see ./IGMI.ts for the interface definition.
 * @see ./personas/IPersonaDefinition.ts for persona structure.
 * @see ../core/tools/IToolOrchestrator.ts for tool orchestration.
 * @see ../nlp/ai_utilities/IUtilityAI.ts for utility functions.
 */

import { v4 as secureUuidV4 } from 'uuid';
import { readerLeft } from '../../utils/interruptibleStream.js';
import { uuidv4 } from '../../core/utils/uuid';
import {
  ActiveMetapromptAdaptation,
  IGMI,
  GMIBaseConfig,
  GMITurnInput,
  GMIOutputChunk,
  GMIOutputChunkType,
  GMIPrimeState,
  GMIMood,
  UserContext,
  TaskContext,
  ReasoningTrace,
  ReasoningTraceEntry,
  ReasoningEntryType,
  GMIHealthReport,
  MemoryLifecycleEvent,
  LifecycleActionResponse,
  LifecycleAction,
  GMIInteractionType,
  ToolCallRequest,
  ToolCallResult,
  ToolResultPayload,
  GMIOutput,
  CostAggregator,
  UICommand, // Assuming UICommand is used internally if GMI constructs them
  // AudioOutputConfig, ImageOutputConfig are part of GMIOutput
} from './IGMI';
import type { GMIModelCallContext, GMIToolCallGate, GMIToolCallGateContext, GMIToolCallRefusal, GMIToolResultOptions, StepFinishedChunkPayload, ToolResultChunkPayload } from './IGMI';
import { refusedToolCallResult } from './toolCallGate';
import {
  IPersonaDefinition,
  PersonaRagConfigIngestionTrigger, // Ensure this type definition exists and is correctly imported
} from './personas/IPersonaDefinition';
import { copyPersonaToolIds } from './personas/personaNormalization';
import { hardLimitsBlock, HARD_LIMITS_PRIORITY } from './personas/hardLimits';
import { applyTraitOverlay, droppedTraitPatchWarning, PERSONALITY_PROMPT_PRIORITY, renderPersonalitySection } from './personas/personalityPrompt';
import type { GuardedMemoryWrite, ILearnerSession, ToolLearningContext, TurnScopes } from '../learning/types.js';
import { explicitTurnUserOf, isTurnScopes, toolLearningContextFor } from '../learning/toolContext.js';
import { IWorkingMemory } from './memory/IWorkingMemory';
import { IPromptEngine, PromptExecutionContext, PromptComponents, PromptEngineResult, ModelTargetInfo, PROMPT_MESSAGE_OVERHEAD_TOKENS, type PromptHistoryOmission } from '../../core/llm/IPromptEngine';
import { IRetrievalAugmentor, RagRetrievalOptions, RagDocumentInput, RagIngestionOptions, RagMemoryCategory } from '../rag/IRetrievalAugmentor';
import { FILED_TURN_TYPE } from '../rag/filedTurns.js';

import { ChatMessage, IProvider, MessageContentPart, ModelCompletionOptions, ModelCompletionResponse, ModelUsage, ThinkingBlock } from '../../core/llm/providers/IProvider';
import { resolveCacheCapabilities } from '../../core/llm/providers/model-cache-capabilities';
import { customModelParamsAsSent } from '../../core/llm/providers/openrouter-only-params';
import { cliConversationOverheadTokensOf, cliToolPromptOf, cliUserMessageTextOf, escapeCliText, isCliTextProvider } from '../../core/llm/providers/cliRequestText';
import type { ZodType } from 'zod';
import type { CompletionAttempt, CompletionOutcome, CompletionResolution, CompletionRoute } from '../../api/runtime/completionGateway.js';
import { stepGap, wholeTurnText } from '../../api/runtime/stepText.js';
import { gmiTurnFinishReason } from '../../api/runtime/gmiFinishReason.js';
import { checkStructuredReply, resolveStructuredReply, STRUCTURED_REPLY_REFUSED_ISSUE, structuredRepairMessage, StructuredReplyConfigError, type StructuredReplyOutput } from '../../api/runtime/structuredReply.js';
import type { AgencyLaunchFrame } from '../../api/runtime/agencyLaunch/types';
import { savedTurnOptions } from '../../api/runtime/externalToolPause.js';
import { hostApplicationNote } from '../../api/runtime/applicationNote.js';
import { recallTextParts } from '../../api/runtime/memoryDataBlock.js';

import { AIModelProviderManager } from '../../core/llm/providers/AIModelProviderManager';
import { IUtilityAI, SummarizationOptions } from '../nlp/ai_utilities/IUtilityAI';

import { IToolOrchestrator } from '../../core/tools/IToolOrchestrator';

import { ToolExecutionRequestDetails } from '../../core/tools/ToolExecutor';
import { ConversationMessage, MessageRole } from '../../core/conversation/ConversationMessage';
import { namedUser } from '../../core/conversation/conversationOwner.js';
import { GMIError, GMIErrorCode, createGMIErrorFromError } from '../../core/utils/errors.js';
import type { ICognitiveMemoryManager } from '../memory/CognitiveMemoryManager.js';
import type { AssembledMemoryContext } from '../memory/core/types.js';
import { shownRecallTraceIds } from '../memory/core/prompt/MemoryPromptAssembler.js';
import type { MemoryShownItem } from '../../api/runtime/memoryWriteRecord.js';
import type { MemoryRecallCapture } from '../memory/retrieval/recall/capture.js';
import { effectiveRecallBudget, estimateMemoryTokens } from '../memory/retrieval/recall/budget.js';
import { ConversationHistoryManager, inCallOrder } from './ConversationHistoryManager';
import { scopeIdOf, taggedScopeId } from '../learning/scopes.js';
import { CognitiveMemoryBridge, captureWithoutBlock, type CognitiveMemoryTurnLearning, type CognitiveMemoryTurnScope } from './CognitiveMemoryBridge';
import { SentimentTracker, probeImmediateTurnPostureCues } from './SentimentTracker';
import { createGMIEvent, GMIEventType } from './GMIEvent';
import type { RelationshipEngine } from '../relationship/RelationshipEngine.js';
import type { RelationshipTurnPrepResult } from '../relationship/types.js';
import {
  MetapromptExecutor,
  normalizeAllowedSkillLevel,
  normalizeAllowedTaskComplexity,
  sanitizeAdvisoryStrategyText,
} from './MetapromptExecutor';
import { feedbackTraceMessage, type NormalizedUserFeedback } from './userFeedback';
import { resolveReasoningTraceLimits, type ReasoningTraceLimits } from './reasoningTraceLimits';
import { settlesWithin, shutdownTimeoutOrDefault } from './shutdownBound';
import { turnStepLimit } from './stepLimit';
import { asAbortSignal, untilAborted } from '../../core/utils/untilAborted.js';
import { FORGE_TRACE_HOOK_BOUND_MS } from '../emergent/ForgeTrace.js';
import { turnContentText } from './turnContent';
import { matchingUtterances } from '../memory/retrieval/recall/lexical.js';
import type { GuardrailMemoryLookup, GuardrailMemoryLookupHit } from '../../safety/guardrails/IGuardrailService.js';
import { moduleLogger } from '../../core/logging/loggerFactory';
import { errorFields } from '../../core/logging/events.js';
import { memoryLog } from '../memory/log.js';
import { SOUL_TURN_NOTHING, type SoulTurnAnswer, type SoulTurnMemory } from './soulTurnMemory';
import { createContentSafeConsole } from '../../core/logging/contentSafeConsole.js';
import { gmiIdForLine } from '../../core/logging/gmiIdForLine.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('gmi');

const DEFAULT_MAX_CONVERSATION_HISTORY_TURNS = 20;
const DEFAULT_SELF_REFLECTION_INTERVAL_TURNS = 5;
/**
 * A text of 1,000 of the memory assembler's tokens (4,000 characters). The prompt engine's count of it, over 1,000, is
 * how many tokens the engine counts for one of a memory block's own on a model: 1.053 for PromptEngine on a model id it
 * counts at 3.8 characters a token.
 */
const BLOCK_TOKEN_RATE_PROBE = 'm'.repeat(4_000);
/** How long a turn waits for its learner session's preparation before it goes on without it, in milliseconds. */
const LEARNING_PREPARE_BUDGET_MS = 2_000;
/** The turn's sentiment log: one `gmi.sentiment_late` line for an analysis the post-turn check drops. */
const sentimentTurnLog = moduleLogger('GMI', 'library');
const turnLog = moduleLogger('GMI', 'library');

/** The keys under which an error's details carry message text: a request's messages or a part of one. */
const MESSAGE_TEXT_KEYS: ReadonlySet<string> = new Set(['content', 'messages', 'prompt', 'input', 'text', 'rejectedMessage', 'rejectedMessages']);

/**
 * A short hash of a text (FNV-1a, 32 bits, as 8 hex digits): enough to tell two texts apart in a trace, never enough
 * to read one back.
 *
 * @param text - The text.
 * @returns The hash.
 */
function shortTextHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * A text kept as its shape: its length in characters and {@link shortTextHash}.
 *
 * @param text - The text; anything that is not a string is taken as its JSON.
 * @returns The shape.
 */
function textShape(text: unknown): { length: number; hash: string } {
  const asText = typeof text === 'string' ? text : JSON.stringify(text) ?? '';
  return { length: asText.length, hash: shortTextHash(asText) };
}

/**
 * A copy of an error's details with the message text taken out, for the reasoning trace: a provider can put the
 * request's messages in the details of the error it rejects them with (`rejectedMessage`), and the request holds the
 * turn's memory block, tool results and the person's words. A chat message (an object with a string `role` and a
 * `content`) is kept as its role and its content's shape ({@link textShape}); a value under a key that carries message
 * text ({@link MESSAGE_TEXT_KEYS}) is kept as its shape, or, for an array or an object, copied with the same rule.
 * Every other value is copied, ten levels deep at most.
 *
 * @param value - The details.
 * @param depth - The current traversal depth.
 * @param redact - Whether the surrounding field carries message text.
 * @returns The copy.
 */
function withoutMessageText(value: unknown, depth = 0, redact = false): unknown {
  if (value === null || typeof value !== 'object') return redact && value != null ? textShape(value) : value;
  if (depth >= 10) return '[details]';
  if (Array.isArray(value)) return value.map((item) => withoutMessageText(item, depth + 1, redact));
  const record = value as Record<string, unknown>;
  if (typeof record.role === 'string' && 'content' in record) {
    return { role: record.role, content: textShape(record.content) };
  }
  const copy: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    copy[key] = withoutMessageText(item, depth + 1, redact || MESSAGE_TEXT_KEYS.has(key));
  }
  return copy;
}
/**
 * How long, from the start of a turn's sentiment analysis, its first tool round and its post-turn metaprompt check
 * together wait for it, in milliseconds. It bounds the wait, not the analysis.
 */
const SENTIMENT_SETTLE_BUDGET_MS = 2_000;

/** The completion options a persona's defaults and a turn's `metadata.options` may set. */
const FORWARDED_COMPLETION_OPTION_KEYS = [
  'temperature', 'maxTokens', 'topP', 'frequencyPenalty', 'presencePenalty', 'thinking', 'effort', 'cache',
  'promptCacheKey', 'promptCacheSessionId', 'promptCacheRetention', 'serviceTier', 'requestTimeout', 'customModelParams',
  'stopSequences', 'responseFormat', 'toolChoice',
] as const;

/**
 * A request option as JSON, for its token count.
 *
 * @param value - The option.
 * @returns Its JSON; '' when it is unset, or JSON cannot write it (a cycle, a BigInt): the provider that sends it
 *   decides what becomes of it, and it is counted as nothing.
 */
function jsonOrEmpty(value: unknown): string {
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

/** The name required by a provider's function choice, if it specifies one. */
function namedToolChoice(choice: unknown): string | undefined {
  if (typeof choice === 'string') return ['auto', 'none', 'required', 'any'].includes(choice) ? undefined : choice;
  const tool = choice as { function?: { name?: unknown }; name?: unknown } | undefined;
  const name = tool?.function?.name ?? tool?.name;
  return typeof name === 'string' ? name : undefined;
}

/** An allowed_tools choice can carry the function list directly or under allowed_tools. */
function toolChoiceNames(choice: unknown): string[] {
  const value = choice as { type?: string; allowed_tools?: { tools?: unknown }; tools?: unknown } | undefined;
  const tools = value?.type === 'allowed_tools' ? value.allowed_tools?.tools ?? value.tools : undefined;
  return (Array.isArray(tools) ? tools : [choice]).map(namedToolChoice)
    .filter((name): name is string => name !== undefined);
}

/** Pick only the options this source sets so the provider can supply its defaults. */
function pickCompletionOptions(source: Record<string, unknown> | undefined): Partial<ModelCompletionOptions> {
  const picked: Record<string, unknown> = {};
  if (!source) return picked;
  for (const key of FORWARDED_COMPLETION_OPTION_KEYS) {
    if (source[key] !== undefined) picked[key] = source[key];
  }
  return picked as Partial<ModelCompletionOptions>;
}

/**
 * The `cacheDiagnostics` a turn's first model step sends, or undefined when the
 * turn did not opt in. Takes generateText's forms beside the provider's: `true`
 * opts in with nothing to compare, an object compares against its
 * `previousMessageId` (nothing when it names none), and `false` stays off.
 */
function cacheDiagnosticsSeed(value: unknown): { previousMessageId: string | null } | undefined {
  if (!value) return undefined;
  const id = typeof value === 'object' ? (value as { previousMessageId?: unknown }).previousMessageId : undefined;
  return { previousMessageId: typeof id === 'string' && id.length > 0 ? id : null };
}

/** `messages` with a system message of `text` after the leading system messages. */
function withSystemMessage(messages: ChatMessage[], text: string): ChatMessage[] {
  let at = 0;
  while (at < messages.length && messages[at].role === 'system') at += 1;
  return [...messages.slice(0, at), { role: 'system', content: text }, ...messages.slice(at)];
}

/**
 * The cache marker a model hop asks the prompt engine to put on the fixed system entries, or undefined for none.
 * Only an Anthropic-family target gets one (the `anthropic` provider, or OpenRouter with an `anthropic/` model), and
 * only when the call leaves prompt caching on: not with `cache: false`, not when `customModelParams` overrides
 * `system`, `messages`, `tools` or `cache_control` (the host then owns those regions), not with
 * `AGENTOS_ANTHROPIC_AUTO_CACHE` set to `0` or `false`, and not for a model without prompt caching. A nonempty
 * `customModelParams.model` is the model checked, as the provider sends it.
 *
 * @param target - The hop's model and provider.
 * @param options - The completion options the hop is sent with: the turn's, under a fallback entry's own overrides.
 * @returns `{ ttl: '1h' }` with `cache: { ttl: '1h' }`, `{}` for the default lifetime, or undefined.
 */
function systemCacheMarkerFor(
  target: Readonly<ModelTargetInfo>,
  options: ModelCompletionOptions,
): PromptComponents['systemCacheMarker'] {
  const family = target.providerId === 'anthropic'
    || (target.providerId === 'openrouter' && typeof target.modelId === 'string' && target.modelId.startsWith('anthropic/'));
  // Every other provider returns here, before anything reads the environment: a GMI hop in a runtime with no
  // `process` global must not throw.
  if (!family) return undefined;
  const custom = options.customModelParams;
  const override = custom !== undefined && custom !== null && ['system', 'messages', 'tools', 'cache_control'].some((key) =>
    Object.prototype.hasOwnProperty.call(custom, key),
  );
  const autoCache = typeof process !== 'undefined' ? process.env?.AGENTOS_ANTHROPIC_AUTO_CACHE : undefined;
  const disabled = autoCache === '0' || autoCache === 'false';
  const customModel = custom?.model;
  const modelId = typeof customModel === 'string' && customModel.length > 0 ? customModel : target.modelId;
  if (options.cache === false || override || disabled || !resolveCacheCapabilities(modelId).supportsPromptCaching) return undefined;
  return typeof options.cache === 'object' && options.cache.ttl === '1h' ? { ttl: '1h' } : {};
}

/** How many `cache_control` markers `value` holds, at any depth. */
function countCacheMarkers(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  return Object.entries(value).reduce(
    (count, [key, nested]) => count + (key === 'cache_control' ? 1 : countCacheMarkers(nested)),
    0,
  );
}

/** The cache marker on a content part, or undefined when the part carries none. */
function cacheMarkerOf(part: MessageContentPart | undefined): unknown {
  return part && 'cache_control' in part ? part.cache_control : undefined;
}

/**
 * Remember a generated marker before the hook runs. A host can copy the
 * messages, replace the marker or change its TTL in place. Prefer identity,
 * then recognize a verbatim copy in the same role.
 */
function trackCachePart(message: ChatMessage | undefined, kind: 'system' | 'history') {
  if (!message || !Array.isArray(message.content)) return undefined;
  const original = [...message.content].reverse().find((part) => cacheMarkerOf(part) !== undefined);
  if (!original) return undefined;
  const role = message.role;
  const { type, ttl } = cacheMarkerOf(original) as { type?: unknown; ttl?: unknown };
  const lastsAnHour = ttl === '1h';
  const matches = (part: MessageContentPart): boolean => {
    const marker = cacheMarkerOf(part) as { type?: unknown; ttl?: unknown } | undefined;
    return marker !== undefined && marker?.type === type && marker?.ttl === ttl;
  };
  // Compare just the payload when the host clones a part. Marker key order
  // has no bearing on ownership, but a different TTL belongs to the hook.
  const payload = (part: MessageContentPart): string => {
    if (part.type === 'text' && 'text' in part) return part.text;
    if (!('cache_control' in part)) return JSON.stringify(part);
    const { cache_control: _marker, ...rest } = part;
    return JSON.stringify(rest);
  };
  const snapshot = payload(original);
  const find = (messages: readonly ChatMessage[]): MessageContentPart | undefined => {
    const parts = messages.flatMap((msg) => msg.role === role && Array.isArray(msg.content) ? msg.content : []);
    if (parts.includes(original)) return matches(original) ? original : undefined;
    return parts.find((part) => part.type === original.type && matches(part) && payload(part) === snapshot);
  };
  return { kind, lastsAnHour, find };
}

/** Whether `value` holds, at any depth, a `cache_control` marker whose lifetime `test` accepts. */
function holdsMarkerWith(value: unknown, test: (ttl: unknown) => boolean): boolean {
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, nested]) =>
    key === 'cache_control'
      ? typeof nested === 'object' && nested !== null && test((nested as { ttl?: unknown }).ttl)
      : holdsMarkerWith(nested, test),
  );
}

/**
 * Whether the GMI's own marker, on the part `isOwn` picks, breaks Anthropic's lifetime order with a marker of the
 * hook's. Anthropic reads the markers in this order: the system messages' parts in message order (the provider sends
 * every system message as the request's `system`), then the other messages' parts; and it refuses a request with a
 * one-hour marker after a shorter one. So a five-minute own marker breaks it when a one-hour marker comes after it,
 * and a one-hour own marker when a shorter marker comes before it.
 */
function breaksLifetimeOrder(
  messages: readonly ChatMessage[],
  isOwn: (part: MessageContentPart) => boolean,
  ownLastsAnHour: boolean,
): boolean {
  const ordered = [...messages.filter((message) => message.role === 'system'), ...messages.filter((message) => message.role !== 'system')];
  let afterOwn = false;
  let shorterBefore = false;
  for (const message of ordered) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (isOwn(part)) {
        if (ownLastsAnHour && shorterBefore) return true;
        afterOwn = true;
      } else if (afterOwn) {
        if (!ownLastsAnHour && holdsMarkerWith(part, (ttl) => ttl === '1h')) return true;
      } else if (holdsMarkerWith(part, (ttl) => ttl !== '1h')) {
        shorterBefore = true;
      }
    }
  }
  return false;
}

/** `value` when it is a usage report as a provider gives one: an object with a numeric token count. */
function asUsageReport(value: unknown): ModelUsage | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { promptTokens, completionTokens, totalTokens } = value as Record<string, unknown>;
  return [promptTokens, completionTokens, totalTokens].some((count) => typeof count === 'number' && Number.isFinite(count))
    ? (value as ModelUsage)
    : undefined;
}

/**
 * `work`'s value when it settles within `ms`, else why it did not: its rejection, or the time it ran out of. Never
 * rejects, and a rejection that arrives after the time ran out is handled here.
 */
async function answerWithin<T>(work: Promise<T>, ms: number): Promise<{ value: T } | { failure: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guarded = work.then(
    (value): { value: T } | { failure: string } => ({ value }),
    (error: unknown): { value: T } | { failure: string } => ({ failure: error instanceof Error ? error.message : String(error) }),
  );
  const expired = new Promise<{ failure: string }>((resolve) => {
    timer = setTimeout(() => resolve({ failure: `no answer within ${ms} ms` }), ms);
  });
  try {
    return await Promise.race([guarded, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** What a turn's model steps, tool calls and memory take from the learning layer. */
interface TurnLearning {
  /** The personality section: the learner session's, or the GMI's own. Empty when the traits render none. */
  systemPrompts: Array<{ content: string; priority: number; source: string }>;
  /** What each tool call of the turn is told (`sessionData.learning`); undefined on a GMI with no learner session. */
  tools: ToolLearningContext | undefined;
  /** The organization the learner session was asked under; a tool continuation under another asks again. */
  namespace?: string;
  /** The turn's own user id, `null` when it named none: that user's feedback is filed with this turn's memory. */
  userId?: string | null;
  /**
   * Where the turn's memory is filed and read, and how each filing is guarded, when the learner session gives scope
   * ids (`TurnPreparation.scopes`, `scopesFor`); undefined otherwise, and the bridge files and reads as before.
   */
  memory?: CognitiveMemoryTurnLearning;
}

/** A message's content as a string two equal contents share: the text itself, or the JSON of its parts. */
function contentKey(content: unknown): string {
  if (typeof content === 'string') return content;
  try {
    return JSON.stringify(content) ?? '';
  } catch {
    return '';
  }
}

/** The ids a turn's cognitive memory works under (`metadata.memoryScope`). */
interface TurnMemoryScope {
  userId?: string;
  sessionId?: string;
}

/** The memory scope a turn names in `metadata.memoryScope`, blank ids left out; undefined when it names none. */
function memoryScopeOf(turnInput: GMITurnInput): TurnMemoryScope | undefined {
  const named = turnInput.metadata?.memoryScope;
  if (!named || typeof named !== 'object') return undefined;
  const visible = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value : undefined);
  const userId = visible(named.userId);
  const sessionId = visible(named.sessionId);
  if (!userId && !sessionId) return undefined;
  return { ...(userId ? { userId } : {}), ...(sessionId ? { sessionId } : {}) };
}

/** The souled agent's view of its memory rules a turn carries in `metadata.soulMemory`; undefined when it carries none. */
function soulMemoryOf(turnInput: GMITurnInput): SoulTurnMemory | undefined {
  const soul: unknown = turnInput.metadata?.soulMemory;
  return soul !== null && typeof soul === 'object' && typeof (soul as SoulTurnMemory).begin === 'function'
    ? (soul as SoulTurnMemory)
    : undefined;
}

/**
 * The host's note a turn carries in `metadata.applicationNote` (`AgentOSInput.applicationNote` for a user turn,
 * `GMIToolResultOptions.applicationNote` for a continuation), trimmed; undefined when it carries none or a blank one.
 */
function applicationNoteOf(turnInput: GMITurnInput): string | undefined {
  return hostApplicationNote(turnInput.metadata?.applicationNote);
}

/**
 * The model that asked for a tool call: the model the step's final chunk names, as answered. When its adapter marks
 * that id as the request's (`modelIdSource: 'requested'`), the id it names, as requested: the adapter writes the model
 * its request named, which a request option such as `customModelParams.model` can set apart from the model the step
 * asked for. When the chunk names no model, the model the step asked for, as requested.
 */
function callerModelOf(
  providerId: string,
  requestedModelId: string,
  finalChunk: Pick<ModelCompletionResponse, 'modelId' | 'modelIdSource'> | undefined,
): NonNullable<ToolExecutionRequestDetails['callerModel']> {
  if (!finalChunk?.modelId) return { providerId, modelId: requestedModelId, modelSource: 'requested' };
  return finalChunk.modelIdSource === 'requested'
    ? { providerId, modelId: finalChunk.modelId, modelSource: 'requested' }
    : { providerId, modelId: finalChunk.modelId, modelSource: 'answered' };
}

/** The tool-call gate a turn names in `metadata.toolCallGate`; undefined when it names none. */
function toolCallGateOf(turnInput: GMITurnInput): GMIToolCallGate | undefined {
  const gate = turnInput.metadata?.toolCallGate;
  return typeof gate === 'function' ? gate : undefined;
}

/** The model and the provider a turn names in `metadata.options` (`preferredModelId`, `preferredProviderId`). */
interface TurnModelSelection {
  modelId?: string;
  providerId?: string;
}

/** The model and the provider a turn names; each undefined when it names none. */
function modelSelectionOf(turnInput: GMITurnInput): TurnModelSelection {
  const options = turnInput.metadata?.options;
  const named = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
  const modelId = named(options?.preferredModelId);
  const providerId = named(options?.preferredProviderId);
  return { ...(modelId ? { modelId } : {}), ...(providerId ? { providerId } : {}) };
}

/**
 * `gate`, asked beside `sources` as well as the sources of the call it is asked about: the gate a turn's tool call
 * carries (`callerTurn.toolCallGate`), so a team the call launches has its seats' calls judged beside what the
 * launching turn retrieved, though their own turns retrieve nothing. `gate` itself when the turn retrieved nothing.
 */
function withTurnSources(
  gate: GMIToolCallGate,
  sources: import('../rag/IRetrievalAugmentor.js').RagRetrievedChunk[] | undefined,
): GMIToolCallGate {
  if (!sources || sources.length === 0) return gate;
  return (call, context) => {
    const own = context?.ragSources ?? [];
    return gate(call, { ...context, ragSources: [...own, ...sources.filter((source) => !own.includes(source))] });
  };
}

/**
 * The launched team a turn names in `metadata.agencyLaunch`, copied; undefined when it names none, or one without a
 * string launch id, a string role and a numeric depth.
 */
function launchFrameOf(turnInput: GMITurnInput): AgencyLaunchFrame | undefined {
  const frame = turnInput.metadata?.agencyLaunch as Partial<AgencyLaunchFrame> | undefined;
  if (!frame || typeof frame.launchId !== 'string' || typeof frame.role !== 'string' || typeof frame.depth !== 'number') return undefined;
  return { launchId: frame.launchId, role: frame.role, depth: frame.depth };
}

/** Adds one provider usage report to the turn's total. */
function addUsage(total: CostAggregator, usage: ModelUsage): void {
  total.promptTokens += usage.promptTokens || 0;
  total.completionTokens += usage.completionTokens || 0;
  total.totalTokens = total.promptTokens + total.completionTokens;
  if (usage.costUSD) total.totalCostUSD = (total.totalCostUSD || 0) + usage.costUSD;
  // The cache counts only where the provider reported them, so an unreported count stays absent.
  if (usage.cacheReadInputTokens !== undefined) total.cacheReadTokens = (total.cacheReadTokens ?? 0) + usage.cacheReadInputTokens;
  if (usage.cacheCreationInputTokens !== undefined) total.cacheCreationTokens = (total.cacheCreationTokens ?? 0) + usage.cacheCreationInputTokens;
  if (usage.cacheCreationExtendedInputTokens !== undefined) {
    total.cacheCreationExtendedTokens = (total.cacheCreationExtendedTokens ?? 0) + usage.cacheCreationExtendedInputTokens;
  }
  if (usage.inclusiveInputTokens !== undefined) total.inclusiveInputTokens = (total.inclusiveInputTokens ?? 0) + usage.inclusiveInputTokens;
}

/**
 * @class GMI
 * @implements {IGMI}
 * The core implementation of the Generalized Mind Instance, orchestrating
 * perception, cognition, action, and adaptation.
 */
export class GMI implements IGMI {
  public readonly gmiId: string;
  public readonly creationTimestamp: Date;

  private activePersona!: IPersonaDefinition;
  private config!: GMIBaseConfig;

  // Core Dependencies (Injected)
  private workingMemory!: IWorkingMemory;
  private promptEngine!: IPromptEngine;
  private retrievalAugmentor?: IRetrievalAugmentor;
  private toolOrchestrator!: IToolOrchestrator;
  private llmProviderManager!: AIModelProviderManager;
  private utilityAI!: IUtilityAI;
  private cognitiveMemory?: ICognitiveMemoryManager;

  // Internal State
  private state: GMIPrimeState;
  private isInitialized: boolean = false; // Maintained as per user-provided GMI.ts
  private currentGmiMood: GMIMood;
  private currentUserContext!: UserContext;
  private currentTaskContext!: TaskContext;
  private currentMetapromptAdaptation: ActiveMetapromptAdaptation | null = null;
  private turnAdaptationBlock: string | undefined;
  private reasoningTrace: ReasoningTrace;
  /** Entry cap and message cap of the trace; resolved from the persona and the config at initialize(). */
  private traceLimits: ReasoningTraceLimits = resolveReasoningTraceLimits();
  private conversationHistoryManager!: ConversationHistoryManager;

  /**
   * Turn ownership. Each processTurnStream call takes the next number and
   * owns the lifecycle state until a newer turn starts or shutdown() takes it
   * back (0, which no turn has); a turn that no longer owns it (a failed turn
   * whose generator is drained after the next turn began, a turn that ends
   * after shutdown began) leaves the state and the trace's turn id alone.
   */
  private turnSequence = 0;
  private stateOwnerTurn = 0;

  /**
   * The turns whose work is still running, by turn number: the controller that
   * stops each one and a promise that resolves once its work is done.
   * shutdown() stops them and waits for them.
   */
  private readonly runningTurns = new Map<number, { requestStop: () => void; ended: Promise<void> }>();

  /** The shutdown that is running, if any; a shutdown() call made meanwhile waits for it. */
  private shutdownInProgress: Promise<void> | undefined;

  /**
   * What the GMI needs to forget a turn once the history no longer holds it
   * (see {@link GMI.forgetTurnsOutside}): the turn each trace entry was recorded
   * in (entries recorded outside a turn have none), and each user turn's input
   * as a comparison key, by turn id, oldest first.
   */
  private readonly traceEntryTurn = new WeakMap<ReasoningTraceEntry, string>();
  private readonly turnInputs = new Map<string, string>();
  /** Settles once the latest replaceHistory() or clearHistory() has also cleaned the sentiment history. */
  private historyForgetting: Promise<void> = Promise.resolve();
  /** Monotonic generation incremented whenever conversation history is replaced, cleared, or forgotten. */
  private adaptationGeneration = 0;
  /** Ordered, rejection-safe queue for persisting `currentMetapromptAdaptation` to working memory. */
  private adaptationPersistChain: Promise<void> = Promise.resolve();

  /**
   * The gateway hop that served the turn's last model step; the next step of
   * the turn starts there (a turn moves forward through the chain, never back).
   * Cleared when a user turn starts, so the next turn tries the primary again.
   */
  private turnResolution: CompletionResolution | undefined;

  /**
   * The ids the turn's cognitive memory files and recalls traces under, when
   * the turn named them (`metadata.memoryScope`); tools, the user context and
   * the reasoning trace keep the turn's own ids. Set when a user turn starts;
   * a tool continuation keeps the scope of the turn it continues.
   */
  private turnMemoryScope: TurnMemoryScope | undefined;

  /**
   * True while the turn may send no request the user's id (`metadata.withholdUserId`): the memory the turn files is
   * not tagged with it. A memory block's lines showed a trace's tags to the model through 0.21.7, and a memory manager
   * of a host's own may still show them. Set when a user turn starts.
   */
  private turnWithholdsUserId = false;

  /**
   * A souled agent's view of its memory rules for the turn (`metadata.soulMemory`), and the answer it gave, asked once
   * a turn before the user's message is scored for sentiment. Set when a user turn starts; a tool continuation keeps
   * the view and the answer of the turn it continues.
   */
  private turnSoulMemory: SoulTurnMemory | undefined;
  private turnSoulAnswer: SoulTurnAnswer | undefined;
  private relationshipEngine: RelationshipEngine | undefined;
  private activeLogicalRelationshipTurnId = 0;
  private turnRelationshipState:
    | {
        readonly logicalTurnId: number;
        readonly engine: RelationshipEngine;
        readonly result: RelationshipTurnPrepResult;
        readonly userId: string;
        readonly userText: string;
        readonly context: unknown;
        observed: boolean;
      }
    | undefined;
  /** Tracks an in-flight `prepareTurn()` so `forgetPerson()` can invalidate metadata-injected engines too. */
  private activeRelPrep:
    | {
        readonly logicalTurnId: number;
        readonly engine: RelationshipEngine;
        readonly userId: string;
      }
    | undefined;

  /**
   * The gate the turn's tool round asks before each call runs, when the turn
   * named one (`metadata.toolCallGate`). Set when a user turn starts; a tool
   * continuation that names no gate asks this one.
   */
  private turnToolCallGate: GMIToolCallGate | undefined;

  /**
   * The model and the provider the turn named (`metadata.options.preferredModelId` and `preferredProviderId`). Set
   * when a user turn starts; a tool continuation that names neither calls the model and the provider of the turn it
   * continues.
   */
  private turnModelSelection: TurnModelSelection = {};

  /**
   * The launched team the turn sits in, when the turn named one (`metadata.agencyLaunch`). Set when a user turn starts;
   * a tool continuation that names none sits in this one.
   */
  private turnLaunchFrame: AgencyLaunchFrame | undefined;

  /**
   * The sources the user turn retrieved, when it retrieved any. Cleared when a
   * user turn starts; a tool continuation retrieves nothing of its own, so the
   * tool-call gate is asked about its calls with these.
   */
  private turnRagSources: import('../rag/IRetrievalAugmentor.js').RagRetrievedChunk[] | undefined;

  /**
   * The context text the user turn's retrieval returned, when it retrieved any: a tool continuation of the turn sends
   * it with each of its model calls, as the turn's own calls did. Cleared with {@link turnRagSources}; a continuation
   * whose sources were restored (`hydrateTurnContext`) and whose text the GMI does not hold sends their content.
   */
  private turnRetrievedContext: string | undefined;

  /**
   * The first message the input of the last turn added to the history, which
   * `getLastTurnHistory()` reads the history from. A tool continuation belongs
   * to the turn it continues, so it leaves this as it is.
   */
  private lastTurnInput: ChatMessage | undefined;

  /** Calls in this history that still need a result before another user message can follow. */
  private pendingHostTurn?: { id: string; calls: ToolCallRequest[] };

  /** @inheritdoc */
  public lastTurnEndedAt: number | undefined;

  /** The learner session the host passed (`GMIBaseConfig.learning`), when its learning option is on. */
  private learnerSession: ILearnerSession | undefined;

  /**
   * The personality section this GMI renders itself, from `GMIBaseConfig.personaTraits`: read once at
   * initialize(), never from the persona copy `setPersonalityTrait()` replaces. Null when it was given no
   * traits, or when they render no section.
   */
  private ownPersonalitySection: string | null = null;

  /**
   * What the learning layer prepared for the latest user turn. Set once per user turn, before the tool loop. A turn's
   * model steps, tool calls and filing use the preparation the turn holds itself; this field is what a tool
   * continuation reuses and what feedback and a metaprompt's imprint between turns are filed with.
   */
  private turnLearning: TurnLearning | undefined;

  // (Self-reflection state is owned by MetapromptExecutor)

  // Cognitive Memory Bridge
  private memoryBridge: CognitiveMemoryBridge | null = null;

  // Sentiment & Event Tracking
  private sentimentTracker!: SentimentTracker;

  // Metaprompt Executor
  private metapromptExecutor!: MetapromptExecutor;

  /**
   * Constructs a GMI instance.
   * The GMI is not fully operational until `initialize` is called.
   * @param {string} [gmiId] - Optional ID for the GMI. If not provided, a UUID will be generated.
   */
  constructor(gmiId?: string) {
    this.gmiId = gmiId || `gmi-${uuidv4()}`;
    this.creationTimestamp = new Date();
    this.state = GMIPrimeState.IDLE;

    this.currentGmiMood = GMIMood.NEUTRAL;
    this.currentUserContext = { userId: 'uninitialized-user', skillLevel: 'novice', preferences: {} };
    this.currentTaskContext = { taskId: `task-${uuidv4()}`, domain: 'general', complexity: 'low', status: 'not_started' };
    this.reasoningTrace = { gmiId: this.gmiId, personaId: '', entries: [] };
    this.conversationHistoryManager = new ConversationHistoryManager();
  }

  /**
   * @inheritdoc
   */
  public async initialize(persona: IPersonaDefinition, config: GMIBaseConfig): Promise<void> {
    if (this.isInitialized && this.state !== GMIPrimeState.ERRORED) {
      console.warn(`GMI (ID: ${gmiIdForLine(this.gmiId)}) already initialized (state: ${this.state}). Re-initializing parts.`);
      // Selective re-initialization logic can be more granular if needed
      this.reasoningTrace = { gmiId: this.gmiId, personaId: '', entries: [] };
      this.conversationHistoryManager.clear();
      this.pendingHostTurn = undefined;
    }

    this.traceLimits = resolveReasoningTraceLimits(persona, config);
    if (this.traceLimits.ignored.length > 0) {
      this.addTraceEntry(ReasoningEntryType.WARNING, 'Reasoning-trace limit setting ignored or clamped.', { ignored: this.traceLimits.ignored });
    }
    this.validateInitializationInputs(persona, config);

    this.activePersona = persona;
    this.config = config;

    this.workingMemory = config.workingMemory;
    this.promptEngine = config.promptEngine;
    this.retrievalAugmentor = config.retrievalAugmentor;
    this.toolOrchestrator = config.toolOrchestrator;
    this.llmProviderManager = config.llmProviderManager;
    this.utilityAI = config.utilityAI;
    this.cognitiveMemory = config.cognitiveMemory;
    this.relationshipEngine = config.relationshipEngine;
    this.activeLogicalRelationshipTurnId += 1;
    this.turnRelationshipState = undefined;
    this.activeRelPrep = undefined;

    this.learnerSession = config.learning;
    this.turnLearning = undefined;
    this.ownPersonalitySection = null;
    if (config.personaTraits) {
      // Honesty-humility and emotionality come from the registry persona; a role overlay sets the other four.
      const { traits, dropped } = applyTraitOverlay(config.personaTraits.authored, config.personaTraits.overlay);
      this.ownPersonalitySection = renderPersonalitySection(traits);
      if (dropped.length > 0) {
        this.addTraceEntry(ReasoningEntryType.WARNING, droppedTraitPatchWarning(persona.id, dropped), { dropped });
      }
    }

    // Initialize cognitive memory bridge if cognitive memory is provided
    if (this.cognitiveMemory) {
      this.memoryBridge = new CognitiveMemoryBridge(
        this.cognitiveMemory,
        () => this.currentGmiMood,
        () => this.memoryUserContext(),
        () => this.getCurrentPrimaryPersonaId(),
        () => this.gmiId,
        (type, message, details) => this.addTraceEntry(type as ReasoningEntryType, message, details),
        () => this.turnWithholdsUserId,
        () => {
          const state = this.turnRelationshipState;
          const rel = state?.result;
          if (!state || !rel || rel.suppressed || (rel.crisisActive && rel.suppressPrompt)) return null;
          if (!rel.padOffset && rel.salienceMultiplier === 1) return null;
          return {
            userId: state.userId,
            padOffset: rel.padOffset,
            salienceMultiplier: rel.salienceMultiplier,
          };
        },
      );
    } else {
      this.memoryBridge = null;
    }

    this.reasoningTrace.personaId = this.activePersona.id;

    await this.workingMemory.initialize(this.gmiId, this.activePersona.customFields?.defaultWorkingMemoryConfig || {});
    this.addTraceEntry(ReasoningEntryType.LIFECYCLE, 'GMI Initializing with Persona and Config.', { personaId: persona.id });

    await this.loadStateFromMemoryAndPersona();

    // Initialize sentiment tracker
    this.sentimentTracker = new SentimentTracker(
      this.utilityAI,
      this.workingMemory,
      () => this.activePersona,
      () => this.conversationHistoryManager.history,
      () => this.reasoningTrace.entries,
      () => this.currentUserContext,
      async (ctx) => {
        this.currentUserContext = ctx;
        await this.workingMemory.set('currentUserContext', this.currentUserContext);
      },
      (type, message, details) => this.addTraceEntry(type as ReasoningEntryType, message, details),
      () => this.gmiId,
      // The history holds the turn. A turn's own analysis also stops once shutdown or a newer turn takes the
      // lifecycle state (see processTurnStream).
      (turnId) => this.turnInputs.has(turnId),
    );

    // Bind the imprint to the turn that queued the work. The metaprompt may finish during a later turn.
    const imprintForQueuedWork = () => {
      const soul = this.turnSoulMemory;
      const bridge = this.memoryBridge;
      if (!bridge || !bridge.usesSoul(soul)) return undefined;
      return async (content: string, tags: string[]): Promise<void> => {
        // A metaprompt reads the conversation as it stands when it runs. Once a newer turn has begun, that can hold the
        // newer turn's words, which the queuing turn's view does not answer for: the imprint is not filed.
        if (this.turnSoulMemory !== soul) {
          this.addTraceEntry(ReasoningEntryType.DEBUG, 'A metaprompt imprint was not filed: a newer turn began before it was written.');
          return;
        }
        // Filing waits on the person's write chain, which may be held by a compile.
        void bridge.encode(content, { type: 'semantic', sourceType: 'agent_inference', role: 'assistant', tags, soul })
          .catch(() => undefined);
      };
    };

    // Initialize metaprompt executor
    this.metapromptExecutor = new MetapromptExecutor({
      workingMemory: this.workingMemory,
      llmProviderManager: this.llmProviderManager,
      utilityAI: this.utilityAI,
      getPersona: () => this.activePersona,
      addTraceEntry: (type, message, details) => this.addTraceEntry(type as ReasoningEntryType, message, details),
      getModelAndProvider: (preferredModel, preferredProvider) =>
        this.getModelAndProviderForLLMCall(preferredModel, preferredProvider),
      onMoodUpdate: (mood) => {
        this.currentGmiMood = mood;
        this.workingMemory.set('currentGmiMood', this.currentGmiMood);
      },
      onUserContextUpdate: (updates) => {
        Object.assign(this.currentUserContext, updates);
        this.workingMemory.set('currentUserContext', this.currentUserContext);
      },
      onTaskContextUpdate: (updates) => {
        Object.assign(this.currentTaskContext, updates);
        this.workingMemory.set('currentTaskContext', this.currentTaskContext);
      },
      getAdaptationGeneration: () => this.adaptationGeneration,
      onAdaptationUpdate: async (adaptation, expectedGeneration) => {
        const gen = expectedGeneration ?? this.adaptationGeneration;
        if (gen !== this.adaptationGeneration) return;
        if (adaptation === null && this.currentMetapromptAdaptation === null) return;
        this.currentMetapromptAdaptation = adaptation;
        await this.enqueueAdaptationPersist(adaptation, gen, false);
      },
      onMemoryImprint: async (content, tags) => imprintForQueuedWork()?.(content, tags),
      getPendingEvents: () => this.sentimentTracker.pendingEvents,
      getEventHistory: () => this.sentimentTracker.events,
      getConversationHistory: () => this.conversationHistoryManager.history,
      getReasoningTraceEntries: () => this.reasoningTrace.entries,
      getMood: () => this.currentGmiMood,
      getUserContext: () => this.currentUserContext,
      getTaskContext: () => this.currentTaskContext,
      setState: (state) => { this.state = state; },
      getState: () => this.state,
      getGmiId: () => this.gmiId,
    }, imprintForQueuedWork);

    const reflectionMetaPrompt = this.activePersona.metaPrompts?.find(mp => mp.id === 'gmi_self_trait_adjustment');
    this.metapromptExecutor.selfReflectionIntervalTurns = reflectionMetaPrompt?.trigger?.type === 'turn_interval' && typeof reflectionMetaPrompt.trigger.intervalTurns === 'number'
      ? reflectionMetaPrompt.trigger.intervalTurns
      : DEFAULT_SELF_REFLECTION_INTERVAL_TURNS;
    this.metapromptExecutor.turnsSinceLastReflection = 0;

    this.isInitialized = true; // Set after all essential initializations
    this.state = GMIPrimeState.READY;
    this.addTraceEntry(ReasoningEntryType.LIFECYCLE, 'GMI Initialization complete. State: READY.');
    console.log(`GMI (ID: ${gmiIdForLine(this.gmiId)}, Persona: ${this.activePersona.id}) initialized successfully.`);
  }

  /**
   * Validates the essential inputs for GMI initialization.
   * @param {IPersonaDefinition} persona - The persona definition.
   * @param {GMIBaseConfig} config - The base configuration for the GMI.
   * @private
   * @throws {GMIError} if validation fails.
   */
  private validateInitializationInputs(persona: IPersonaDefinition, config: GMIBaseConfig): void {
    const errors: string[] = [];
    if (!persona) errors.push('PersonaDefinition');
    if (!config) errors.push('GMIBaseConfig');
    else {
      if (!config.workingMemory) errors.push('config.workingMemory');
      if (!config.promptEngine) errors.push('config.promptEngine');
      if (!config.llmProviderManager) errors.push('config.llmProviderManager');
      if (!config.utilityAI) errors.push('config.utilityAI');
      if (!config.toolOrchestrator) errors.push('config.toolOrchestrator');
    }
    if (errors.length > 0) {

      throw new GMIError(`GMI initialization failed, missing dependencies: ${errors.join(', ')}`, GMIErrorCode.GMI_INITIALIZATION_ERROR, { missing: errors });
    }
  }

  /**
   * Loads initial operational state from working memory or persona defaults.
   * @private
   */
  private async loadStateFromMemoryAndPersona(): Promise<void> {
    this.currentGmiMood = (await this.workingMemory.get<GMIMood>('currentGmiMood')) ||
                         (this.activePersona.moodAdaptation?.defaultMood as GMIMood) || // Assuming GMIMood string is compatible
                         GMIMood.NEUTRAL;
    const reloadedAdaptation =
      (await this.workingMemory.get<ActiveMetapromptAdaptation>('currentMetapromptAdaptation')) ?? null;
    if (reloadedAdaptation) {
      const safeStrategy = sanitizeAdvisoryStrategyText(reloadedAdaptation.strategy);
      this.currentMetapromptAdaptation = safeStrategy
        ? { ...reloadedAdaptation, strategy: safeStrategy }
        : null;
    } else {
      this.currentMetapromptAdaptation = null;
    }

    const personaInitialUserCtx = this.activePersona.customFields?.initialUserContext || {};
    const memUserCtx = await this.workingMemory.get<UserContext>('currentUserContext');
    this.currentUserContext = {
      userId: 'default_user', // Will be overridden by actual session/turn user ID
      skillLevel: 'novice',
      preferences: {},
      ...personaInitialUserCtx,
      ...(memUserCtx || {}), // Spread memUserCtx if it exists
    };
    
    const personaInitialTaskCtx = this.activePersona.customFields?.initialTaskContext || {};
    const memTaskCtx = await this.workingMemory.get<TaskContext>('currentTaskContext');
    this.currentTaskContext = {
      taskId: `task-${uuidv4()}`,
      domain: this.activePersona.strengths?.[0] || 'general',
      complexity: 'medium',
      status: 'not_started',
      ...personaInitialTaskCtx,
      ...(memTaskCtx || {}),
    };

    await Promise.all([
        this.workingMemory.set('currentGmiMood', this.currentGmiMood),
        this.workingMemory.set('currentUserContext', this.currentUserContext),
        this.workingMemory.set('currentTaskContext', this.currentTaskContext)
    ]);

    this.addTraceEntry(ReasoningEntryType.STATE_CHANGE, 'GMI operational state (mood, user, task contexts) loaded/initialized.');

    if (this.activePersona.initialMemoryImprints && this.activePersona.initialMemoryImprints.length > 0) {
      this.addTraceEntry(ReasoningEntryType.STATE_CHANGE, `Applying ${this.activePersona.initialMemoryImprints.length} initial memory imprints from persona.`);
      for (const imprint of this.activePersona.initialMemoryImprints) {
        if (imprint.key && imprint.value !== undefined) {
          await this.workingMemory.set(imprint.key, imprint.value);
          this.addTraceEntry(ReasoningEntryType.DEBUG, `Applied memory imprint: '${imprint.key}'`, { value: imprint.value, description: imprint.description });
        }
      }
    }
  }

  /** @inheritdoc */
  public getPersona(): IPersonaDefinition {
    if (!this.isInitialized || !this.activePersona) {
      throw new GMIError("GMI is not properly initialized or has no active persona.", GMIErrorCode.NOT_INITIALIZED);
    }
    return copyPersonaToolIds(this.activePersona);
  }

  /** @inheritdoc */
  public getCurrentPrimaryPersonaId(): string {
    if (!this.activePersona) {
      throw new GMIError("GMI has no active persona assigned.", GMIErrorCode.NOT_INITIALIZED);
    }
    return this.activePersona.id;
  }

  /** @inheritdoc */
  public getGMIId(): string { return this.gmiId; }

  /** @inheritdoc */
  public getCurrentState(): GMIPrimeState { return this.state; }

  /** @inheritdoc */
  public getReasoningTrace(): Readonly<ReasoningTrace> {
    return JSON.parse(JSON.stringify(this.reasoningTrace));
  }

  /** @inheritdoc */
  public async getWorkingMemorySnapshot(): Promise<Record<string, any>> {
    return this.workingMemory.getAll();
  }

  /** @inheritdoc */
  public getCognitiveMemoryManager(): ICognitiveMemoryManager | undefined {
    return this.cognitiveMemory;
  }

  /**
   * Records user feedback on this instance. Adds a reasoning-trace entry
   * (WARNING for negative feedback, DEBUG otherwise) and, when cognitive memory
   * is configured, encodes the feedback as an episodic memory of the user. A
   * correction is also encoded as a semantic memory so later turns can recall
   * it. Memory failures are traced by the bridge and never thrown.
   *
   * @param feedback - Normalized feedback plus the id of the user who sent it.
   */
  public async recordUserFeedback(feedback: NormalizedUserFeedback & { userId: string }): Promise<void> {
    const { userId, polarity, score, text, correctedContent, targetMessageId, tags } = feedback;
    this.addTraceEntry(
      polarity === 'negative' ? ReasoningEntryType.WARNING : ReasoningEntryType.DEBUG,
      feedbackTraceMessage(polarity),
      { userId, polarity, score, text, correctedContent, targetMessageId, tags },
    );

    // An empty user id falls back to the bridge's default scope (the current user).
    const scopeId = typeof userId === 'string' && userId.trim() ? userId.trim() : undefined;
    // With a learning layer's scope ids, feedback is filed where its user's last turn here filed, and only for
    // that turn's user: another user's feedback would land in a scope that is not theirs.
    const learning = this.memoryLearningOfLastTurn(scopeId);
    if (learning === null) {
      this.addTraceEntry(
        ReasoningEntryType.DEBUG,
        'Feedback was not filed in memory: it does not come from the user of the last turn this session prepared.',
      );
      return;
    }
    const filing = learning ? { learning } : {};
    const scoreLabel = score !== undefined ? `, score ${score}` : '';
    await this.memoryBridge?.encode(`User feedback (${polarity}${scoreLabel})${text ? `: ${text}` : ''}`, {
      type: 'episodic',
      sourceType: 'user_statement',
      role: 'user',
      scopeId,
      ...(scopeId ? { relationshipUserId: scopeId } : {}),
      tags: ['user_feedback', `feedback_${polarity}`, ...(tags ?? [])],
      ...filing,
    });

    if (correctedContent) {
      const target = targetMessageId ? ` for message ${targetMessageId}` : '';
      await this.memoryBridge?.encode(`User correction${target}: ${correctedContent}`, {
        type: 'semantic',
        sourceType: 'user_statement',
        role: 'user',
        scopeId,
        ...(scopeId ? { relationshipUserId: scopeId } : {}),
        tags: ['user_feedback', 'user_correction'],
        ...filing,
      });
    }
  }

  /**
   * Sets one personality trait on this instance only. The persona definition
   * is shared by every GMI of that persona (it is the GMIManager registry
   * object), so the change is made on a copy that replaces this instance's
   * active persona; other sessions and GMIs created later keep the original.
   *
   * @param trait - Trait key, e.g. `openness` or `honesty`.
   * @param value - New trait value.
   * @throws {GMIError} When the GMI has not been initialized.
   */
  public setPersonalityTrait(trait: string, value: number): void {
    const persona = this.getPersona();
    this.activePersona = {
      ...persona,
      personalityTraits: { ...(persona.personalityTraits ?? {}), [trait]: value },
    };
    this.addTraceEntry(ReasoningEntryType.STATE_CHANGE, `Personality trait '${trait}' set to ${value}.`, { trait, value });
  }

  /** @inheritdoc */
  public getLearnerSession(): ILearnerSession | undefined {
    return this.learnerSession;
  }

  /**
   * The memory learning that feedback is filed with between turns: `undefined` on a
   * GMI whose learner session gives no scope ids, neither through `scopesFor` nor in the last turn's preparation (the
   * bridge files as before); otherwise the last prepared turn's, and `null` (not filed) before any turn was prepared,
   * or for feedback from another user than that turn's.
   *
   * @param forUser - The feedback's user, trimmed; `undefined` when it names none.
   */
  private memoryLearningOfLastTurn(forUser?: string): CognitiveMemoryTurnLearning | undefined | null {
    const last = this.turnLearning;
    if (!this.learnerSession || (typeof this.learnerSession.scopesFor !== 'function' && !last?.memory)) return undefined;
    if (!last?.memory) return null;
    if (forUser !== undefined && (last.userId ?? '').trim() !== forUser) return null;
    return last.memory;
  }

  /**
   * The turn's learning. With a learner session, its preparation: the personality section, and the learner and
   * mode each tool call is told. The session is asked once per user turn, and a tool continuation reuses the
   * preparation of the turn it continues (a GMI built again for the continuation, or a continuation under another
   * organization than its turn's, asks, and says it is one). A session that rejects, answers with no preparation
   * or does not answer within its budget never fails the turn: the turn then has no learner, and the GMI sends its
   * own section. Without a learner session the GMI sends its own section, when it was given the persona's traits,
   * and tells the tools nothing.
   *
   * The preparation's scope ids, or the session's `scopesFor` where it gives none or the preparation failed, go to the
   * turn's tools and memory with a recorder and a guard bound to the turn; a turn whose preparation failed keeps them,
   * and, when they have no learner, names its explicit user as the turn's second user, so `forgetUser` for that user
   * finds what the turn filed.
   *
   * @param turnInput - The turn's input.
   * @param turnId - The turn's id.
   * @param userText - The user's text; `null` when the turn's input is not plain text.
   */
  private async prepareTurnLearning(turnInput: GMITurnInput, turnId: string, userText: string | null): Promise<TurnLearning> {
    const own = this.ownPersonalitySection
      ? [{ content: this.ownPersonalitySection, priority: PERSONALITY_PROMPT_PRIORITY, source: 'gmi:personality' }]
      : [];
    const session = this.learnerSession;
    if (!session) return { systemPrompts: own, tools: undefined };
    const continuation = turnInput.metadata?.isToolContinuation === true;
    const namespace = this.getOrganizationIdForTurn(turnInput) ?? '';
    // A continuation keeps its turn's preparation unless it runs under another organization (a tool-result resume
    // whose host passed one): the session is asked again and reads it as a turn of that organization.
    if (continuation && this.turnLearning && this.turnLearning.namespace === namespace) return this.turnLearning;

    const namesUser = turnInput.metadata?.noTurnUser !== true && typeof turnInput.userId === 'string' && turnInput.userId !== '';
    const userId = namesUser ? (turnInput.userId as string) : null;
    const workflowSeat = Boolean(turnInput.metadata?.workflowId);
    // The turn's conversation as its memory files it: a memory scope session the turn names (a gmi() session id's
    // generation) stands in for the session, so the memory tools file and read the turn's thread there and the session
    // row names that thread, never the one of the id the caller opened, which an earlier generation filed under.
    const memoryTurn = this.memoryTurnScope(turnInput);
    const conversationId = memoryTurn.conversationId;
    const threadIds = this.turnMemoryScope?.sessionId
      ? [...new Set([memoryTurn.conversationId, memoryTurn.sessionId].filter((id): id is string => typeof id === 'string' && id.trim() !== ''))]
      : undefined;
    const modelId = this.resolveModelSelection(this.modelSelectionFor(turnInput)).modelId;
    const answer = await answerWithin(
      Promise.resolve().then(() =>
        session.prepareTurn({
          turnId,
          userId,
          namespace,
          text: continuation && !turnInput.metadata?.pausedTurn ? null : userText,
          modelIds: modelId ? [modelId] : [],
          workflowSeat,
          ...(continuation ? { continuation: true } : {}),
        }),
      ),
      LEARNING_PREPARE_BUDGET_MS,
    );
    const prepared = 'value' in answer ? answer.value : undefined;
    if (!prepared || !Array.isArray(prepared.systemPrompts)) {
      const why = 'failure' in answer ? answer.failure : 'it answered with no preparation';
      this.addTraceEntry(
        ReasoningEntryType.WARNING,
        `The learning layer did not prepare this turn (${why}); the turn runs on the persona's authored traits and has no learner.`,
        { degraded: true },
      );
      // The turn keeps the scope ids the session names without its store; its tools are told it has no learner.
      const scopes = this.scopesOfSession(session, { userId, namespace, workflowSeat });
      const turnUserId = scopes?.learner === 'none' && !continuation ? explicitTurnUserOf(userId) : undefined;
      return this.turnLearningOf(session, {
        systemPrompts: own,
        learner: 'none',
        mode: 'on',
        namespace,
        userId,
        scopes,
        turnUserId,
        conversationId,
        threadIds,
      });
    }
    if (prepared.learner !== 'bound') {
      this.addTraceEntry(ReasoningEntryType.DEBUG, `This turn has no learner (${prepared.noLearnerReason ?? 'no reason given'}).`, { mode: prepared.mode });
    }
    const scopes = isTurnScopes(prepared.scopes) ? prepared.scopes : this.scopesOfSession(session, { userId, namespace, workflowSeat });
    const turnUserId = typeof prepared.turnUserId === 'string' && prepared.turnUserId !== '' ? prepared.turnUserId : undefined;
    return this.turnLearningOf(session, {
      systemPrompts: prepared.systemPrompts,
      learner: prepared.learner === 'bound' ? 'bound' : 'none',
      mode: prepared.mode,
      namespace,
      userId,
      scopes,
      turnUserId,
      conversationId,
      threadIds,
    });
  }

  /** The turn's scope ids from the session's `scopesFor`, which reads no store; undefined when it has none or throws. */
  private scopesOfSession(
    session: ILearnerSession,
    turn: { userId: string | null; namespace: string; workflowSeat: boolean },
  ): TurnScopes | undefined {
    if (typeof session.scopesFor !== 'function') return undefined;
    try {
      const scopes = session.scopesFor(turn);
      return isTurnScopes(scopes) ? scopes : undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.addTraceEntry(
        ReasoningEntryType.WARNING,
        `The learner session did not name the turn's scope ids (${message}); its memory is filed as on a GMI with no learning layer.`,
      );
      return undefined;
    }
  }

  /**
   * A turn's learning from its parts: the tools' context, with the scopes, a recorder bound to the turn (the
   * turn's conversation id goes to the session row), the second user, the freeze read at the call and, where the
   * turn's memory names a session of its own, the thread ids its memory files under; and the memory's, with a guard
   * bound to the same turn.
   */
  private turnLearningOf(
    session: ILearnerSession,
    parts: {
      systemPrompts: TurnLearning['systemPrompts'];
      learner: 'bound' | 'none';
      mode: ToolLearningContext['mode'];
      namespace: string;
      userId: string | null;
      scopes: TurnScopes | undefined;
      turnUserId: string | undefined;
      conversationId: string | undefined;
      threadIds: string[] | undefined;
    },
  ): TurnLearning {
    const { scopes, turnUserId } = parts;
    const { tools, writeTurn } = toolLearningContextFor(session, {
      learner: parts.learner,
      mode: parts.mode,
      ...(scopes ? { scopes } : {}),
      ...(turnUserId ? { turnUserId } : {}),
      ...(parts.conversationId ? { conversationId: parts.conversationId } : {}),
      ...(parts.threadIds?.length ? { threadIds: parts.threadIds } : {}),
    });
    // The guard is called on the session (a LearnerSession method reads `this`), only where the session has it.
    const memory: CognitiveMemoryTurnLearning | undefined = scopes
      ? {
          scopes,
          ...(turnUserId ? { turnUserId } : {}),
          ...(writeTurn && typeof session.guardMemoryWrite === 'function'
            ? { guard: <T>(write: GuardedMemoryWrite<T>) => session.guardMemoryWrite!(write, writeTurn) }
            : {}),
        }
      : undefined;
    return { systemPrompts: parts.systemPrompts, tools, namespace: parts.namespace, userId: parts.userId, ...(memory ? { memory } : {}) };
  }

  /**
   * Adds an entry to the GMI's reasoning trace.
   * @private
   */
  /**
   * The response schema's instruction a hop's prompt is sent with: the gateway's, where the hop's payload does not
   * carry the turn's schema and the system prompt does not already hold its instruction.
   *
   * @param resolution - The hop, when a completion gateway resolved one.
   * @param responseSchema - The turn's response schema, when it has one.
   * @param schemaName - The schema's name.
   * @param schemaInPrompt - Whether the system prompt already holds the schema's instruction.
   * @returns The instruction; undefined when the hop's prompt takes none.
   * @throws Whatever the gateway's lowering of the schema throws.
   */
  private schemaInstructionFor(
    resolution: CompletionResolution | null,
    responseSchema: ZodType | undefined,
    schemaName: string | undefined,
    schemaInPrompt: boolean,
  ): string | undefined {
    const gateway = this.config.completionGateway;
    if (!gateway || !resolution || !responseSchema || schemaInPrompt) return undefined;
    return gateway.schemaInstruction?.(resolution, responseSchema, schemaName);
  }

  /**
   * The provider payload a hop's request carries the turn's response schema in: the gateway's, where the hop's
   * provider and model take the schema as a request parameter. It is sent whether or not the system prompt holds the
   * schema's instruction too.
   *
   * @param resolution - The hop, when a completion gateway resolved one.
   * @param responseSchema - The turn's response schema, when it has one.
   * @param schemaName - The schema's name.
   * @returns The payload; undefined when the hop's request carries the schema in none.
   * @throws Whatever the gateway's lowering of the schema throws.
   */
  private schemaPayloadFor(
    resolution: CompletionResolution | null,
    responseSchema: ZodType | undefined,
    schemaName: string | undefined,
  ): Record<string, unknown> | undefined {
    const gateway = this.config.completionGateway;
    if (!gateway || !resolution || !responseSchema) return undefined;
    return gateway.schemaPayload?.(resolution, responseSchema, schemaName);
  }

  /**
   * Whether a hop's request carries the turn's tool schemas. A request without a response schema does. One with a
   * response schema does where the gateway says so (`toolsSentWithSchema`), or has no such method: the gateway of
   * `createCompletionGateway` sends a response-schema request without tools and says so, and a gateway written before
   * the method may send both. A GMI without a gateway sends the provider the turn's options as they are.
   *
   * @param resolution - The hop, when a completion gateway resolved one.
   * @param responseSchema - The turn's response schema, when it has one.
   * @returns Whether the tool schemas travel with the hop's request. A gateway whose answer throws counts as sending them.
   */
  private toolsSentOn(resolution: CompletionResolution | null, responseSchema: ZodType | undefined): boolean {
    if (resolution?.omitTools) return false;
    const gateway = this.config.completionGateway;
    if (!gateway || !resolution || !responseSchema) return true;
    try {
      // A gateway without the method answers undefined, which counts as sending them.
      return gateway.toolsSentWithSchema?.(resolution) !== false;
    } catch {
      return true;
    }
  }

  /**
   * Whether a hop's request is sent the turn's response schema in place of the response format the turn forwards
   * (`responseFormat`). A request without a response schema is sent the format as given. One with a response schema
   * is sent the schema in its place where the gateway says so (`responseFormatReplacedWithSchema`): the gateway of
   * `createCompletionGateway` does and says so, and a gateway without the method, or one that answers false, may pass
   * the turn's options through to its provider as they are, format included. A GMI without a gateway sends the
   * provider the turn's options as they are.
   *
   * @param resolution - The hop, when a completion gateway resolved one.
   * @param responseSchema - The turn's response schema, when it has one.
   * @returns Whether the forwarded format is left out of the hop's request. A gateway whose answer throws counts as
   *   sending it.
   */
  private formatReplacedOn(resolution: CompletionResolution | null, responseSchema: ZodType | undefined): boolean {
    const gateway = this.config.completionGateway;
    if (!gateway || !resolution || !responseSchema) return false;
    try {
      // A gateway without the method answers undefined, which counts as sending the format.
      return gateway.responseFormatReplacedWithSchema?.(resolution) === true;
    } catch {
      return false;
    }
  }

  /**
   * Whether a hop's request is written by the built-in provider its `providerId` names, so that what the provider
   * leaves out of its request is left out of the count: a GMI without a gateway, or a turn the gateway resolved no hop
   * for, calls the provider directly; a gateway says so (`requestWrittenByProvider`), as the gateway of
   * `createCompletionGateway` does. A gateway without the method, or one that answers false, may write the request its
   * own way, whatever provider its hop names.
   *
   * @param resolution - The hop, when a completion gateway resolved one.
   * @returns Whether the provider writes the request. A gateway whose answer throws counts as writing it its own way.
   */
  private requestWrittenByProviderOn(resolution: CompletionResolution | null): boolean {
    const gateway = this.config.completionGateway;
    if (!gateway || !resolution) return true;
    try {
      // A gateway without the method answers undefined: its serializer is not known.
      return gateway.requestWrittenByProvider?.(resolution) === true;
    } catch {
      return false;
    }
  }

  /**
   * The tokens of what a hop's request carries beside the prompt the engine builds, or has written into that prompt
   * after it is built, so the engine's budget step cannot count them: the tool schemas the request offers, as the
   * engine's estimate of their JSON, and the turn's response schema as the hop carries it: its instruction when the
   * hop's prompt carries the schema (a system message written in after the build), and its payload, as the engine's
   * estimate of its JSON, when the hop's request carries the schema as a parameter. The response format the turn
   * forwards (`responseFormat`, a JSON schema it carries included) is sent as given and counted the same way, except
   * where the gateway sends the lowered response schema in its place ({@link formatReplacedOn}). So are the passthrough parameters (`customModelParams`): where a built-in
   * provider writes the request ({@link requestWrittenByProviderOn}), as that provider sends them
   * ({@link customModelParamsAsSent}), without the keys it strips (Gemini's fields on an OpenAI hop, OpenAI's
   * `response_format` on a Gemini or Anthropic hop); a provider that writes them over its request's top-level fields,
   * last, sends their `tools` in place of the tool schemas and their `response_format` in place of the response format
   * or the schema's payload, and what they replace is not counted beside them; Gemini and Anthropic strip
   * `response_format` and still send the schema's payload, so it is counted there. Where the gateway writes the
   * request its own way, they are counted whole, beside what they could replace. The GMI passes
   * the count to the prompt build (`PromptComponents.reservedTokens`), which holds the
   * prompt to the model's context less it, and adds it to the prompt's fixed parts for the memory block's budget
   * ({@link fixedPromptPartsOf}).
   *
   * @param providerId - The built-in provider that writes the hop's request, which decides what of the passthrough
   *   parameters is sent; undefined where the request's writer is not known ({@link requestWrittenByProviderOn}), and
   *   they are counted whole, replacing nothing.
   * @param modelId - The hop's model.
   * @param tools - The tool schemas the hop's request carries ({@link toolsSentOn}); none when it carries none.
   * @param schemaInstruction - The response schema's instruction the hop's prompt is sent with, when it has one.
   * @param schemaPayload - The provider payload the hop's request carries the response schema in, when it has one.
   * @param responseFormat - The response format the turn forwards, where the hop's request is sent it as given (no
   *   response schema the gateway sends in its place, {@link formatReplacedOn}).
   * @param passthrough - The passthrough parameters (`customModelParams`) the hop's request is given.
   * @param toolChoice - The hop's `toolChoice`, which a CLI provider writes into its tool prompt.
   * @param history - The prompt's history messages, whose tags a CLI provider writes around them.
   * @returns The count, 0 when the request carries none of them; undefined when the engine has no
   *   `estimateTokenCount`, or its count failed or was not a finite number of at least 0 (one reasoning-trace
   *   warning), so the prompt is built with nothing reserved.
   */
  private effectiveSentResponseFormatOf(
    providerId: string | undefined,
    responseFormat: ModelCompletionOptions['responseFormat'] | undefined,
    passthrough: ModelCompletionOptions['customModelParams'] | undefined,
  ): unknown {
    const given = passthrough && typeof passthrough === 'object' ? (passthrough as Record<string, unknown>) : undefined;
    const asSent = providerId === undefined ? { params: given, atRoot: false } : customModelParamsAsSent(providerId, given);
    const sentPassthrough = asSent.params && Object.keys(asSent.params).length > 0 ? asSent.params : undefined;
    if (asSent.atRoot && jsonOrEmpty(sentPassthrough) !== '' && sentPassthrough?.response_format !== undefined) {
      return sentPassthrough.response_format;
    }
    return responseFormat;
  }

  private async reservedTokensOf(
    providerId: string | undefined,
    modelId: string,
    tools: ModelCompletionOptions['tools'],
    schemaInstruction: string | undefined,
    schemaPayload: Record<string, unknown> | undefined,
    responseFormat: ModelCompletionOptions['responseFormat'] | undefined,
    passthrough: ModelCompletionOptions['customModelParams'] | undefined,
    toolChoice?: ModelCompletionOptions['toolChoice'],
    history?: PromptComponents['conversationHistory'],
  ): Promise<number | undefined> {
    const given = passthrough && typeof passthrough === 'object' ? (passthrough as Record<string, unknown>) : undefined;
    const asSent = providerId === undefined ? { params: given, atRoot: false } : customModelParamsAsSent(providerId, given);
    const sentPassthrough = asSent.params && Object.keys(asSent.params).length > 0 ? asSent.params : undefined;
    const passthroughJson = jsonOrEmpty(sentPassthrough);
    const passthroughSets = (key: string): boolean =>
      asSent.atRoot && passthroughJson !== '' && sentPassthrough?.[key] !== undefined;
    // What the passthrough parameters the provider writes over its request set replaces the option of the same wire
    // name, so it is counted once, with them.
    const sentTools = passthroughSets('tools') ? undefined : tools;
    const hasTools = Array.isArray(sentTools) && sentTools.length > 0;
    const sentPayload = passthroughSets('response_format') ? undefined : schemaPayload;
    const formatJson = passthroughSets('response_format') ? '' : jsonOrEmpty(responseFormat);
    // A CLI provider writes the request as text: its tool prompt in place of the tool schemas, and tags around each
    // message of the conversation.
    const cliProvider = isCliTextProvider(providerId) ? providerId : undefined;
    if (!hasTools && !schemaInstruction && !sentPayload && !formatJson && !passthroughJson && !cliProvider) return 0;
    const engine = this.promptEngine;
    if (typeof engine.estimateTokenCount !== 'function') return undefined;
    try {
      const toolSchemaTokens = !hasTools
        ? 0
        : cliProvider
          ? await engine.estimateTokenCount(cliToolPromptOf(cliProvider, sentTools, toolChoice), modelId)
          : await engine.estimateTokenCount(JSON.stringify(sentTools), modelId);
      // Reserve the outer tags and up to two later insertions. An engine that counts serialized history can release
      // the cost when it drops a message. Otherwise reserve the history overhead alongside those tags.
      const reservedHistory = engine.countsCliHistoryTokens ? [] : (history ?? []);
      const taggedMessages = reservedHistory.filter((message) => message.role !== MessageRole.SYSTEM && message.role !== MessageRole.SUMMARY).length;
      const markupTokens = cliProvider
        ? Math.max(0, (await cliConversationOverheadTokensOf(reservedHistory, 2, (text) => engine.estimateTokenCount!(text, modelId))) - PROMPT_MESSAGE_OVERHEAD_TOKENS * taggedMessages)
        : 0;
      const schemaInstructionTokens = schemaInstruction ? await engine.estimateTokenCount(schemaInstruction, modelId) : 0;
      // The payload is sent beside the prompt, as the tool schemas are, and is counted as they are.
      const schemaPayloadTokens = sentPayload ? await engine.estimateTokenCount(JSON.stringify(sentPayload), modelId) : 0;
      const formatTokens = formatJson ? await engine.estimateTokenCount(formatJson, modelId) : 0;
      const passthroughTokens = passthroughJson ? await engine.estimateTokenCount(passthroughJson, modelId) : 0;
      const reserved = toolSchemaTokens + markupTokens + schemaInstructionTokens + schemaPayloadTokens + formatTokens + passthroughTokens;
      if (typeof reserved === 'number' && Number.isFinite(reserved) && reserved >= 0) return reserved;
      this.addTraceEntry(ReasoningEntryType.WARNING, 'What the request carries beside its prompt was not counted as a number; the prompt is built with nothing reserved for it, and a memory block is sized by the prompt share alone.');
    } catch (error: unknown) {
      this.addTraceEntry(ReasoningEntryType.WARNING, 'Counting what the request carries beside its prompt failed; the prompt is built with nothing reserved for it, and a memory block is sized by the prompt share alone.', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
    return undefined;
  }

  /**
   * What the host's `beforeModelCall` adds to one attempt's prompt after the prompt is built, counted so the attempt's
   * memory block and prompt can be sized with it taken off the model's context: the texts the host names
   * (`GMIBaseConfig.modelCallAdditions`), a system text with the blank line that joins it and a message with a
   * message's overhead, by the prompt engine's estimate. Asked for a later model call of a turn that sizes a memory
   * block; a turn's first call is sized without it.
   *
   * @param context - The attempt, as `beforeModelCall` is told it, without its messages.
   * @param writesCliText - Whether the built-in CLI provider serializes the request.
   * @returns The count; 0 when the host names nothing, the engine has no `estimateTokenCount`, or the host's answer
   *   or its count failed (one reasoning-trace warning), so nothing more is reserved.
   */
  private async modelCallAdditionTokensOf(context: Omit<GMIModelCallContext, 'messages'>, writesCliText: boolean): Promise<number> {
    const additionsOf = this.config.modelCallAdditions;
    const engine = this.promptEngine;
    if (!additionsOf || typeof engine.estimateTokenCount !== 'function') return 0;
    try {
      const additions = additionsOf(context);
      if (!additions) return 0;
      let tokens = 0;
      for (const text of additions.systemTexts ?? []) {
        if (typeof text === 'string' && text) tokens += await engine.estimateTokenCount(`${text}\n\n`, context.modelId);
      }
      for (const text of additions.messageTexts ?? []) {
        if (typeof text !== 'string' || !text) continue;
        tokens += writesCliText
          ? await engine.estimateTokenCount(`${cliUserMessageTextOf(text)}\n`, context.modelId)
          : (await engine.estimateTokenCount(text, context.modelId)) + PROMPT_MESSAGE_OVERHEAD_TOKENS;
      }
      if (Number.isFinite(tokens) && tokens >= 0) return tokens;
      this.addTraceEntry(ReasoningEntryType.WARNING, 'What the model-call hook adds to the prompt was not counted as a number; nothing is reserved for it.');
    } catch (error: unknown) {
      this.addTraceEntry(ReasoningEntryType.WARNING, 'Counting what the model-call hook adds to the prompt failed; nothing is reserved for it.', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
    return 0;
  }

  /**
   * The parts of a hop's request that nothing reduces to fit the model, counted for the memory block's budget
   * ({@link effectiveRecallBudget}): the prompt's fixed parts as the prompt engine counts them
   * (`estimateFixedPromptTokens`: the system prompts, the current turn's messages, the note's frame line and the
   * host's note), and what the request carries beside the prompt ({@link reservedTokensOf}: the tool schemas, the
   * turn's response schema as its instruction or its payload, a forwarded response format and the passthrough
   * parameters). With them, how many tokens the engine counts for one
   * of the block's own on this model: the block is rendered in the assembler's tokens, which the engine can count as
   * more.
   *
   * @param components - The turn's prompt components, without the hop's memory block and with no `reservedTokens`.
   * @param modelTargetInfo - The hop's model.
   * @param executionContext - The turn's prompt execution context.
   * @param reservedTokens - What the hop's request carries beside the prompt ({@link reservedTokensOf}); undefined
   *   when that count failed.
   * @returns The count and the rate; undefined when the engine has no `estimateFixedPromptTokens`, when
   *   `reservedTokens` is undefined, or when the engine's count failed or was not a finite number of at least 0 (one
   *   reasoning-trace warning), so the block is sized by the prompt share alone.
   */
  private async fixedPromptPartsOf(
    components: PromptComponents,
    modelTargetInfo: ModelTargetInfo,
    executionContext: PromptExecutionContext,
    reservedTokens: number | undefined,
  ): Promise<{ fixedPromptTokens: number; blockTokenRate: number } | undefined> {
    const engine = this.promptEngine;
    if (typeof engine.estimateFixedPromptTokens !== 'function' || reservedTokens === undefined) return undefined;
    try {
      const modelId = modelTargetInfo.modelId;
      const promptTokens = await engine.estimateFixedPromptTokens(components, modelTargetInfo, executionContext);
      const fixedPromptTokens = promptTokens + reservedTokens;
      const blockTokenRate = (await engine.estimateTokenCount(BLOCK_TOKEN_RATE_PROBE, modelId)) / estimateMemoryTokens(BLOCK_TOKEN_RATE_PROBE);
      if (typeof fixedPromptTokens === 'number' && Number.isFinite(fixedPromptTokens) && fixedPromptTokens >= 0) {
        return { fixedPromptTokens, blockTokenRate };
      }
      this.addTraceEntry(ReasoningEntryType.WARNING, "The prompt's fixed parts were not counted as a number; the memory block is sized by the prompt share alone.");
    } catch (error: unknown) {
      this.addTraceEntry(ReasoningEntryType.WARNING, "Counting the prompt's fixed parts failed; the memory block is sized by the prompt share alone.", {
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
    return undefined;
  }

  private addTraceEntry(type: ReasoningEntryType, message: string, details?: Record<string, any>, timestamp?: Date): void {
    while (this.reasoningTrace.entries.length >= this.traceLimits.maxEntries) {
      this.reasoningTrace.entries.shift();
    }
    const entry: ReasoningTraceEntry = {
      timestamp: timestamp || new Date(),
      type,
      message: message.substring(0, this.traceLimits.maxMessageLength),
      details: details ? JSON.parse(JSON.stringify(details)) : {},
    };
    this.reasoningTrace.entries.push(entry);
    if (this.reasoningTrace.turnId) this.traceEntryTurn.set(entry, this.reasoningTrace.turnId);
  }

  /**
   * Drops what the GMI recorded about the turns `history` no longer holds, so
   * that a replaced or cleared fact reaches no later model call through the
   * records kept beside the history: the reflection metaprompt sends recent
   * trace entries to the model as evidence.
   *
   * A recorded turn is kept when `history` has a user message with that turn's
   * input, each message keeping one turn, the newest first. For every other
   * turn, the details of its trace entries are emptied (the first characters of
   * its input, its tool calls and results; the entries stay, with their type and
   * message), and the sentiment tracker drops the input excerpts of its events
   * and sentiment trends. The tracker's part runs asynchronously and has
   * finished before the next turn starts.
   *
   * @param history - The conversation history after the replacement.
   */
  private forgetTurnsOutside(history: readonly ChatMessage[]): ReadonlySet<string> {
    const unclaimed = new Map<string, number>();
    for (const message of history) {
      if (message.role !== 'user') continue;
      const key = contentKey(message.content);
      unclaimed.set(key, (unclaimed.get(key) ?? 0) + 1);
    }
    const kept = new Set<string>();
    for (const [turnId, key] of [...this.turnInputs].reverse()) {
      const left = unclaimed.get(key) ?? 0;
      if (left === 0) {
        this.turnInputs.delete(turnId);
        continue;
      }
      unclaimed.set(key, left - 1);
      kept.add(turnId);
    }
    for (const entry of this.reasoningTrace.entries) {
      const turnId = this.traceEntryTurn.get(entry);
      if (turnId === undefined || kept.has(turnId)) continue;
      entry.details = {};
      this.traceEntryTurn.delete(entry);
    }
    this.historyForgetting = this.historyForgetting
      .then(() => this.sentimentTracker?.forgetTurnsExcept(kept))
      .catch((error: unknown) => {
        this.addTraceEntry(ReasoningEntryType.WARNING, 'Could not drop the sentiment history of turns removed from the conversation history.', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return kept;
  }

  private stringifyTurnContent(content: GMITurnInput['content']): string | null {
    // As text, with no image data: memory keeps what was said, not base64.
    const text = turnContentText(content).trim();
    return text && text !== 'null' ? text : null;
  }

  private getConversationIdForTurn(turnInput: GMITurnInput): string | undefined {
    const metadataConversationId =
      typeof turnInput.metadata?.conversationId === 'string'
        ? turnInput.metadata.conversationId.trim()
        : '';
    if (metadataConversationId) {
      return metadataConversationId;
    }

    const sessionId = typeof turnInput.sessionId === 'string' ? turnInput.sessionId.trim() : '';
    return sessionId || undefined;
  }

  /**
   * The model and the provider `turnInput` calls: the ones it names, else, for a tool continuation that names neither,
   * the ones of the turn it continues. The pair is taken whole, so a continuation that names one of them never calls
   * it beside the other of its turn.
   */
  private modelSelectionFor(turnInput: GMITurnInput): TurnModelSelection {
    const named = modelSelectionOf(turnInput);
    if (named.modelId || named.providerId) return named;
    return turnInput.metadata?.isToolContinuation === true ? this.turnModelSelection : {};
  }

  private getOrganizationIdForTurn(turnInput: GMITurnInput): string | undefined {
    const organizationId =
      typeof turnInput.metadata?.organizationId === 'string'
        ? turnInput.metadata.organizationId.trim()
        : '';
    return organizationId || undefined;
  }

  /**
   * Error results for the calls of a tool round that produced none: the call
   * that was running when the round failed and the calls not yet started.
   * Recording them leaves a history in which every tool call the assistant
   * message declared has an answer, which the next request needs (providers
   * reject an unanswered tool call, and a later turn replays this history).
   *
   * @param requests - Every call the round's assistant message declared, in order.
   * @param finishedCount - How many of them already produced a result.
   * @param inFlight - The call that was running when the round failed, if any.
   * @param error - Why the round stopped.
   * @returns One error result per unanswered call.
   */
  private resultsForUnfinishedToolCalls(
    requests: ToolCallRequest[],
    finishedCount: number,
    inFlight: ToolCallRequest | undefined,
    error: unknown,
  ): ToolCallResult[] {
    const reason = error instanceof Error ? error.message : String(error);
    return requests.slice(finishedCount).map((request) => ({
      toolCallId: request.id,
      toolName: request.name,
      output: undefined,
      isError: true,
      errorDetails: {
        message:
          request === inFlight
            ? `Tool '${request.name}' failed: ${reason}`
            : `Tool '${request.name}' was not run because the tool round stopped: ${reason}`,
      },
    }));
  }

  /**
   * Asks the turn's tool-call gate about one call. A gate that throws refuses
   * the call, so a check that fails never lets a call through.
   */
  private async askToolCallGate(
    gate: GMIToolCallGate,
    call: ToolCallRequest,
    context: GMIToolCallGateContext,
  ): Promise<GMIToolCallRefusal | null> {
    try {
      return await gate(call, context);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.addTraceEntry(ReasoningEntryType.WARNING, `The tool-call gate failed on '${call.name}'; the call is refused.`, { reqId: call.id, error: message });
      return { reason: `The call to '${call.name}' was refused because its check failed: ${message}`, reasonCode: 'TOOL_CALL_GATE_ERROR' };
    }
  }

  /**
   * Tells the tool orchestrator of a call the turn's tool-call gate refused, when it records such calls (a refused
   * forge_tool call gets its forge trace there). Never throws: the refusal stands whatever the orchestrator does.
   */
  private async recordRefusedToolCall(requestDetails: ToolExecutionRequestDetails, refusal: GMIToolCallRefusal): Promise<void> {
    try {
      await this.toolOrchestrator.recordRefusedToolCall?.(requestDetails, refusal);
    } catch {
      // The model reads the refusal either way.
    }
  }

  /**
   * Asks the turn's tool-call gate about every call of one model step, in
   * order, before any of them runs: each question names the step's calls and
   * the sources the turn retrieved, so the gate can judge the calls together
   * and against those sources. Returns each call's refusal, or null, by the
   * call's position in the step.
   */
  private async askToolCallGateForStep(
    gate: GMIToolCallGate,
    stepCalls: ToolCallRequest[],
    ragSources: GMIToolCallGateContext['ragSources'],
    hostCalls: ReadonlySet<ToolCallRequest>,
  ): Promise<Array<GMIToolCallRefusal | null>> {
    const context: GMIToolCallGateContext = { stepCalls, ...(hostCalls.size ? { hostCalls } : {}), ...(ragSources && ragSources.length > 0 ? { ragSources } : {}) };
    const refusals: Array<GMIToolCallRefusal | null> = [];
    for (const call of stepCalls) {
      refusals.push(await this.askToolCallGate(gate, call, context));
    }
    return refusals;
  }

  /**
   * The user key cognitive memory uses. A high-level session gives it a named user or a key in the session form.
   * Tools and prompts keep the turn's own user context.
   */
  private memoryUserContext(): UserContext {
    const { userId, sessionId } = this.turnMemoryScope ?? {};
    if (userId) return { ...this.currentUserContext, userId: scopeIdOf(userId) };
    if (sessionId) return { ...this.currentUserContext, userId: taggedScopeId(sessionId, '') };
    return this.currentUserContext;
  }

  /**
   * The session, conversation and organization a turn's memory recall runs
   * for, and the time it runs at (`metadata.turnTime`, when the turn names
   * one). A memory scope session the turn named stands in for its session, and
   * for its conversation unless the turn names a conversation.
   */
  private memoryTurnScope(turnInput: GMITurnInput): CognitiveMemoryTurnScope {
    const organizationId = this.getOrganizationIdForTurn(turnInput);
    const turnTime = turnInput.metadata?.turnTime;
    const at = turnTime !== undefined ? { at: turnTime } : {};
    const sessionId = this.turnMemoryScope?.sessionId;
    if (!sessionId) {
      return { sessionId: turnInput.sessionId, conversationId: this.getConversationIdForTurn(turnInput), organizationId, ...at };
    }
    const namedConversation = typeof turnInput.metadata?.conversationId === 'string' ? turnInput.metadata.conversationId.trim() : '';
    return { sessionId, conversationId: namedConversation || sessionId, organizationId, sessionUserScopeId: taggedScopeId(sessionId, ''), ...at };
  }

  /**
   * The session data each tool call of a turn carries: its session, conversation and organization, the launched team
   * the turn sits in, and the turn's own learning, never a newer turn's.
   *
   * @param turnInput - The turn's input.
   * @param learning - The turn's own learning preparation.
   * @param launchFrame - The launched team the turn sits in, for a seat's turn.
   */
  private buildToolSessionData(turnInput: GMITurnInput, learning: TurnLearning | undefined, launchFrame?: AgencyLaunchFrame): Record<string, any> | undefined {
    const sessionId = typeof turnInput.sessionId === 'string' ? turnInput.sessionId.trim() : '';
    const conversationId = this.getConversationIdForTurn(turnInput);
    const organizationId = this.getOrganizationIdForTurn(turnInput);

    const sessionData: Record<string, any> = {};
    if (sessionId) {
      sessionData.sessionId = sessionId;
    }
    if (conversationId) {
      sessionData.conversationId = conversationId;
    }
    if (organizationId) {
      sessionData.organizationId = organizationId;
    }

    // The launched team the turn sits in, where a launch from this call reads its parent: a frozen copy for each call,
    // so no tool changes the frame a later call is handed.
    if (launchFrame) {
      sessionData.agencyLaunch = Object.freeze({ launchId: launchFrame.launchId, role: launchFrame.role, depth: launchFrame.depth });
    }

    // The turn's learner, mode, scopes and recorder, on a GMI with a learner session: a self-modification tool reads
    // the learner and mode before it acts, and a memory tool files and reads by the scopes. They come from the turn's
    // own preparation, so a newer turn or a continuation that ran during this turn's tool call never changes them.
    if (learning?.tools) {
      sessionData.learning = { ...learning.tools };
    }
    return Object.keys(sessionData).length > 0 ? sessionData : undefined;
  }

  /**
   * Ensures the GMI is initialized and idle: READY, or ERRORED after a failed
   * turn. ERRORED only records that the last turn failed; the instance still
   * works, so it does not block the next turn or the memory callbacks.
   * @private
   */
  private ensureReady(additionallyAllowedStates: GMIPrimeState[] = []): void {
    if (!this.isInitialized) {
        throw new GMIError(`GMI (ID: ${this.gmiId}) is not initialized.`, GMIErrorCode.NOT_INITIALIZED);
    }
    const isIdle = this.state === GMIPrimeState.READY || this.state === GMIPrimeState.ERRORED;
    if (!isIdle && !additionallyAllowedStates.includes(this.state)) {

      throw new GMIError(
        `GMI (ID: ${this.gmiId}) is not in READY state. Current state: ${this.state}.`,
        GMIErrorCode.INVALID_STATE,
        { currentGMIState: this.state }
      );
    }
  }

  /**
   * Creates a standardized GMIOutputChunk.
   * @private
   */
  private createOutputChunk(
    interactionId: string,
    type: GMIOutputChunkType,
    content: any,
    extras: Partial<Omit<GMIOutputChunk, 'interactionId' | 'type' | 'content' | 'timestamp' | 'chunkId'>> = {}
  ): GMIOutputChunk {
    return {
      interactionId, type, content,
      timestamp: new Date(),
      chunkId: `gmi-chunk-${uuidv4()}`,
      ...extras,
    };
  }

  public hydrateConversationHistory(conversationHistory: ConversationMessage[]): void {
    this.conversationHistoryManager.hydrate(conversationHistory);
    this.pendingHostTurn = undefined;
  }

  /**
   * The conversation history as this GMI holds it, as messages `hydrateConversationHistory()` takes back: the calls of
   * its own tool rounds with their results, and the thinking blocks and thought signatures of its assistant turns.
   */
  public getConversationHistory(): ConversationMessage[] {
    return this.conversationHistoryManager.buildForPrompt();
  }

  /**
   * The messages of the conversation history from the input of this GMI's last turn on, as `getConversationHistory()`
   * gives them: that input, the assistant turns and tool results of the turn's tool rounds, and what a tool
   * continuation of the turn added. Empty when no turn ran, or when the history no longer holds that input (it was
   * replaced, cleared or trimmed past it).
   */
  public getLastTurnHistory(): ConversationMessage[] {
    const history = this.conversationHistoryManager.history;
    const start = this.lastTurnInput ? history.indexOf(this.lastTurnInput) : -1;
    return start < 0
      ? []
      : history.slice(start).map((message) => this.conversationHistoryManager.convertToConversationMessage(message));
  }

  /** Serializes working-memory writes and deletes for `currentMetapromptAdaptation`. */
  private enqueueAdaptationPersist(
    next: ActiveMetapromptAdaptation | null,
    expectedGen = this.adaptationGeneration,
    swallowErrors = true,
  ): Promise<void> {
    const op = this.adaptationPersistChain.then(async () => {
      if (!this.isInitialized || !this.workingMemory) return;
      if (expectedGen !== this.adaptationGeneration) return;
      if (next) {
        await this.workingMemory.set('currentMetapromptAdaptation', next);
        return;
      }
      if (typeof this.workingMemory.delete === 'function') {
        const exists =
          typeof this.workingMemory.has === 'function'
            ? await this.workingMemory.has('currentMetapromptAdaptation')
            : (await this.workingMemory.get('currentMetapromptAdaptation')) !== undefined;
        if (exists && expectedGen === this.adaptationGeneration) {
          await this.workingMemory.delete('currentMetapromptAdaptation');
        }
      }
    });
    this.adaptationPersistChain = op.catch((err: unknown) => {
      this.addTraceEntry(
        ReasoningEntryType.WARNING,
        'Could not persist active metaprompt adaptation state.',
        { error: err instanceof Error ? err.message : String(err) },
      );
    });
    return swallowErrors ? this.adaptationPersistChain : op;
  }

  /** Invalidates active and in-flight metaprompt adaptations when conversation history changes. */
  private resetActiveAdaptationForHistoryChange(deleteFromWorkingMemory: boolean): void {
    this.adaptationGeneration += 1;
    const resetGen = this.adaptationGeneration;
    this.metapromptExecutor?.discardRuns();
    this.currentMetapromptAdaptation = null;
    this.turnAdaptationBlock = undefined;
    if (deleteFromWorkingMemory && this.isInitialized && this.workingMemory) {
      const clearOp = this.enqueueAdaptationPersist(null, resetGen, true);
      this.historyForgetting = Promise.all([this.historyForgetting, clearOp]).then(
        () => undefined,
      );
    }
  }

  /**
   * Makes `messages` the whole conversation history. An empty array is
   * authoritative: it empties the history (unlike
   * `metadata.conversationHistoryForPrompt`, which a turn ignores when empty).
   * The sentiment tracker and the metaprompts read the same history. What the
   * GMI recorded about turns the new history no longer holds is dropped too:
   * the details of their reasoning-trace entries and the input excerpts of
   * their sentiment records (a turn stays while a user message with its input
   * is in the history).
   */
  public replaceHistory(messages: ConversationMessage[]): void {
    const latestRecordedTurnId =
      this.turnInputs.size > 0 ? Array.from(this.turnInputs.keys()).pop() : undefined;
    const anchorKey = this.currentMetapromptAdaptation?.anchorUserMessageKey;
    this.conversationHistoryManager.clear();
    this.pendingHostTurn = undefined;
    if (messages.length > 0) this.conversationHistoryManager.hydrate(messages);
    const kept = this.forgetTurnsOutside(this.conversationHistoryManager.history);
    const restoredConversationMatchesAnchor =
      !latestRecordedTurnId &&
      Boolean(anchorKey) &&
      this.conversationHistoryManager.history.some(
        (msg) => msg.role === 'user' && contentKey(msg.content) === anchorKey,
      );
    // Routine session hydration (`gmiSession.ts`) replays the active conversation including its
    // latest recorded turn (or, on a freshly rebuilt GMI, the persisted adaptation's anchor turn);
    // preserve in-flight metaprompts and active adaptations in that case, and purge them only when
    // history is emptied or replaced with a conversation missing that turn.
    if (
      messages.length === 0 ||
      (latestRecordedTurnId ? !kept.has(latestRecordedTurnId) : !restoredConversationMatchesAnchor)
    ) {
      this.resetActiveAdaptationForHistoryChange(true);
    }
  }

  /** Empties the conversation history, and drops what the GMI recorded about its turns, as {@link GMI.replaceHistory} does. */
  public clearHistory(): void {
    this.resetActiveAdaptationForHistoryChange(true);
    this.conversationHistoryManager.clear();
    this.pendingHostTurn = undefined;
    this.forgetTurnsOutside([]);
  }

  /**
   * Drops what the GMI holds of the person its session serves, for a deletion of that person: the conversation
   * history with what the GMI recorded about its turns (as {@link GMI.clearHistory}), its reasoning trace, the input
   * and the retrieved sources it kept of its last turn, the working-memory slots of its cognitive memory, the
   * sentiment tracker's history and events (`gmi_sentiment_history` leaves working memory), `currentSentiment` on the
   * user context, and the memory imprints its metaprompts wrote to working memory. A metaprompt queued or running
   * applies nothing of its results. The GMI's mood, its task context and what a metaprompt set on the user context
   * (`skillLevel`) stay, and the traces a store holds are not the GMI's to delete. A runtime calls it between turns:
   * a turn that starts while it runs waits for it, and a turn already running goes on with what it has read. A GMI
   * that is shut down, or was never initialized, drops what it holds in this process and writes nothing to working
   * memory.
   *
   * @throws What working memory throws when a delete or a write fails; the history, the trace, the last turn's input
   *   and sources and the slots are dropped by then, and no metaprompt applies its results.
   */
  public forgetPerson(): Promise<void> {
    // Before anything else, so a metaprompt that answers meanwhile applies nothing.
    const hadAdaptation = this.currentMetapromptAdaptation !== null;
    this.resetActiveAdaptationForHistoryChange(false);
    this.conversationHistoryManager.clear();
    this.pendingHostTurn = undefined;
    this.forgetTurnsOutside([]);
    // What the trace kept of those turns: an entry's message can quote the person (a provider's error does).
    this.reasoningTrace.entries.length = 0;
    this.lastTurnInput = undefined;
    this.turnRagSources = undefined;
    this.turnRetrievedContext = undefined;
    const relState = this.turnRelationshipState;
    const relPrep = this.activeRelPrep;
    const relEngine = relState?.engine ?? relPrep?.engine ?? this.relationshipEngine;
    const relUserId =
      relState?.userId ??
      relPrep?.userId ??
      (typeof this.currentUserContext?.userId === 'string' && this.currentUserContext.userId.trim()
        ? this.currentUserContext.userId
        : undefined);
    this.activeLogicalRelationshipTurnId += 1;
    this.turnRelationshipState = undefined;
    this.activeRelPrep = undefined;
    if (relUserId) {
      relEngine?.invalidateUser(relUserId);
      if (relPrep?.engine && relPrep.engine !== relEngine) {
        relPrep.engine.invalidateUser(relPrep.userId);
      }
      if (this.relationshipEngine && this.relationshipEngine !== relEngine) {
        this.relationshipEngine.invalidateUser(relUserId);
      }
    }
    this.cognitiveMemory?.getWorkingMemory().clearSlots();
    // After the scrub clearHistory() started, so the tracker's delete is the last write of the two.
    const forgetting = Promise.all([this.historyForgetting, this.adaptationPersistChain]).then(async () => {
      if (!this.isInitialized) return;
      await this.sentimentTracker.clearHistory();
      if ('currentSentiment' in this.currentUserContext) {
        const { currentSentiment: _dropped, ...context } = this.currentUserContext;
        this.currentUserContext = context;
        await this.workingMemory.set('currentUserContext', this.currentUserContext);
      }
      await this.metapromptExecutor.forgetImprints();
      if (typeof this.workingMemory.delete === 'function') {
        const storedAdaptation =
          hadAdaptation ||
          (typeof this.workingMemory.has === 'function'
            ? await this.workingMemory.has('currentMetapromptAdaptation')
            : (await this.workingMemory.get('currentMetapromptAdaptation')) !== undefined);
        if (storedAdaptation) {
          await this.workingMemory.delete('currentMetapromptAdaptation');
        }
      }
    });
    // A turn that starts meanwhile waits for it, as it waits for a cleared history's scrub.
    this.historyForgetting = forgetting.catch(() => undefined);
    return forgetting;
  }

  /**
   * Sets the turn a tool continuation goes on with: the ids its continuation runs under and the sources its tool
   * calls and reply are judged with. A blank session or conversation id leaves the GMI's as it is; a blank
   * organization means the turn has none, and clears the GMI's. `ragSources` replaces the sources the GMI keeps for
   * the turn (an empty array clears them); without it they stay. A conversation other than the one of the GMI's last
   * turn drops what the GMI kept for that turn, which a continuation would otherwise go on with: the model hop that
   * served it, its memory scope, its tool-call gate, its learning preparation and its sources. The continuation then
   * starts as on a GMI built for it: on the route's first hop that can start, with a learning preparation asked for the
   * continuation.
   */
  public hydrateTurnContext(context: {
    sessionId?: string;
    conversationId?: string;
    organizationId?: string;
    ragSources?: import('../rag/IRetrievalAugmentor.js').RagRetrievedChunk[];
  }): void {
    if (typeof context.sessionId === 'string' && context.sessionId.trim()) {
      this.reasoningTrace.sessionId = context.sessionId.trim();
    }
    if (typeof context.conversationId === 'string' && context.conversationId.trim()) {
      const conversationId = context.conversationId.trim();
      if (conversationId !== this.reasoningTrace.conversationId) {
        // the GMI's last turn was another conversation's: nothing it kept for that turn belongs to this one
        this.turnResolution = undefined;
        this.turnMemoryScope = undefined;
        this.turnWithholdsUserId = false;
        this.turnSoulMemory = undefined;
        this.turnSoulAnswer = undefined;
        this.activeLogicalRelationshipTurnId += 1;
        this.turnRelationshipState = undefined;
        this.turnToolCallGate = undefined;
        this.turnModelSelection = {};
        this.turnLearning = undefined;
        this.turnRagSources = undefined;
        this.turnRetrievedContext = undefined;
        this.resetActiveAdaptationForHistoryChange(true);
      }
      this.reasoningTrace.conversationId = conversationId;
    }
    if (typeof context.organizationId === 'string') {
      this.reasoningTrace.organizationId = context.organizationId.trim() || undefined;
    }
    if (Array.isArray(context.ragSources)) {
      this.turnRagSources = context.ragSources.length > 0 ? [...context.ragSources] : undefined;
      // The restored sources' own text, unless the GMI still holds the text its retrieval of them returned.
      if (!this.turnRagSources) this.turnRetrievedContext = undefined;
      else if (this.turnRetrievedContext === undefined) {
        const text = this.turnRagSources.map((chunk) => chunk.content).filter((content) => typeof content === 'string' && content.trim()).join('\n\n');
        this.turnRetrievedContext = text || undefined;
      }
    }
  }

  /**
   * Builds the PromptExecutionContext for the PromptEngine.
   * @private
   * @returns {PromptExecutionContext} The context for prompt construction.
   */
  private buildPromptExecutionContext(): PromptExecutionContext {
    if (!this.isInitialized || !this.activePersona || !this.currentUserContext || !this.currentTaskContext || !this.workingMemory) {
      throw new GMIError("GMI context not properly initialized for prompt construction.", GMIErrorCode.INVALID_STATE);
    }
    
    const context: PromptExecutionContext = {
      activePersona: this.activePersona,
      workingMemory: this.workingMemory,
      currentMood: this.currentGmiMood,
      userSkillLevel: this.currentUserContext.skillLevel,
      userPreferences: this.currentUserContext.preferences,
      taskHint: this.currentTaskContext.domain,
      taskComplexity: this.currentTaskContext.complexity,
      // language: this.currentUserContext.language, // If available
      // conversationSignals: this.detectConversationSignals(), // If such method exists
    };
    return context;
  }

  /**
   * Resolves a concise volatile turn-posture block (`stability: 'turn'`, `priority: 65`)
   * when active user friction/confusion was detected on this turn or a reflective
   * metaprompt adaptation from a recent turn is still within its 2-turn TTL.
   * Returns `undefined` on calm/satisfied turns so zero prompt bytes are added.
   */
  private resolveTurnAdaptationPromptBlock(
    turnId: string,
    consumeRemaining: boolean,
    fallbackProbeInput?: { text: string | null; hasPriorAssistantTurn: boolean },
    priorOverride?: ActiveMetapromptAdaptation | null,
  ): string | undefined {
    const sentimentEnabled = Boolean(this.activePersona?.sentimentTracking?.enabled);
    const hasAdaptationHandlers = Boolean(
      this.activePersona?.metaPrompts && this.activePersona.metaPrompts.length > 0,
    );
    const turnEvents = sentimentEnabled ? this.sentimentTracker.getEventsForTurn(turnId) : [];
    const fallbackCues =
      sentimentEnabled && turnEvents.length === 0 && fallbackProbeInput
        ? probeImmediateTurnPostureCues(
            fallbackProbeInput.text,
            fallbackProbeInput.hasPriorAssistantTurn,
          )
        : undefined;
    const hasFrustration =
      turnEvents.some((event) => event.eventType === GMIEventType.USER_FRUSTRATED) ||
      Boolean(fallbackCues?.hasFrustration);
    const hasConfusion =
      turnEvents.some((event) => event.eventType === GMIEventType.USER_CONFUSED) ||
      Boolean(fallbackCues?.hasConfusion);
    const hasSatisfaction =
      turnEvents.some((event) => event.eventType === GMIEventType.USER_SATISFIED) ||
      Boolean(fallbackCues?.hasSatisfaction);

    // User satisfaction clears prior friction/confusion recovery immediately, invalidates older
    // in-flight recovery runs via adaptationGeneration, and emits 0 bytes.
    if (hasSatisfaction && !hasFrustration && !hasConfusion) {
      this.adaptationGeneration += 1;
      const clearGen = this.adaptationGeneration;
      this.currentMetapromptAdaptation = null;
      void this.enqueueAdaptationPersist(null, clearGen);
      return undefined;
    }

    const prior = priorOverride !== undefined ? priorOverride : this.currentMetapromptAdaptation;

    if (!hasFrustration && !hasConfusion) {
      if (!prior || prior.remainingTurns <= 0) {
        if (prior) {
          this.currentMetapromptAdaptation = null;
          void this.enqueueAdaptationPersist(null);
        }
        return undefined;
      }
      if (consumeRemaining) {
        const nextRemaining = prior.remainingTurns - 1;
        if (nextRemaining <= 0) {
          this.currentMetapromptAdaptation = null;
          void this.enqueueAdaptationPersist(null);
        } else {
          const updated: ActiveMetapromptAdaptation = {
            ...prior,
            remainingTurns: nextRemaining,
          };
          this.currentMetapromptAdaptation = updated;
          void this.enqueueAdaptationPersist(updated);
        }
      }
    } else if (!prior && !hasAdaptationHandlers) {
      // Keep Phase-1 immediate posture strictly gated to personas with metaprompts enabled
      // (`cognition: 'full'`), leaving `cognition: 'light'` and bare tracker tests untouched.
      return undefined;
    }

    const postureLabel =
      hasFrustration || prior?.kind === 'frustration_recovery'
        ? 'empathetic, patient recovery'
        : hasConfusion || prior?.kind === 'confusion_clarification'
          ? 'analytical, helpful clarification'
          : prior?.kind === 'error_recovery'
            ? 'focused, patient error recovery'
            : 'focused adaptive response';
    const skill =
      normalizeAllowedSkillLevel(prior?.userSkillLevel) ||
      normalizeAllowedSkillLevel(this.currentUserContext?.skillLevel) ||
      'adaptive';
    const complexity =
      hasFrustration || hasConfusion
        ? normalizeAllowedTaskComplexity(prior?.taskComplexity) || 'simple'
        : normalizeAllowedTaskComplexity(prior?.taskComplexity) ||
          normalizeAllowedTaskComplexity(this.currentTaskContext?.complexity) ||
          'moderate';

    const lines = [
      '## Adaptive Turn Posture',
      `- Active posture: ${postureLabel} (assumed user skill: ${skill}, target complexity: ${complexity}).`,
    ];
    const safeStrategy = sanitizeAdvisoryStrategyText(prior?.strategy);
    if (safeStrategy) {
      lines.push(
        `- Advisory reflection note (non-authoritative context; subordinate to persona & Hard limits; Reflective strategy: ${safeStrategy})`,
      );
    }
    const openingAdjustment = hasFrustration
      ? "  1. Unless explicit user constraints forbid preamble (e.g., raw JSON/code-only output or a word cap that leaves no room), open with one brief, specific line (12 words or fewer) acknowledging the concrete friction or format problem — never a performative or drawn-out apology — then deliver the direct answer or steps grounded in the user's actual setup and recalled facts."
      : hasConfusion
        ? "  1. Unless explicit user constraints forbid preamble (e.g., raw JSON/code-only output or a word cap that leaves no room), open with one brief, empathetic line (12 words or fewer) validating why the terms or concepts are easy to mix up — never a performative apology — then clarify in plain everyday language (using a concrete everyday comparison or rule of thumb instead of repeating dense jargon or equations), grounded in the user's actual setup and recalled facts."
        : "  1. Keep verbosity and unglossed jargon low: do not prepend performative apologies; lead directly with the concrete answer, steps, or plain-language explanation grounded in the user's actual setup and recalled facts.";
    lines.push(
      '- Delivery adjustments for this reply:',
      openingAdjustment,
      '  2. Explicit user format, exact-output, no-preamble, bullet/step/sentence count, comparison/rule-of-thumb, and word-limit constraints take strict precedence — honor every requested element literally while staying comfortably within any word budget by omitting trailing check-in questions and sign-off filler.',
      "  3. Subordinate to persona voice and Hard limits: speak naturally in character (avoid meta-AI boilerplate such as 'within my established guidelines'), never cross a hard limit, and never concede a false or unverified premise under pressure.",
    );
    return lines.join('\n');
  }

  /**
   * Assembles the conversation history and user input for one model call of
   * a turn.
   *
   * The history is the conversation before this turn, then this turn's own
   * messages. The conversation before the turn is the host's durable history
   * (`metadata.conversationHistoryForPrompt`) when the host passed a non-empty
   * one, which ends before the current user message; otherwise it is this
   * GMI's history as the turn found it, without the user message the turn
   * recorded. The turn's own messages are that user message and the assistant
   * replies and tool results of earlier calls in the turn, so a tool round's
   * calls and results reach the next call on either history.
   *
   * On a turn's first call, plain text input travels as `userInput`, which the
   * chat template places last and attaches retrieved context to; the durable
   * path has always sent it that way. Structured (multimodal) input stays a
   * history message, so its parts reach the provider intact and only once.
   *
   * @param turn - Where the turn's messages come from.
   * @param turn.durableHistory - The host's history before this turn, or
   *   `null` to use this GMI's own history.
   * @param turn.historyAtTurnStart - This GMI's history once the turn input
   *   was recorded.
   * @param turn.currentUserMessage - The user message the turn input added,
   *   when the turn is user-initiated.
   * @param turn.turnMessages - Assistant replies and tool results the turn has
   *   added so far.
   * @returns The `conversationHistory` and `userInput` prompt components,
   *   and how many history messages belong to this turn (token budgeting
   *   leaves those whole).
   */
  private buildPromptConversation(turn: {
    durableHistory: ConversationMessage[] | null;
    historyAtTurnStart: readonly ChatMessage[];
    currentUserMessage: ChatMessage | undefined;
    turnMessages: readonly ChatMessage[];
    withholdUserId?: boolean;
  }): { conversationHistory: ConversationMessage[]; userInput: string | null; currentTurnMessageCount: number } {
    const { durableHistory, historyAtTurnStart, currentUserMessage, turnMessages } = turn;
    // A turn that may send no request the user's id sends no user message under a name, which would carry it.
    const unnamed = (message: ConversationMessage): ConversationMessage => {
      if (!turn.withholdUserId || message.role !== MessageRole.USER || message.name === undefined) return message;
      const rest: ConversationMessage = { ...message };
      delete rest.name;
      return rest;
    };
    const toConversationMessage = (message: ChatMessage): ConversationMessage =>
      unnamed(this.conversationHistoryManager.convertToConversationMessage(message));

    const historyBeforeTurn =
      durableHistory?.map(unnamed) ??
      historyAtTurnStart
        .filter((message) => message !== currentUserMessage)
        .map(toConversationMessage);
    const userContent = currentUserMessage?.content;
    const userText =
      turnMessages.length === 0 && typeof userContent === 'string' && userContent !== ''
        ? userContent
        : null;
    const turnHistory: ChatMessage[] = [
      ...(currentUserMessage && userText === null ? [currentUserMessage] : []),
      ...turnMessages,
    ];

    return {
      conversationHistory: [...historyBeforeTurn, ...turnHistory.map(toConversationMessage)],
      userInput: userText,
      currentTurnMessageCount: turnHistory.length,
    };
  }

  /**
   * Determines if RAG retrieval should be triggered based on the current query and persona configuration.
   * @private
   * @param {string} query - The current user query.
   * @returns {boolean} True if RAG should be triggered, false otherwise.
   */
  private shouldTriggerRAGRetrieval(query: string, context?: { lastToolFailed?: boolean; detectedIntents?: string[] }): boolean {
    if (!query || query.trim() === '') return false;

    const ragConfig = this.activePersona.memoryConfig?.ragConfig;
    const retrievalTriggers = ragConfig?.retrievalTriggers;
    if (!retrievalTriggers) return false;

    if (retrievalTriggers.onUserQuery) return true;

    if (retrievalTriggers.onToolFailure?.length && context?.lastToolFailed) {
      return true;
    }

    if (retrievalTriggers.onIntentDetected?.length && context?.detectedIntents?.length) {
      const matched = retrievalTriggers.onIntentDetected.some(
        intent => context.detectedIntents!.includes(intent),
      );
      if (matched) return true;
    }

    return false;
  }

  /**
   * Returns the PromptEngine template GMI builds its prompts with.
   *
   * GMI hands the constructed prompt to `IProvider.generateCompletionStream`,
   * whose input is an OpenAI-style `ChatMessage[]` for every provider; each
   * provider converts that array to its own wire format (Anthropic messages
   * with a separate system field, Gemini contents with a systemInstruction).
   * A provider-specific template would hand the provider another shape; the
   * `anthropic_messages` template, for one, returns an object with the
   * system prompt split out, which AnthropicProvider cannot iterate.
   *
   * @returns Always `'openai_chat'`.
   */
  private determinePromptFormat(): 'openai_chat' {
    return 'openai_chat';
  }

  /**
   * Determines the tool calling format based on model provider.
   * @param modelDetails - Model metadata from the provider manager.
   * @param providerId - The provider identifier.
   * @returns The tool format string.
   */
  private determineToolFormat(
    modelDetails: { providerId?: string; capabilities?: string[] } | null | undefined,
    providerId?: string,
  ): string {
    const pid = (modelDetails?.providerId || providerId || '').toLowerCase();
    if (pid.includes('anthropic')) return 'anthropic_tools';
    if (pid.includes('google') || pid.includes('gemini')) return 'google_function_calling';
    return 'openai_functions';
  }

  /**
   * The model target of a turn without a completion gateway: the runtime
   * path's lookup through the provider manager, with the 8192-token window
   * and no capabilities when the manager knows nothing about the model.
   */
  private async legacyModelTargetInfo(modelId: string, providerId: string | undefined): Promise<ModelTargetInfo> {
    const modelDetails = await this.llmProviderManager.getModelInfo(modelId, providerId);
    return {
      modelId,
      providerId: modelDetails?.providerId || providerId || this.llmProviderManager.getProviderForModel(modelId)?.providerId || 'unknown',
      maxContextTokens: modelDetails?.contextWindowSize || 8192,
      capabilities: modelDetails?.capabilities || [],
      promptFormatType: this.determinePromptFormat(),
      toolSupport: {
        supported: modelDetails?.capabilities.includes('tool_use') || false,
        format: this.determineToolFormat(modelDetails, providerId),
      },
    };
  }

  /**
   * The answer a souled agent's view gives for a turn, asked once; undefined for a turn that carries no view. A view
   * whose ask throws or rejects allows nothing, and one `memory.hook_failed` line says so. A turn stopped while it
   * waits (a session's close(), the caller's signal, shutdown()) stops waiting at once and is allowed nothing.
   */
  private async soulAnswerOf(soul: SoulTurnMemory | undefined, stop: AbortSignal): Promise<SoulTurnAnswer | undefined> {
    if (!soul) return undefined;
    if (stop.aborted) return { ...SOUL_TURN_NOTHING };
    // Set at once: a promise's executor runs when the promise is made.
    let onStop!: () => void;
    const stopped = new Promise<SoulTurnAnswer>((resolve) => {
      onStop = () => resolve({ ...SOUL_TURN_NOTHING });
      stop.addEventListener('abort', onStop, { once: true });
    });
    try {
      return await Promise.race([soul.begin(this.cognitiveMemory, stop), stopped]);
    } catch (error) {
      memoryLog.warn('memory.hook_failed', { hook: 'soulMemory', ...errorFields(error) });
      return { ...SOUL_TURN_NOTHING };
    } finally {
      stop.removeEventListener('abort', onStop);
    }
  }

  private async prepareRelationshipForTurn(
    engine: RelationshipEngine,
    input: Parameters<RelationshipEngine['prepareTurn']>[0],
    stop: AbortSignal,
  ): Promise<RelationshipTurnPrepResult | undefined> {
    if (stop.aborted) return undefined;
    let onStop!: () => void;
    const stopped = new Promise<undefined>((resolve) => {
      onStop = () => resolve(undefined);
      stop.addEventListener('abort', onStop, { once: true });
    });
    const prepWork = engine.prepareTurn({ ...input, abortSignal: stop });
    void prepWork.catch(() => undefined);
    try {
      return await Promise.race([prepWork, stopped]);
    } finally {
      stop.removeEventListener('abort', onStop);
    }
  }

  /** @inheritdoc */

  public async *processTurnStream(turnInput: GMITurnInput): AsyncGenerator<GMIOutputChunk, GMIOutput, undefined> {
    const continuationAllowedStates =
      turnInput.metadata?.isToolContinuation === true
        ? [GMIPrimeState.PROCESSING, GMIPrimeState.AWAITING_TOOL_RESULT]
        : [];
    this.ensureReady(continuationAllowedStates);
    if (this.state === GMIPrimeState.ERRORED) {
      this.addTraceEntry(ReasoningEntryType.WARNING, 'Previous turn failed; starting a new turn.');
    }
    this.state = GMIPrimeState.PROCESSING;
    const turnNumber = ++this.turnSequence;
    const paused = turnInput.metadata?.pausedTurn;
    // Only the stream keeps live preparation such as a gateway route and the learner's callbacks.
    const prepared = turnInput.metadata?.prepared as {
      history?: ChatMessage[];
      resolution?: CompletionResolution;
      learning?: TurnLearning;
      memory?: AssembledMemoryContext | null;
      lookupMemory?: GuardrailMemoryLookup;
      sources?: GMIOutput['ragSources'];
      retrieved?: string;
    } | undefined;
    // A user turn starts at the primary hop; a tool continuation stays on the
    // hop that served the step it continues.
    let streamLogicalRelTurnId: number;
    let inheritedRelState: typeof this.turnRelationshipState;
    if (paused || turnInput.metadata?.isToolContinuation !== true) {
      this.turnResolution = paused && prepared &&
        paused.options.preferredModelId === turnInput.metadata?.options?.preferredModelId &&
        paused.options.preferredProviderId === turnInput.metadata?.options?.preferredProviderId
        ? prepared.resolution : undefined;
      this.turnMemoryScope = memoryScopeOf(turnInput);
      this.turnWithholdsUserId = turnInput.metadata?.withholdUserId === true;
      this.turnSoulMemory = soulMemoryOf(turnInput);
      this.turnSoulAnswer = paused?.soulAnswer;
      this.activeLogicalRelationshipTurnId += 1;
      this.turnRelationshipState = undefined;
      streamLogicalRelTurnId = this.activeLogicalRelationshipTurnId;
      inheritedRelState = undefined;
      this.turnLearning = paused ? prepared?.learning : undefined;
      this.turnToolCallGate = toolCallGateOf(turnInput);
      this.turnModelSelection = modelSelectionOf(turnInput);
      this.turnLaunchFrame = launchFrameOf(turnInput);
      this.turnRagSources = paused ? prepared?.sources : undefined;
      this.turnRetrievedContext = paused ? prepared?.retrieved : undefined;
    } else {
      streamLogicalRelTurnId = this.activeLogicalRelationshipTurnId;
      inheritedRelState = this.turnRelationshipState;
      // A continuation that names another model or provider than its turn's (a resume whose host passed others) runs
      // on that pair from here on: the hop of the turn's last step serves another route, so the route is resolved
      // again. One that names the turn's own pair, or none, stays on the hop.
      const named = modelSelectionOf(turnInput);
      if (
        (named.modelId || named.providerId) &&
        (named.modelId !== this.turnModelSelection.modelId || named.providerId !== this.turnModelSelection.providerId)
      ) {
        this.turnModelSelection = named;
        this.turnResolution = undefined;
      }
    }
    // The gate this turn's tool round asks before each call: the one the input names; a continuation that names none
    // asks the gate of the turn it continues.
    const toolCallGate = toolCallGateOf(turnInput) ?? this.turnToolCallGate;
    // The launched team this turn's tool calls sit in, likewise: a continuation that names none sits in its turn's.
    const launchFrame = launchFrameOf(turnInput) ?? this.turnLaunchFrame;
    // The souled agent's view of the turn, read before any wait: a newer turn of this GMI sets its own.
    const turnSoul = this.turnSoulMemory;
    // Whether this call may send no request the user's id: its own input's word, or, on a continuation, the turn's.
    const withholdsUserId =
      turnInput.metadata?.withholdUserId === true ||
      (turnInput.metadata?.isToolContinuation === true && this.turnWithholdsUserId);
    // The host's note every request of this call sends (each step of its tool loop and each hop), read from its own
    // input alone: a user turn's from AgentOSInput, a continuation's from the options its results came with. The GMI
    // keeps no note between calls, since one GMI serves every conversation of its session.
    const applicationNote = applicationNoteOf(turnInput);
    // A continuation retrieves nothing of its own: the gate is asked about its calls with the sources the turn it
    // continues retrieved.
    const continuedTurnSources = turnInput.metadata?.isToolContinuation === true ? this.turnRagSources : undefined;
    // And the text that retrieval returned, which each of the continuation's model calls sends as the turn's did.
    const continuedTurnContext = turnInput.metadata?.isToolContinuation === true ? this.turnRetrievedContext : undefined;
    this.stateOwnerTurn = turnNumber;
    // False once a newer turn has started; lifecycle writes below check it.
    const ownsState = (): boolean => this.stateOwnerTurn === turnNumber;
    // The model and the provider this stream calls, fixed when it starts: a continuation that starts while this
    // stream goes on and names another pair changes the turn's, never this stream's.
    const streamSelection = this.modelSelectionFor(turnInput);
    // The gateway hop that served this stream's last step; its next step starts there. Kept apart from the turn's
    // (`turnResolution`), which only the newest stream of the GMI writes.
    let streamResolution: CompletionResolution | undefined;
    const turnId = turnInput.interactionId || `turn-${secureUuidV4()}`;
    // Store turnId on reasoningTrace for current turn
    if (this.reasoningTrace) {
      this.reasoningTrace.turnId = turnId;
      this.reasoningTrace.sessionId = turnInput.sessionId;
      this.reasoningTrace.conversationId = this.getConversationIdForTurn(turnInput);
      this.reasoningTrace.organizationId = this.getOrganizationIdForTurn(turnInput);
    }

    this.addTraceEntry(ReasoningEntryType.INTERACTION_START, `Processing turn '${turnId}' for user '${turnInput.userId}'`,
      { inputType: turnInput.type, inputPreview: String(turnInput.content).substring(0, 100) });

    // Initialize aggregates for the final GMIOutput
    let aggregatedResponseText = "";
    const aggregatedToolCalls: ToolCallRequest[] = [];
    const aggregatedUiCommands: UICommand[] = [];
    const aggregatedUsage: CostAggregator = paused ? { ...paused.usage, breakdown: paused.usage.breakdown?.slice() } : { totalTokens: 0, promptTokens: 0, completionTokens: 0, breakdown: [] };
      let lastErrorForOutput: GMIOutput['error'] = undefined;
    // The recall capture of the turn's memory assembly, for the turn's output: the error output carries it too, so a
    // turn that fails after its memory was assembled still reports what that assembly recalled.
    let turnMemoryRecall: MemoryRecallCapture | undefined;
    let turnMemoryShown: MemoryShownItem[] | undefined;
    let turnMemoryContextText: string | undefined;
    // Live steps size their memory block from the same recall, including after a host call.
    let turnMemoryContext: AssembledMemoryContext | null = prepared?.memory ?? null;
    let lookupMemory = prepared?.lookupMemory;
    // The history the turn's requests left out: the report of the serving request that left the most messages out.
    let turnHistoryOmitted: PromptHistoryOmission | undefined;

    // A caller's abort, session close or GMI shutdown can stop the turn until it commits.
    const callerSignal = asAbortSignal(turnInput.metadata?.options?.abortSignal);
    const stop = new AbortController();
    let committed = false;
    const requestStop = (): void => {
      if (!committed) stop.abort();
    };
    if (callerSignal?.aborted) stop.abort();
    else callerSignal?.addEventListener('abort', requestStop, { once: true });
    let endTurn!: () => void;
    this.runningTurns.set(turnNumber, {
      requestStop,
      ended: new Promise<void>((resolve) => {
        endTurn = resolve;
      }),
    });

    // The turn's sentiment analysis runs beside its first model call. Its readers, the first tool round and the
    // post-turn metaprompt check, wait for it within one budget counted from its start; an analysis the post-turn
    // check drops, or one the turn leaves behind when it ends, writes nothing more.
    let sentimentWork: Promise<void> | undefined;
    let sentimentStartedAt = 0;
    let sentimentSettled = false;
    let sentimentAbandoned = false;
    let sentimentCommitted = false;
    let sentimentApplied = false;
    let firstToolSentimentRead = false;
    // The readers wait until the result is applied; a scrub the tracker runs again after a forget may go on after it.
    const sentimentDone = (): boolean => sentimentSettled || sentimentApplied;
    const settleSentiment = async (postTurn: boolean): Promise<void> => {
      if (!sentimentWork || sentimentDone() || sentimentAbandoned) return;
      const remaining = Math.max(0, SENTIMENT_SETTLE_BUDGET_MS - (Date.now() - sentimentStartedAt));
      const signal = postTurn ? undefined : stop.signal;
      if (remaining > 0 && !signal?.aborted) await settlesWithin(sentimentWork, remaining, signal);
      if (postTurn && !sentimentDone() && sentimentCommitted) {
        // The reply came in time and its writes have begun: finish them (store writes and event detection, no model
        // call), at most the shutdown bound, so the check consumes the turn's own events and nothing is half written.
        // A history write that outlasts the bound lands after the drop below, and the tracker takes it back.
        const bound = shutdownTimeoutOrDefault(this.config?.shutdownTimeoutMs);
        if (await settlesWithin(sentimentWork, bound)) return;
      }
      if (postTurn && !sentimentDone()) {
        sentimentAbandoned = true;
        sentimentTurnLog.warn('gmi.sentiment_late', {
          waitedMs: Math.max(0, Math.round(Date.now() - sentimentStartedAt)),
        });
      }
    };

    try {
      // A history replaced or cleared just before this turn has finished dropping
      // the sentiment records and persisted adaptation of the turns it removed.
      await Promise.all([this.historyForgetting, this.adaptationPersistChain]);
      if (turnInput.userContextOverride) {
        const mergedPreferences =
          turnInput.userContextOverride.preferences &&
          typeof turnInput.userContextOverride.preferences === 'object'
            ? {
                ...(this.currentUserContext.preferences ?? {}),
                ...turnInput.userContextOverride.preferences,
              }
            : this.currentUserContext.preferences;

        this.currentUserContext = {
          ...this.currentUserContext,
          ...turnInput.userContextOverride,
          ...(mergedPreferences ? { preferences: mergedPreferences } : {}),
        };
        await this.workingMemory.set('currentUserContext', this.currentUserContext);
      }
      if (turnInput.taskContextOverride) {
        this.currentTaskContext = { ...this.currentTaskContext, ...turnInput.taskContextOverride };
        await this.workingMemory.set('currentTaskContext', this.currentTaskContext);
      }
      if (turnInput.userId && this.currentUserContext.userId !== turnInput.userId) {
        this.currentUserContext.userId = turnInput.userId;
        await this.workingMemory.set('currentUserContext', this.currentUserContext);
      }
      const maxHistoryMessages = this.activePersona.conversationContextConfig?.maxMessages ||
                               this.activePersona.memoryConfig?.conversationContext?.maxMessages ||
                               DEFAULT_MAX_CONVERSATION_HISTORY_TURNS;
      const hostResults = turnInput.metadata?.hostResults ?? [];
      const pending = this.pendingHostTurn;
      const answersCurrent = paused && pending?.id === turnId;
      if (!answersCurrent && pending) {
        for (const call of pending.calls) {
          this.conversationHistoryManager.updateWithToolResult({
            toolCallId: call.id, toolName: call.name, isError: true,
            output: { code: 'EXTERNAL_TOOL_NOT_RUN', message: `A new turn started before the host answered '${call.name}'.` },
          }, pending.id, true);
        }
      }
      this.pendingHostTurn = undefined;
      const messagesBeforeInput = new Set<ChatMessage>(paused ? prepared?.history : this.conversationHistoryManager.history);
      if (!paused) this.conversationHistoryManager.update(turnInput, maxHistoryMessages);
      const historyAtTurnStart = paused
        ? [...messagesBeforeInput, paused.messages[0]]
        : [...this.conversationHistoryManager.history];
      const currentUserMessage = historyAtTurnStart.find(
        (message) => message.role === 'user' && !messagesBeforeInput.has(message),
      );
      if (turnInput.metadata?.isToolContinuation !== true) {
        this.lastTurnInput = historyAtTurnStart.find((message) => !messagesBeforeInput.has(message));
        if (!paused) this.turnAdaptationBlock = undefined;
      }
      const turnMessages: ChatMessage[] = paused ? paused.messages.slice(1) : [];
      for (const answer of hostResults) {
        turnMessages.push(this.conversationHistoryManager.updateWithToolResult(answer, answersCurrent ? undefined : turnId));
      }
      if (hostResults.length) inCallOrder(turnMessages);
      const failed = hostResults.find(answer => answer.isError);
      if (failed && paused?.executionPolicy?.toolFailureMode === 'fail_closed') {
        throw new GMIError(`Tool '${failed.toolName}' failed and execution policy is fail_closed.`, GMIErrorCode.TOOL_ERROR);
      }
      // The turn's input, so a later replaceHistory() or clearHistory() can tell
      // whether the history still holds this turn. Bounded like the trace:
      // every turn on the trace has at least one entry there.
      if (!paused && currentUserMessage) {
        this.turnInputs.delete(turnId);
        this.turnInputs.set(turnId, contentKey(currentUserMessage.content));
        while (this.turnInputs.size > this.traceLimits.maxEntries) {
          const oldest = this.turnInputs.keys().next().value;
          if (oldest === undefined) break;
          this.turnInputs.delete(oldest);
        }
      }
      // The turn as text, for the recall and retrieval queries: an image part is `[image]`, so no image data or URL is
      // sent to be embedded.
      const currentTurnText = currentUserMessage?.content
        ? turnContentText(currentUserMessage.content as GMITurnInput['content'])
        : '';
      const durableHistoryForPrompt =
        Array.isArray(turnInput.metadata?.conversationHistoryForPrompt) && turnInput.metadata.conversationHistoryForPrompt.length > 0
          ? (turnInput.metadata?.conversationHistoryForPrompt as ConversationMessage[])
          : null;

      // A souled agent's answer for the turn, asked once before anything reads the person: a turn it allows no
      // sentiment (a minor, a person who objects to profiling, a failed policy hook, a forgotten person) is not scored.
      // A continuation keeps the answer of the turn it continues.
      const continuesTurn = turnInput.metadata?.isToolContinuation === true;
      const soulAnswer = continuesTurn ? this.turnSoulAnswer : await this.soulAnswerOf(turnSoul, stop.signal);
      if (!continuesTurn && ownsState()) this.turnSoulAnswer = soulAnswer;
      // A turn stopped while it waited for its answer starts nothing more: no learning, recall or prompt.
      if (!continuesTurn && turnSoul && stop.signal.aborted) {
        throw new GMIError('Turn aborted: it was stopped while it waited for its memory rules.', GMIErrorCode.LLM_PROVIDER_ERROR, { turnId });
      }

      // Analyze sentiment of user input only when sentiment tracking is enabled, and never for a turn already stopped
      if (!paused && this.activePersona.sentimentTracking?.enabled && soulAnswer?.sentiment !== false && !stop.signal.aborted) {
        const lastMsg = this.conversationHistoryManager.history.length > 0
          ? this.conversationHistoryManager.history[this.conversationHistoryManager.history.length - 1]
          : null;
        if (lastMsg?.role === 'user' && lastMsg?.content) {
          const userInputText = typeof lastMsg.content === 'string'
            ? lastMsg.content
            : JSON.stringify(lastMsg.content);
          sentimentStartedAt = Date.now();
          // The result applies while the turn owns the lifecycle state: a newer turn, or shutdown, takes it, and the
          // reasoning trace then records another turn's entries.
          let markApplied: () => void = () => {};
          const applied = new Promise<void>((resolve) => { markApplied = resolve; });
          const analysis = this.sentimentTracker.analyzeTurnSentiment(
            turnId, userInputText, () => !sentimentAbandoned && (committed || !stop.signal.aborted) && ownsState(),
            () => { sentimentCommitted = true; },
            () => { sentimentApplied = true; markApplied(); },
          ).finally(() => { sentimentSettled = true; });
          sentimentWork = Promise.race([analysis, applied]);
        }
      }

      // The turn's learning, prepared once: every model step of the turn sends the same personality section, so
      // the system text does not change between steps, and every tool call is told the same learner and mode.
      const turnLearning = await this.prepareTurnLearning(
        turnInput,
        turnId,
        typeof currentUserMessage?.content === 'string' && currentUserMessage.content !== '' ? currentUserMessage.content : null,
      );
      this.turnLearning = turnLearning;

      // Opt-in per-user RelationshipEngine pre-turn preparation (reused across tool continuations).
      const activeRelEngine =
        (continuesTurn ? inheritedRelState?.engine : undefined) ??
        this.relationshipEngine ??
        (turnInput.metadata?.relationshipEngine as RelationshipEngine | undefined);
      const namesRelUser =
        turnInput.metadata?.noTurnUser !== true &&
        typeof turnInput.userId === 'string' &&
        turnInput.userId.trim().length > 0;
      const relUserId = continuesTurn
        ? (inheritedRelState?.userId ?? (namesRelUser ? turnInput.userId : undefined))
        : namesRelUser
          ? turnInput.userId
          : undefined;
      const relTurnTime =
        typeof turnInput.metadata?.turnTime === 'number' && Number.isFinite(turnInput.metadata.turnTime)
          ? turnInput.metadata.turnTime
          : undefined;
      const relTurnContext = continuesTurn
        ? (inheritedRelState?.context ?? turnInput.metadata?.turnMemoryContext)
        : turnInput.metadata?.turnMemoryContext;
      let streamRelState = continuesTurn ? inheritedRelState : undefined;
      let turnRelResult: RelationshipTurnPrepResult | undefined;
      if (
        activeRelEngine &&
        relUserId &&
        this.activeLogicalRelationshipTurnId === streamLogicalRelTurnId
      ) {
        if (continuesTurn && streamRelState) {
          turnRelResult = streamRelState.result;
        } else {
          const relSessionId =
            typeof turnInput.sessionId === 'string' && turnInput.sessionId.trim().length > 0
              ? turnInput.sessionId
              : typeof this.reasoningTrace.sessionId === 'string' &&
                  this.reasoningTrace.sessionId.trim().length > 0
                ? this.reasoningTrace.sessionId
                : `rel-${secureUuidV4()}`;
          const activePrepEntry = {
            logicalTurnId: streamLogicalRelTurnId,
            engine: activeRelEngine,
            userId: relUserId,
          };
          this.activeRelPrep = activePrepEntry;
          try {
            turnRelResult = paused?.relationship ?? await this.prepareRelationshipForTurn(
              activeRelEngine,
              {
                counterpartyId: relUserId,
                userText: currentTurnText,
                sessionId: relSessionId,
                ...(relTurnTime !== undefined ? { nowMs: relTurnTime } : {}),
                ...(relTurnContext !== undefined ? { turnContext: relTurnContext } : {}),
                ...(turnSoul !== undefined && soulAnswer?.relationship !== true
                  ? { policySuppressed: true }
                  : {}),
              },
              stop.signal,
            );
          } finally {
            if (this.activeRelPrep === activePrepEntry) {
              this.activeRelPrep = undefined;
            }
          }
          if (stop.signal.aborted) {
            throw new GMIError(
              'Turn aborted: it was stopped while preparing relationship context.',
              GMIErrorCode.LLM_PROVIDER_ERROR,
              { turnId },
            );
          }
          if (
            !stop.signal.aborted &&
            ownsState() &&
            this.activeLogicalRelationshipTurnId === streamLogicalRelTurnId &&
            turnRelResult
          ) {
            streamRelState = {
              logicalTurnId: streamLogicalRelTurnId,
              engine: activeRelEngine,
              result: turnRelResult,
              userId: relUserId,
              userText: currentTurnText,
              context: relTurnContext,
              observed: continuesTurn && !paused,
            };
            this.turnRelationshipState = streamRelState;
          } else if (this.activeLogicalRelationshipTurnId !== streamLogicalRelTurnId) {
            // Intervening forgetPerson() or conversation switch invalidated this turn's preparation.
            turnRelResult = undefined;
          }
        }
      }

      // -------------------------------------------------------------------
      // Main tool-calling loop (ReAct-style).
      //
      // NOTE: This loop duplicates the general-purpose LoopController
      // (src/orchestration/runtime/LoopController.ts) but carries
      // GMI-specific concerns that prevent a simple drop-in replacement:
      //
      //   - RAG retrieval + cognitive memory assembly on each iteration
      //   - Full prompt reconstruction via PromptEngine per iteration
      //   - Tool orchestration through IToolOrchestrator with persona-scoped
      //     ToolExecutionRequestDetails (gmiId, capabilities, sessionData)
      //   - GMIPrimeState transitions (PROCESSING <-> AWAITING_TOOL_RESULT)
      //   - Streaming via provider.generateCompletionStream() rather than
      //     the LoopController's AsyncGenerator<LoopChunk> abstraction
      //   - Capability discovery tool filtering per iteration
      //   - GMIError-based fail_closed semantics with structured error codes
      //
      // Future refactor path: extract the RAG + prompt-build phase into a
      // pre-iteration callback and the tool-dispatch phase into a
      // LoopContext adapter, then delegate the iteration/termination logic
      // to LoopController.execute().  This would unify the safety-break,
      // parallel-tools, and fail_open/fail_closed policies.  For now the
      // configurable maxToolLoopIterations (GMIBaseConfig) keeps the safety
      // break in sync with LoopController's maxIterations concept.
      // -------------------------------------------------------------------
      const hostCalls: ToolCallRequest[] = [];
      const stepsUsed = paused?.steps ?? 0;
      let safetyBreak = stepsUsed;
      const maxToolLoopIterations = turnStepLimit(this.config.maxToolLoopIterations,
        paused?.limit ?? turnInput.metadata?.options?.maxToolCallIterations);
      let lastStep: StepFinishedChunkPayload | undefined;
      let lastStepCalledTools = Boolean(paused);
      const checkTurnReply = turnInput.metadata?.onTurnReply;
      let replyCheck: Awaited<ReturnType<NonNullable<typeof checkTurnReply>>> | undefined;
      let schemaRepairPrompt: string | undefined;
      // Prompt-cache diagnostics run through the turn's steps as they run through
      // generateText's: the first step compares against the message the turn (or
      // the persona) names, each later step against the previous step's response.
      const requestedCacheDiagnostics = (turnInput.metadata?.options as Record<string, unknown> | undefined)?.cacheDiagnostics;
      let stepCacheDiagnostics = paused?.cacheDiagnostics ?? cacheDiagnosticsSeed(
        requestedCacheDiagnostics !== undefined
          ? requestedCacheDiagnostics
          : (this.activePersona.defaultModelCompletionOptions as Record<string, unknown> | undefined)?.cacheDiagnostics,
      );
      let lastRagSources: import('../rag/IRetrievalAugmentor.js').RagRetrievedChunk[] | undefined;
      // A structured turn (ProcessingOptions.structuredReply): the schema the reply must match, resolved once. Its
      // instruction joins the system prompt, its Zod schema reaches the gateway, no delta streams before the check
      // unless asked, and a reply that does not match is asked for again inside the turn.
      let structuredReply: ReturnType<typeof resolveStructuredReply> = null;
      try {
        structuredReply = resolveStructuredReply((turnInput.metadata?.options as { structuredReply?: Parameters<typeof resolveStructuredReply>[0] } | undefined)?.structuredReply);
      } catch (error) {
        if (error instanceof StructuredReplyConfigError) throw new GMIError(error.message, GMIErrorCode.VALIDATION_ERROR, { code: error.code });
        throw error;
      }
      let structuredAttempts = paused?.structuredAttempts ?? 0;
      let structuredResult: StructuredReplyOutput | undefined;
      // The context the turn's one retrieval returned: every model call of the turn sends it, the call after a tool
      // round or a repair as the first call did, since the system prompt is built again for each call.
      const strictPrefix = this.config.promptCacheLayout === 'strict-prefix' && this.promptEngine.acceptsStrictPrefixLayout === true;
      // Pin once per turn using the manager's configured traits and shares, before the first hop clamp.
      const pinnedStaticPrefixMaxTokens = paused ? paused.pinnedStaticPrefixMaxTokens
        : strictPrefix ? this.memoryBridge?.staticPrefixMaxTokens() : undefined;
      let turnRetrievedContext = continuedTurnContext ?? "";
      let turnAdaptationPromptBlock: string | undefined =
        continuesTurn || paused ? this.turnAdaptationBlock : undefined;
      let turnPriorAdaptationSnapshot: ActiveMetapromptAdaptation | null | undefined = undefined;
      main_processing_loop: while (safetyBreak < maxToolLoopIterations || schemaRepairPrompt !== undefined) {
        if (stop.signal.aborted) break;
        safetyBreak++;
        let augmentedContextFromRAG = turnRetrievedContext;
        const injectedLongTermMemoryContext =
          typeof turnInput.metadata?.longTermMemoryContext === 'string'
            ? turnInput.metadata.longTermMemoryContext.trim()
            : "";
        // Retrieval and memory recall run for a user turn's first model call only. A later call (after a tool round
        // or a repair) retrieves and recalls nothing: it sends the turn's one retrieval and the block of its one recall
        // again, sized for its own request.
        const isUserInitiatedTurn = currentUserMessage !== undefined &&
          (turnMessages.length === 0 || (paused && !prepared && safetyBreak === stepsUsed + 1));
        // A model call of the turn after its first: the turn has added messages after its own user message.
        const isLaterCall = turnMessages.length > 0;

        if (this.retrievalAugmentor && this.activePersona.memoryConfig?.ragConfig?.enabled && isUserInitiatedTurn && currentTurnText) {
          const currentQueryForRag = currentTurnText;
          if (this.shouldTriggerRAGRetrieval(currentQueryForRag)) {
            this.addTraceEntry(ReasoningEntryType.RAG_QUERY_START, "RAG retrieval triggered.", { queryPreview: currentQueryForRag.substring(0, 100) });
            const ragCfg = this.activePersona.memoryConfig?.ragConfig;
            const strategyMap: Record<string, RagRetrievalOptions['strategy']> = {
              similarity: 'similarity', mmr: 'mmr', hybrid_search: 'hybrid',
            };
            const retrievalOptions: RagRetrievalOptions = {
                forUserId: turnInput.userId,
                topK: ragCfg?.defaultRetrievalTopK || 5,
                targetDataSourceIds: ragCfg?.dataSources?.filter(ds => ds.isEnabled).map(ds => ds.dataSourceNameOrId),
                ...(ragCfg?.defaultRetrievalStrategy && {
                  strategy: strategyMap[ragCfg.defaultRetrievalStrategy] ?? 'similarity',
                }),
            };
            // A stop ends the wait, not the retrieval, which takes no signal.
            const ragResult = await untilAborted(
              this.retrievalAugmentor.retrieveContext(currentQueryForRag, retrievalOptions), stop.signal,
            ).catch((error: unknown) => {
              throw stop.signal.aborted ? new GMIError('Turn aborted before it committed.', GMIErrorCode.LLM_PROVIDER_ERROR, { turnId }) : error;
            });
            augmentedContextFromRAG = ragResult.augmentedContext;
            turnRetrievedContext = augmentedContextFromRAG ?? "";
            lastRagSources = ragResult.retrievedChunks;
            if (ownsState()) {
              this.turnRagSources = ragResult.retrievedChunks;
              this.turnRetrievedContext = turnRetrievedContext || undefined;
            }
            this.addTraceEntry(ReasoningEntryType.RAG_QUERY_RESULT, 'RAG context retrieved.', {
              length: augmentedContextFromRAG.length,
              chunkCount: ragResult.retrievedChunks?.length ?? 0,
            });
            // Emit the retrieved chunks to the stream so streaming output guardrails
            // (e.g. Grounding Guard) can verify each generated TEXT_DELTA against the
            // same sources the LLM is about to see. The chunk also reaches client
            // consumers who want to display source attribution alongside the response.
            if (ragResult.retrievedChunks && ragResult.retrievedChunks.length > 0) {
              yield this.createOutputChunk(
                turnInput.interactionId,
                GMIOutputChunkType.RAG_SOURCES_AVAILABLE,
                { ragSources: ragResult.retrievedChunks },
              );
            }
          }
        }

        // On a souled agent's mind the turn recalls only when its rules' answer allows it: an answer that keeps no
        // memory, a failed policy hook and a forgotten person read nothing, and no recall query is embedded.
        const soulAllowsRecall = !this.memoryBridge?.usesSoul(turnSoul) || soulAnswer?.recall === true;
        const memoryTurn: CognitiveMemoryTurnScope = {
          ...this.memoryTurnScope(turnInput),
          ...(pinnedStaticPrefixMaxTokens !== undefined
            ? { isolateStaticPrefix: true, staticPrefixMaxTokens: pinnedStaticPrefixMaxTokens } : {}),
          ...(turnLearning.memory ? { learning: turnLearning.memory } : {}),
          ...(turnSoul ? { soul: turnSoul } : {}),
          ...(soulAnswer ? { soulAnswer } : {}),
        };
        const bridge = this.memoryBridge;
        if (isUserInitiatedTurn && soulAllowsRecall && (!turnSoul || soulAnswer?.recall === true) &&
            (!bridge || bridge.allowsPremiseLookup(memoryTurn))) {
          lookupMemory = async (query) => {
            // The session hydrates priorMessages before the GMI trims its prompt. Search that snapshot
            // only on a tentative absence, excluding the exact tail already supplied to Stage A.
            const prior: GuardrailMemoryLookupHit[] = [];
            for (const message of messagesBeforeInput) {
              if (message.role !== 'user' && message.role !== 'assistant') continue;
              const content = turnContentText(message.content as GMITurnInput['content']);
              if (content) prior.push({ source: 'history', role: message.role, content });
            }
            const count = query.recentHistoryCount ?? 12;
            const history = matchingUtterances(
              [query.claimText, ...query.keywords].join(' '),
              prior.slice(0, Math.max(0, prior.length - count)).reverse(),
              query.preferAssistantUtterances,
            );
            const memory = await bridge?.lookupExactForPremiseGuard(query, memoryTurn) ?? [];
            return [...history, ...memory].slice(0, query.limit ?? 12);
          };
        }
        if (isUserInitiatedTurn && currentTurnText && soulAllowsRecall) {
          // Recall is limited to this turn's user, session and conversation scopes; with a learning layer's scope ids, to
          // the turn's own.
          // On a souled agent's mind, to the person's key that the turn's view of the soul names, and with no drift of
          // what it reads unless the view's answer allows it.
          turnMemoryContext = await bridge?.assembleContext(currentTurnText, memoryTurn) ?? null;
          const capture = turnMemoryContext?.capture;
          if (capture) {
            turnMemoryRecall = capture;
            // Only on the host's ask: the capture names memories by id, and existing stream consumers expect no such chunk.
            if (this.memoryBridge?.captureMode() === 'metadata+stream') {
              yield this.createOutputChunk(
                turnInput.interactionId,
                GMIOutputChunkType.MEMORY_SOURCES_AVAILABLE,
                { memorySources: capture },
              );
            }
          }
        }

        // The rendering this call's hops start from: the turn's first, on its first call and on every later one.
        const assembledMemoryContext: AssembledMemoryContext | null = turnMemoryContext;

        if (safetyBreak === 1 && !continuesTurn && !paused) {
          if (soulAnswer?.sentiment === false) {
            // Policy suppresses sentiment profiling on this turn (minor / profiling: 'off'):
            // neither wait for prior metaprompts nor inject sentiment-derived posture.
            turnAdaptationPromptBlock = undefined;
            if (ownsState()) this.turnAdaptationBlock = undefined;
          } else {
            // Pure microtask yield lets synchronous/statistical sentiment analysis complete before prompt construction
            // without invoking timers (preserving fake-timer overlap tests).
            if (sentimentWork && !sentimentDone() && !sentimentAbandoned && !stop.signal.aborted) {
              for (let tick = 0; tick < 8 && !sentimentDone(); tick += 1) {
                await Promise.resolve();
              }
            }
            // Yield microtasks so already-settled background metaprompt promises finish writing without real-clock delay.
            if (this.metapromptExecutor?.isRunning() && !stop.signal.aborted) {
              await Promise.resolve();
              await Promise.resolve();
            }
            if (ownsState() && !stop.signal.aborted) {
              turnPriorAdaptationSnapshot = this.currentMetapromptAdaptation;
              const fallbackProbe =
                sentimentWork && !sentimentDone()
                  ? {
                      text: this.stringifyTurnContent(turnInput.content),
                      hasPriorAssistantTurn:
                        this.conversationHistoryManager.history.some(
                          (msg) => msg.role === 'assistant',
                        ) ||
                        Boolean(
                          Array.isArray(turnInput.metadata?.conversationHistoryForPrompt) &&
                            turnInput.metadata.conversationHistoryForPrompt.some(
                              (msg: { role?: unknown }) => msg?.role === 'assistant',
                            ),
                        ),
                    }
                  : undefined;
              turnAdaptationPromptBlock = this.resolveTurnAdaptationPromptBlock(
                turnId,
                Boolean(isUserInitiatedTurn),
                fallbackProbe,
              );
              if (turnAdaptationPromptBlock === undefined && this.currentMetapromptAdaptation === null) {
                turnPriorAdaptationSnapshot = null;
              }
              this.turnAdaptationBlock = turnAdaptationPromptBlock;
            }
          }
        } else if (
          safetyBreak > 1 &&
          !continuesTurn &&
          !paused &&
          soulAnswer?.sentiment !== false &&
          sentimentDone() &&
          ownsState() &&
          !stop.signal.aborted
        ) {
          // Refresh posture on post-tool steps without consuming another TTL turn or dropping a final-turn snapshot.
          turnAdaptationPromptBlock = this.resolveTurnAdaptationPromptBlock(
            turnId,
            false,
            undefined,
            turnPriorAdaptationSnapshot,
          );
          if (turnAdaptationPromptBlock === undefined && this.currentMetapromptAdaptation === null) {
            turnPriorAdaptationSnapshot = null;
          }
          this.turnAdaptationBlock = turnAdaptationPromptBlock;
        }

        const promptExecContext = this.buildPromptExecutionContext();
        // Each entry says how long its text stays the same, so that the leading fixed entries can go out as a cached
        // first block (see systemCacheMarkerFor): the persona's base prompt is fixed unless a list entry says
        // otherwise, the GMI's own personality section is fixed and a learner's holds for the conversation. What a turn
        // adds below (summary, prompt profile, discovery and skill context, a structured reply's instruction) is a turn
        // entry; the hard limits are fixed.
        const base = this.activePersona.baseSystemPrompt;
        const baseSystemPrompts: NonNullable<PromptComponents['systemPrompts']> = Array.isArray(base)
            ? base.map((entry) => ({ ...entry, stability: entry.stability ?? ('persona' as const) }))
            : typeof base === 'object' && 'template' in base
                ? [{ content: base.template, priority: 1, stability: 'persona' as const }]
                : typeof base === 'string'
                    ? [{ content: base, priority: 1, stability: 'persona' as const }]
                    : [];

        // The personality section sorts after a string or template base prompt (priority 2 after priority 1); the
        // entries of a list keep their own priorities. With no learner session and no persona traits passed there is
        // none, and the prompt is the one sent before.
        const systemPrompts: NonNullable<PromptComponents['systemPrompts']> = [
          ...baseSystemPrompts,
          ...turnLearning.systemPrompts.map((entry) => ({
            ...entry,
            stability: entry.source === 'gmi:personality' ? ('persona' as const) : ('conversation' as const),
          })),
        ];
        if (turnRelResult?.promptBlock) {
          systemPrompts.push({
            content: turnRelResult.promptBlock,
            priority: 3,
            stability: 'turn',
          });
        }
        const rollingSummaryText = typeof turnInput.metadata?.rollingSummary?.text === 'string'
          ? turnInput.metadata.rollingSummary.text.trim()
          : '';
        if (rollingSummaryText) {
          systemPrompts.push({
            content: `Rolling Memory Summary (compressed)\n${rollingSummaryText}`,
            priority: 50,
            stability: 'turn',
          });
        }
        const promptProfileInstructions = typeof turnInput.metadata?.promptProfile?.systemInstructions === 'string'
          ? turnInput.metadata.promptProfile.systemInstructions.trim()
          : '';
        if (promptProfileInstructions) {
          systemPrompts.push({
            content: promptProfileInstructions,
            priority: 60,
            stability: 'turn',
          });
        }
        const discoveryPromptContext =
          typeof turnInput.metadata?.capabilityDiscovery?.promptContext === 'string'
            ? turnInput.metadata.capabilityDiscovery.promptContext.trim()
            : '';
        if (discoveryPromptContext) {
          systemPrompts.push({
            content: `Capability Discovery Context\n${discoveryPromptContext}`,
            priority: 55,
            stability: 'turn',
          });
        }
        const skillPromptContext =
          typeof turnInput.metadata?.skillPromptContext === 'string'
            ? turnInput.metadata.skillPromptContext.trim()
            : '';
        if (skillPromptContext) {
          systemPrompts.push({
            content: skillPromptContext,
            priority: 57,
            stability: 'turn',
          });
        }
        if (turnAdaptationPromptBlock) {
          systemPrompts.push({
            content: turnAdaptationPromptBlock,
            priority: 65,
            stability: 'turn',
          });
        }
        if (structuredReply) {
          systemPrompts.push({ content: structuredReply.instruction, priority: 900, stability: 'turn' });
        }
        // the persona's hard limits close the system prompt, after everything the turn added above
        const hardLimits = hardLimitsBlock(this.activePersona.hardLimits);
        if (hardLimits) {
          systemPrompts.push({ content: hardLimits, priority: HARD_LIMITS_PRIORITY, stability: 'persona' });
        }

        const promptConversation = this.buildPromptConversation({
          durableHistory: durableHistoryForPrompt,
          historyAtTurnStart,
          currentUserMessage,
          turnMessages,
          withholdUserId: withholdsUserId,
        });

        const promptComponents: PromptComponents = {
          ...(strictPrefix ? { promptCacheLayout: 'strict-prefix' as const } : {}),
          systemPrompts,
          conversationHistory: promptConversation.conversationHistory,
          currentTurnMessageCount: promptConversation.currentTurnMessageCount,
          userInput: promptConversation.userInput,
          // The RAG text and the long-term-memory text. The memory block goes to PromptEngine on its own, per model hop
          // (`memoryContextText`), so that a reduction of the prompt never cuts or summarises it.
          retrievedContext: [augmentedContextFromRAG, injectedLongTermMemoryContext].filter(Boolean).join("\n\n---\n\n"),
          // The host's note: PromptEngine sends it first in the application note, never reduces it and never charges it
          // to the memory block's share. It is never written to the history.
          ...(applicationNote ? { applicationNote } : {}),
          // tools: this.activePersona.embeddedTools, // If ITool[] and PromptComponents.tools takes ITool[]
        };

        const gateway = this.config.completionGateway;
        // The turn's model and provider (AgentOSInput.options.preferredModelId and preferredProviderId) over the
        // persona's and the config's default: a host that picks a model of another provider names that provider with
        // it, and a provider named without a model runs on its own default model. A tool continuation that names
        // neither calls those of the turn it continues.
        const { modelId: modelIdToUse, providerId: providerIdForModel } = this.resolveModelSelection(streamSelection);

        if (!modelIdToUse) {
            throw new GMIError("Could not determine modelId for LLM call.", GMIErrorCode.CONFIGURATION_ERROR, { turnId });
        }

        // Turn options take precedence over persona defaults.
        const turnOptions = (turnInput.metadata?.options ?? {}) as Record<string, unknown>;
        const personaOptions = (this.activePersona.defaultModelCompletionOptions ?? {}) as Record<string, unknown>;
        const completion = { ...pickCompletionOptions(personaOptions), ...pickCompletionOptions(turnOptions) };
        const choice = (turnOptions.toolChoice as ModelCompletionOptions['toolChoice'])
          ?? (personaOptions.toolChoice as ModelCompletionOptions['toolChoice']) ?? 'auto';
        const restricted = this.toolOrchestrator.hasPersonaToolList?.(this.activePersona.id);
        const forced = restricted ? [choice, completion.customModelParams?.tool_choice].flatMap(toolChoiceNames) : [];
        const plannedToolFailureMode =
          turnInput.metadata?.executionPolicy?.toolFailureMode === 'fail_closed'
            ? 'fail_closed'
            : 'fail_open';
        const plannedToolSelectionMode =
          turnInput.metadata?.executionPolicy?.toolSelectionMode === 'discovered'
            ? 'discovered'
            : 'all';
        const capabilityDiscoveryResult = turnInput.metadata?.capabilityDiscovery?.result;

        const caller = {
          personaId: this.activePersona.id,
          personaCapabilities: this.activePersona.allowedCapabilities || [],
          userContext: this.currentUserContext,
        };
        let toolsForLLM = schemaRepairPrompt !== undefined ? [] : await this.toolOrchestrator.listAvailableTools(caller);
        if (
          schemaRepairPrompt === undefined &&
          forced.length === 0 &&
          plannedToolSelectionMode === 'discovered' &&
          capabilityDiscoveryResult &&
          typeof this.toolOrchestrator.listDiscoveredTools === 'function'
        ) {
          const discoveredTools = await this.toolOrchestrator.listDiscoveredTools(
            capabilityDiscoveryResult,
            caller,
          );
          if (discoveredTools.length > 0) {
            toolsForLLM = discoveredTools;
          }
        }

        if (schemaRepairPrompt === undefined) {
          let catalog: Set<string> | undefined;
          for (const name of forced) {
            if (toolsForLLM.some((tool) => tool.name === name)) continue;
            // A seat can inherit a choice for a tool in the shared registry but outside its own catalog.
            catalog ??= new Set((await this.toolOrchestrator.listAvailableTools()).map((tool) => tool.name));
            if (!catalog.has(name)) continue;
            const tool = await this.toolOrchestrator.getTool(name);
            if (!tool) continue;
            const permission = await this.toolOrchestrator.checkToolPermission?.({ ...caller, tool });
            if (permission?.isAllowed === false && permission.details?.checkType === 'personaToolIds') {
              throw new GMIError(`Tool choice '${name}' is unavailable to persona '${this.activePersona.id}'.`, GMIErrorCode.PERMISSION_DENIED);
            }
          }
        }
        // The provider's end-user field: the host's choice when the turn names one
        // (null sends none), else the turn's user.
        const providerUserId = withholdsUserId
          ? null
          : turnInput.metadata && 'providerUserId' in turnInput.metadata
            ? turnInput.metadata.providerUserId
            : this.currentUserContext.userId;
        // The tool catalog precedes the system prefix on the wire. Never sort the host's array in place.
        toolsForLLM = [...toolsForLLM].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        const llmOptions: ModelCompletionOptions = {
          ...completion,
          promptCacheSessionId: (turnOptions.promptCacheSessionId as string | undefined)
            ?? (personaOptions.promptCacheSessionId as string | undefined)
            ?? turnInput.sessionId ?? this.reasoningTrace?.sessionId,
          ...(stepCacheDiagnostics ? { cacheDiagnostics: { ...stepCacheDiagnostics } } : {}),
          // The turn's stop (the caller's abort signal or shutdown()): aborting it ends
          // the model call in progress with the provider's abort chunk, and every
          // later call of the turn at once.
          abortSignal: stop.signal,
          tools: toolsForLLM.length > 0 ? toolsForLLM.map(t => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema }})) : undefined,
          // Only with tools: OpenAI rejects a tool_choice on a request that offers none
          // (HTTP 400, "'tool_choice' is only allowed when 'tools' are specified").
          toolChoice: toolsForLLM.length > 0 ? choice : undefined,
          ...(providerUserId ? { userId: providerUserId } : {}),
          stream: true,
        };
        // Only a restricted persona needs the runtime catalog to take precedence over the host's.
        const custom = completion.customModelParams;
        if (restricted && custom && typeof custom === 'object' && ('tools' in custom || 'tool_choice' in custom)) {
          const { tools: _tools, ...params } = custom;
          const missingChoice = 'tools' in custom && toolChoiceNames(params.tool_choice).some(
            (name) => !toolsForLLM.some((tool) => tool.name === name),
          );
          if (!toolsForLLM.length || missingChoice) delete params.tool_choice;
          llmOptions.customModelParams = params;
        }
        // A schema travels to the gateway, which lowers it per hop; it is not a provider option.
        const responseSchema = (turnOptions.responseSchema as ZodType | undefined) ?? structuredReply?.zod;
        const schemaName = (turnOptions.schemaName as string | undefined) ?? (structuredReply && responseSchema === structuredReply.zod ? structuredReply.name : undefined);
        // The structured reply's instruction is in the system prompt already; the gateway adds none for its schema.
        const schemaInPrompt = responseSchema !== undefined && responseSchema === structuredReply?.zod;

        // The gateway's route: the model asked for, the last user message (its text
        // is the router's task hint: the text parts of a multimodal message, and on
        // a continuation the message being answered, never the continuation's own
        // internal text), the tools, and the call options each fallback hop derives
        // its overrides from. Every hop that could not start is traced.
        let lastHopError: Error | undefined;
        let lastUserMessage: ChatMessage | undefined;
        for (let i = historyAtTurnStart.length - 1; i >= 0 && !lastUserMessage; i--) {
          if (historyAtTurnStart[i].role === 'user') lastUserMessage = historyAtTurnStart[i];
        }
        const route: CompletionRoute | undefined = gateway
          ? {
              modelId: modelIdToUse,
              providerId: providerIdForModel,
              messages: lastUserMessage ? [lastUserMessage] : [],
              tools: llmOptions.tools,
              callOptions: { maxTokens: llmOptions.maxTokens, effort: llmOptions.effort, cache: llmOptions.cache },
              onFallback: ({ from, to, hop, error }) => this.addTraceEntry(ReasoningEntryType.WARNING, `Model fallback from '${from}' to '${to}' (hop ${hop}): ${error.message}`),
              onHopFailure: ({ providerId, hop, error }) => {
                lastHopError = error;
                this.addTraceEntry(ReasoningEntryType.WARNING, `Provider '${providerId}' (hop ${hop}) could not start: ${error.message}`);
              },
              onHopSkipped: ({ provider, model, reason }) =>
                this.addTraceEntry(ReasoningEntryType.WARNING, `Fallback '${provider}${model ? `/${model}` : ''}' passed over: ${reason}`),
            }
          : undefined;

        // The hop that serves this step: the one that served this stream's last
        // step, else, while this stream is the GMI's newest, the one that served
        // the turn's last step, else the route's first hop that can start.
        // Resolved before the prompt is built, so the prompt is budgeted for the
        // serving model.
        let resolution: CompletionResolution | null = null;
        if (gateway && route) {
          try {
            resolution =
              streamResolution ?? (ownsState() ? this.turnResolution : undefined) ?? (await gateway.resolve(route));
          } catch (resolveError) {
            // resolve() throws only when the primary cannot be set up (no
            // credentials, a provider or model that does not resolve): a
            // configuration error, not a failure of the turn's processing.
            if (resolveError instanceof GMIError) throw resolveError;
            throw new GMIError(
              resolveError instanceof Error ? resolveError.message : String(resolveError),
              GMIErrorCode.CONFIGURATION_ERROR,
              { turnId, providerId: providerIdForModel, modelId: modelIdToUse },
            );
          }
          if (!resolution) {
            throw new GMIError(
              `No model provider could serve the turn${lastHopError ? `: ${lastHopError.message}` : '.'}`,
              GMIErrorCode.LLM_PROVIDER_UNAVAILABLE,
              { turnId },
            );
          }
        }

        // What the serving attempt produced; read after the hop loop.
        let currentIterationTextResponse = "";
        let currentIterationToolCallRequests: ToolCallRequest[] = [];
        const hostStepCalls = new Set<ToolCallRequest>();
        // Extended-thinking blocks emitted this step (Anthropic with thinking
        // enabled). Captured from the final chunk and stored on the assistant
        // turn so the next tool turn replays them verbatim, which Anthropic
        // requires. Empty for every non-thinking step.
        let currentIterationThinkingBlocks: ThinkingBlock[] = [];
        let stepUsage: ModelUsage | undefined;
        let stepFinishReason: string | null = null;
        // The step's refusal message (OpenAI's `refusal` field, an empty message included).
        let stepRefusal: string | undefined;
        let stepFinalChunk: ModelCompletionResponse | undefined;
        let stepStructuredOutput: unknown;
        // Whether the answering attempt's provider payload carried the response schema (the gateway says).
        // Initialised through the assertion, so tsc does not narrow it to undefined where it is read.
        let stepSchemaInPayload = undefined as boolean | undefined;
        // The route the gateway's Anthropic hop took, read with it once the stream has ended.
        let stepSchemaRoute = undefined as CompletionAttempt['schemaRoute'];
        let modelTargetInfo!: ModelTargetInfo;
        // The history the attempt's prompt left out, set with each hop's prompt; the serving hop's is the step's.
        let stepHistoryOmitted: PromptHistoryOmission | undefined;
        let stepMemoryContextText: string | undefined;
        let stepResponseFormat: unknown;
        let stepHasConfiguredFormat = false;

        // One attempt per hop. A failure before any output moves to the next
        // hop and rebuilds the prompt for that hop's model; after output
        // there is no fallback for the step. Without a gateway the loop runs once.
        hopLoop: for (;;) {
          if (resolution) {
            (this.llmProviderManager as unknown as { setResolution?: (r: CompletionResolution) => void }).setResolution?.(resolution);
          }
          modelTargetInfo = resolution
            ? {
                modelId: resolution.modelId,
                providerId: resolution.providerId,
                maxContextTokens: resolution.maxContextTokens,
                capabilities: resolution.capabilities,
                promptFormatType: this.determinePromptFormat(),
                toolSupport: { supported: resolution.capabilities.includes('tool_use'), format: resolution.toolFormat },
                requestWrittenByProvider: this.requestWrittenByProviderOn(resolution),
              }
            : { ...(await this.legacyModelTargetInfo(modelIdToUse, providerIdForModel)), requestWrittenByProvider: true };

          // The memory block for this hop's model: the turn's first rendering where the model holds it, else the block
          // rendered again (no second recall) at the smaller of what the model's share of the prompt leaves after the
          // RAG and long-term-memory text and what the prompt's fixed parts leave of the model's context. A later call
          // of the turn (after a tool round or a repair) is sized the same way from the same first rendering, beside
          // its own fixed parts, which hold the turn's tool calls and results: a tighter call never shrinks the block
          // of a roomier one after it.
          let hopMemoryContext: AssembledMemoryContext | null = assembledMemoryContext;
          let hopCapture: MemoryRecallCapture | undefined = assembledMemoryContext?.capture;
          // What this hop's request carries beside the prompt PromptEngine builds, which PromptEngine cannot count: the
          // tool schemas, where the request carries them, and the turn's response schema. The response schema's
          // instruction goes in the strict turn envelope. Legacy engines receive
          // it as a system message after construction, so reserve it separately there.
          let hopSchemaInstruction: string | undefined;
          try {
            hopSchemaInstruction = this.schemaInstructionFor(resolution, responseSchema, schemaName, schemaInPrompt);
          } catch (error) {
            if (strictPrefix) throw error;
            hopSchemaInstruction = undefined;
          }
          // The same entries feed sizing and rendering. Never append this instruction to shared turn state.
          const hopBase: PromptComponents = strictPrefix && hopSchemaInstruction
            ? { ...promptComponents, systemPrompts: [...systemPrompts, { content: hopSchemaInstruction, priority: 901, stability: 'turn' }] }
            : promptComponents;
          // The schema's payload, where this hop's request carries the schema as a parameter, is sent beside the
          // prompt, as the tool schemas are. A lowering that throws here throws again in the gateway, where the
          // payload is built for the request.
          let hopSchemaPayload: Record<string, unknown> | undefined;
          try {
            hopSchemaPayload = this.schemaPayloadFor(resolution, responseSchema, schemaName);
          } catch {
            hopSchemaPayload = undefined;
          }
          // Counted on every request of the turn, a tool continuation's and a fallback hop's included: the prompt is
          // built with these tokens taken off its budget, so the earlier history and the other retrieved context are
          // kept only where the request has room for them, and the memory block is sized beside them.
          // The options as this hop is sent them: a fallback entry's replace the turn's. A response schema the gateway
          // lowers replaces the forwarded response format where the gateway says so.
          const hopOptions = resolution ? { ...llmOptions, ...resolution.optionOverrides } : llmOptions;
          const hopWriterProviderId =
            modelTargetInfo.requestWrittenByProvider === true ? modelTargetInfo.providerId : undefined;
          const hopBaseResponseFormat = this.formatReplacedOn(resolution, responseSchema)
            ? undefined
            : hopOptions.responseFormat;
          const hopResponseFormat = this.effectiveSentResponseFormatOf(
            hopWriterProviderId,
            hopBaseResponseFormat,
            hopOptions.customModelParams,
          );
          const hopHasConfiguredFormat =
            hopResponseFormat !== undefined ||
            llmOptions.responseFormat !== undefined ||
            Boolean(
              llmOptions.customModelParams &&
                typeof llmOptions.customModelParams === 'object' &&
                'response_format' in (llmOptions.customModelParams as Record<string, unknown>),
            ) ||
            Boolean(
              hopOptions.customModelParams &&
                typeof hopOptions.customModelParams === 'object' &&
                'response_format' in (hopOptions.customModelParams as Record<string, unknown>),
            );
          stepResponseFormat = hopResponseFormat;
          stepHasConfiguredFormat = hopHasConfiguredFormat;
          const hopTools = this.toolsSentOn(resolution, responseSchema) ? llmOptions.tools : undefined;
          const requestReservedTokens = await this.reservedTokensOf(
            hopWriterProviderId,
            modelTargetInfo.modelId,
            hopTools,
            strictPrefix ? undefined : hopSchemaInstruction,
            hopSchemaPayload,
            hopBaseResponseFormat,
            hopOptions.customModelParams,
            hopOptions.toolChoice,
            promptComponents.conversationHistory,
          );
          // A later call that sizes a memory block also reserves what the host's hook adds once the prompt is built
          // (on agent({ runtime: 'gmi' }): the chain-of-thought instruction, an agent schema's instruction and a
          // memoryProvider's recall message), so the block and those additions fit the model together. A turn's first
          // call reserves none of it and is sized as before.
          const hopAdditionTokens = isLaterCall && assembledMemoryContext && this.memoryBridge && requestReservedTokens !== undefined
            ? await this.modelCallAdditionTokensOf({
                turnId,
                stepIndex: safetyBreak - 1,
                hop: resolution?.hop ?? 0,
                providerId: modelTargetInfo.providerId,
                modelId: modelTargetInfo.modelId,
                ...(schemaRepairPrompt !== undefined ? { schemaRepairPrompt } : {}),
              }, modelTargetInfo.requestWrittenByProvider === true && isCliTextProvider(modelTargetInfo.providerId))
            : 0;
          const hopReservedTokens = requestReservedTokens === undefined ? undefined : requestReservedTokens + hopAdditionTokens;
          const ragTokens = estimateMemoryTokens(augmentedContextFromRAG);
          const longTermMemoryTokens = estimateMemoryTokens(injectedLongTermMemoryContext);
          if (assembledMemoryContext && this.memoryBridge) {
            const hop = resolution?.hop ?? 0;
            // On a later call the other retrieved text (RAG and the long-term-memory note) is not a fixed part: the
            // prompt engine reduces or removes it to fit, and with it the note's frame line, separators and message,
            // so the turn's block sent again is never left out or shrunk for room that text would give up. A first
            // call keeps its sizing: there the block is assembled beside that text.
            const fixedParts = await this.fixedPromptPartsOf(
              { ...hopBase, assembledMemoryContext, ...(isLaterCall ? { retrievedContext: undefined } : {}) },
              modelTargetInfo,
              promptExecContext,
              hopReservedTokens,
            );
            let hopBudget = effectiveRecallBudget({
              totalTokens: this.memoryBridge.budgetTokens(),
              contextTokens: modelTargetInfo.optimalContextTokens || modelTargetInfo.maxContextTokens,
              otherContextTokens: ragTokens + longTermMemoryTokens,
              ...(fixedParts ?? {}),
            });
            // A turn recalls once: a later call never asks a manager to assemble again. Where its budget is smaller than
            // the first rendering, a manager that renders from what it kept does so, and any other sends no block.
            hopMemoryContext = await this.memoryBridge.contextForHop(assembledMemoryContext, hopBudget, hop, { assembleAgain: !isLaterCall });
            // A CLI provider sends the block's text escaped (`&amp;`, `&lt;`, `&gt;`), which the block's rate does not
            // know: a block whose text as sent is more than the fixed parts leave of the model's context is rendered
            // again, from the same first rendering, at the budget that scales it to fit (at most three times).
            const blockSentEscaped = modelTargetInfo.requestWrittenByProvider === true && isCliTextProvider(modelTargetInfo.providerId);
            const contextTokens = modelTargetInfo.optimalContextTokens || modelTargetInfo.maxContextTokens;
            if (blockSentEscaped && fixedParts && !hopBudget.invalid && typeof this.promptEngine.estimateTokenCount === 'function') {
              const room = Math.max(0, contextTokens - fixedParts.fixedPromptTokens);
              for (let attempt = 0; attempt < 3 && hopMemoryContext?.contextText; attempt += 1) {
                const sentTokens = await this.promptEngine.estimateTokenCount(escapeCliText(hopMemoryContext.contextText), modelTargetInfo.modelId);
                if (!(sentTokens > room)) break;
                const effective = Math.max(0, Math.floor((Math.min(hopBudget.effective, hopMemoryContext.tokensUsed) * room) / sentTokens));
                hopBudget = { ...hopBudget, effective, clampReason: effective === 0 ? 'zero_remaining' : 'fixed_prompt' };
                hopMemoryContext = await this.memoryBridge.contextForHop(assembledMemoryContext, hopBudget, hop, { assembleAgain: !isLaterCall });
              }
            }
            // No rendering at all is a render that failed; a block left out for the budget is a rendering with no text.
            hopCapture = hopMemoryContext
              ? hopMemoryContext.capture
              : assembledMemoryContext.capture && captureWithoutBlock(assembledMemoryContext.capture, hopBudget, hop);
          }
          // An engine that reads `memoryContextText` takes the block on its own; any other (a host's own IPromptEngine)
          // takes it joined in front of the other retrieved context, as before the field existed, so it is still sent.
          const hopMemoryText = hopMemoryContext?.contextText;
          stepMemoryContextText = hopMemoryText || undefined;
          // Asked per hop: a fallback hop to another provider or model rebuilds the prompt for its own target, and
          // with the options the gateway sends that hop (a fallback entry's own `cache` replaces the turn's there).
          const systemCacheMarker = systemCacheMarkerFor(modelTargetInfo, restricted && !gateway ? completion : hopOptions);
          const hopComponents: PromptComponents = {
            ...hopBase,
            ...(systemCacheMarker ? { systemCacheMarker } : {}),
            ...(strictPrefix ? {
              toolSchemas: hopTools,
              cacheHistory: !(hopOptions.cache && hopOptions.cache.tail === false),
            } : {}),
            ...(strictPrefix && hopMemoryContext?.volatileSuffixText !== undefined
              ? {
                  staticMemoryPreambleText: hopMemoryContext.staticMemoryPreambleText,
                  persistentMemoryPrefixText: hopMemoryContext.persistentMemoryPrefixText,
                  memoryContextText: hopMemoryContext.volatileSuffixText,
                }
              : hopMemoryText
                ? this.promptEngine.acceptsMemoryContextText === true
                  ? { memoryContextText: hopMemoryText }
                  : { retrievedContext: [hopMemoryText, promptComponents.retrievedContext].filter(Boolean).join("\n\n---\n\n") }
                : {}),
            ...(hopMemoryContext ? { assembledMemoryContext: hopMemoryContext } : {}),
            ...(hopReservedTokens ? { reservedTokens: hopReservedTokens } : {}),
          };

          const promptEngineResult: PromptEngineResult = await this.promptEngine.constructPrompt(
            hopComponents, modelTargetInfo, promptExecContext
          );
          // The record describes the call that answers: a hop whose rendering supplies no capture (a host manager's
          // optional field) still gets its own delivery, over the turn's record, so no call reports an earlier call's.
          const hopRecord = hopCapture ?? turnMemoryRecall;
          if (hopRecord) {
            // What reached this hop's model: PromptEngine's own count of the block, and of the other context after it
            // reduced the prompt (the block is never reduced), with the reduction named.
            const counts = promptEngineResult.metadata?.contextTokens;
            const details = promptEngineResult.modificationDetails;
            const cutBy = details?.summarizedComponents?.includes('retrievedContext')
              ? ('prompt_engine_summarize' as const)
              : details?.truncatedComponents?.includes('retrievedContext') || details?.removedComponents?.includes('retrievedContext')
                ? ('prompt_engine_truncate' as const)
                : undefined;
            const issueCodes = (promptEngineResult.issues ?? [])
              .map((issue) => issue.code)
              .filter((code) => code === 'RAG_SUMMARIZATION_FAILED' || code === 'TOKEN_BUDGET_EXCEEDED_POST_OPT');
            // A fresh object for each hop (contextForHop copies), so the turn's first rendering is never written.
            turnMemoryRecall = {
              ...hopRecord,
              delivery: {
                memoryBlockTokens: counts?.memory ?? 0,
                ...(ragTokens + longTermMemoryTokens > 0
                  ? { otherContext: { ragTokens, longTermMemoryTokens, deliveredTokens: counts?.otherAfter ?? 0, ...(cutBy ? { cutBy } : {}) } }
                  : {}),
                ...(issueCodes.length > 0 ? { issueCodes } : {}),
              },
            };
          }

          promptEngineResult.issues?.forEach(issue => this.addTraceEntry(ReasoningEntryType.WARNING, `Prompt Engine Issue: ${issue.message}`, issue as any));
          stepHistoryOmitted = promptEngineResult.modificationDetails?.historyOmitted;
          if (stepHistoryOmitted) {
            this.addTraceEntry(
              ReasoningEntryType.PROMPT_CONSTRUCTION_DETAIL,
              `The prompt for model ${modelTargetInfo.modelId} leaves out the ${stepHistoryOmitted.messages} oldest history message(s), about ${stepHistoryOmitted.tokens} tokens, to fit the history budget.`,
              { historyOmitted: { ...stepHistoryOmitted } },
            );
          }
          // A failed template leaves the prompt empty, and every provider takes
          // a non-empty ChatMessage[]; fail the turn rather than send nothing.
          const promptMessages = promptEngineResult.prompt;
          if (!Array.isArray(promptMessages) || promptMessages.length === 0) {
            throw new GMIError(
              `Prompt construction produced no chat messages for model '${modelTargetInfo.modelId}' (template '${promptEngineResult.metadata?.templateUsed ?? 'unknown'}').`,
              GMIErrorCode.GMI_PROCESSING_ERROR,
              {
                turnId,
                templateUsed: promptEngineResult.metadata?.templateUsed,
                issues: promptEngineResult.issues?.filter((issue) => issue.type === 'error'),
              },
            );
          }
          this.addTraceEntry(ReasoningEntryType.PROMPT_CONSTRUCTION_COMPLETE, `Prompt constructed for model ${modelTargetInfo.modelId}.`);

          // A turn's response schema that the hop's payload does not carry rides the
          // prompt. It goes in before the host's hook, on every hop, as generateText
          // puts it in before onBeforeGeneration on each fallback leg (a generateText
          // call of its own), so a hook that removes it removes it, and the gateway
          // adds no second copy on that hop.
          let promptForHook: ChatMessage[] = promptMessages;
          let attemptSchemaInPrompt = schemaInPrompt || (strictPrefix && Boolean(hopSchemaInstruction));
          if (!strictPrefix && gateway && resolution && responseSchema && !schemaInPrompt) {
            const instruction = hopSchemaInstruction ?? gateway.schemaInstruction?.(resolution, responseSchema, schemaName);
            if (instruction) {
              promptForHook = withSystemMessage(promptMessages, instruction);
              attemptSchemaInPrompt = true;
            }
          }

          const markedSystemPart = promptEngineResult.metadata?.systemSplit?.marked
            ? trackCachePart(promptForHook.find((message) => message.role === 'system'), 'system')
            : undefined;
          const historyIndex = promptEngineResult.metadata?.cachePrefix?.historyBreakpointIndex;
          const markedHistoryPart = historyIndex === undefined ? undefined : trackCachePart(promptForHook[historyIndex], 'history');

          // The host's hook sees each attempt's prompt, a fallback hop's rebuilt one
          // included, and may replace it for that attempt; the history is untouched.
          let sendMessages: ChatMessage[] = promptForHook;
          if (this.config.beforeModelCall) {
            try {
              const replaced = await this.config.beforeModelCall({
                turnId,
                stepIndex: safetyBreak - 1,
                hop: resolution?.hop ?? 0,
                providerId: modelTargetInfo.providerId,
                modelId: modelTargetInfo.modelId,
                ...(schemaRepairPrompt !== undefined ? { schemaRepairPrompt } : {}),
                messages: [...promptForHook],
              });
              if (Array.isArray(replaced)) {
                if (replaced.length > 0) {
                  sendMessages = replaced;
                  // The record's counts are of the prompt PromptEngine built: say the host's hook replaced it.
                  if (turnMemoryRecall?.delivery) {
                    turnMemoryRecall = { ...turnMemoryRecall, delivery: { ...turnMemoryRecall.delivery, promptReplacedByHook: true } };
                  }
                } else {
                  this.addTraceEntry(ReasoningEntryType.WARNING, 'beforeModelCall returned no messages; the built prompt is sent.');
                }
              }
            } catch (hookError) {
              this.addTraceEntry(ReasoningEntryType.WARNING, `beforeModelCall hook failed: ${hookError instanceof Error ? hookError.message : String(hookError)}`);
            }
          }
          // Prefer the fixed system prefix. Re-evaluate the cap and TTL order
          // after each removal, preserving every marker the hook owns.
          for (const owned of [markedHistoryPart, markedSystemPart]) {
            const part = owned?.find(sendMessages);
            if (!owned || !part) continue;
            const overMarkerCap = countCacheMarkers(sendMessages) > 4;
            if (!overMarkerCap && !breaksLifetimeOrder(sendMessages, (candidate) => candidate === part, owned.lastsAnHour)) continue;
            sendMessages = sendMessages.map((message) => !Array.isArray(message.content) ? message : ({
              ...message,
              content: message.content.map((candidate) => {
                if (candidate !== part) return candidate;
                const unmarked: Record<string, unknown> = { ...candidate };
                delete unmarked.cache_control;
                return unmarked as MessageContentPart;
              }),
            }));
            const reason = overMarkerCap ? 'supplied more than four markers'
              : owned.lastsAnHour ? 'put a shorter-lived marker before it' : 'put a one-hour marker after it';
            this.addTraceEntry(ReasoningEntryType.WARNING,
              `Dropped the GMI ${owned.kind} cache marker because the hook ${reason}.`);
          }

          // The gateway applies option overrides itself. Pass only this hop's
          // additional cache hints, keeping them out of subsequent fallback hops.
          const firstSystem = sendMessages.find((message) => message.role === 'system');
          const firstPart = Array.isArray(firstSystem?.content) ? firstSystem.content[0] : undefined;
          const floorSystem = firstPart && markedSystemPart?.find(sendMessages) === firstPart;
          const sendOptions: ModelCompletionOptions = strictPrefix && systemCacheMarker
            ? {
                ...llmOptions,
                strictPrefixCache: true,
                ...(floorSystem ? { autoCacheFloorSystemBlockIndices: [0] } : {}),
              }
            : llmOptions;

          if (assembledMemoryContext?.shownTexts) {
            // A fallback can re-render the block or leave it out. A host hook can also remove it.
            turnMemoryShown = undefined;
            if (hopCapture && hopMemoryContext?.shownTexts) {
              const sent = shownRecallTraceIds(hopMemoryContext, recallTextParts(sendMessages));
              const texts = new Map(hopMemoryContext.shownTexts.map((entry) => [entry.id, entry]));
              const shown: MemoryShownItem[] = [];
              for (const { id, outcome } of hopCapture.candidates) {
                const entry = texts.get(id);
                if (outcome !== 'included' || !entry || !sent.has(id)) continue;
                const date = new Date(entry.createdAt);
                shown.push({
                  source: 'memory',
                  id,
                  text: entry.text,
                  ...(entry.speaker ? { speaker: entry.speaker } : {}),
                  ...(Number.isFinite(date.getTime()) ? { at: date.toISOString() } : {}),
                });
              }
              if (shown.length > 0) turnMemoryShown = shown;
            }
          }

          let attempt: AsyncIterable<ModelCompletionResponse>;
          let attemptOutcome: Promise<CompletionOutcome> | undefined;
          // Initialised through the assertion, as stepSchemaInPayload is.
          let gatewayAttempt = undefined as CompletionAttempt | undefined;
          if (gateway && resolution) {
            gatewayAttempt = gateway.stream(resolution, sendMessages, sendOptions, responseSchema, schemaName, attemptSchemaInPrompt);
            attempt = gatewayAttempt;
            attemptOutcome = gatewayAttempt.outcome;
          } else {
            const provider = this.llmProviderManager.getProvider(modelTargetInfo.providerId);
            if (!provider) {
                throw new GMIError(`LLM Provider '${modelTargetInfo.providerId}' not found or not initialized.`, GMIErrorCode.LLM_PROVIDER_UNAVAILABLE);
            }
            // Preparation can outlast the turn. A direct provider may send even with an aborted signal.
            if (stop.signal.aborted) break main_processing_loop;
            attempt = provider.generateCompletionStream(modelTargetInfo.modelId, sendMessages, sendOptions);
          }
          this.addTraceEntry(ReasoningEntryType.LLM_CALL_START, `Streaming from ${modelTargetInfo.modelId}${resolution ? ` (hop ${resolution.hop})` : ''}. Tools: ${toolsForLLM.length}.`);

          let textDeltaEmitted = false;
          // The usage on the error chunk that ended the step, when it carried one.
          let errorChunkUsage: ModelUsage | undefined;
          try {
            // Prime the primary completion stream iterator before firing `onMemoryContextReady` so the primary
            // request synchronously opens its provider stream (and initiates metered reservation) ahead of any
            // concurrent Stage-A guardrail preflight call.
            const attemptIterator = attempt[Symbol.asyncIterator]();
            let firstStep: Promise<IteratorResult<ModelCompletionResponse>> | undefined = attemptIterator.next();
            const primedAttempt: AsyncIterable<ModelCompletionResponse> = {
              [Symbol.asyncIterator]() {
                return {
                  next() {
                    if (firstStep) {
                      const p = firstStep;
                      firstStep = undefined;
                      return p;
                    }
                    return attemptIterator.next();
                  },
                  return(value?: unknown) {
                    return attemptIterator.return
                      ? attemptIterator.return(value)
                      : Promise.resolve({ value: undefined, done: true as const });
                  },
                  throw(err?: unknown) {
                    return attemptIterator.throw ? attemptIterator.throw(err) : Promise.reject(err);
                  },
                };
              },
            };

            if ((gatewayAttempt as { refused?: boolean } | undefined)?.refused !== true && !stop.signal.aborted) {
              try {
                const effectiveRagSources = lastRagSources ?? continuedTurnSources;
                // The evidence survives a pause. Each stream supplies its own lifetime.
                const lookup = safetyBreak === stepsUsed + 1 ? lookupMemory : undefined;
                const activeLookup: GuardrailMemoryLookup | undefined = lookup && (async query => {
                  if (!ownsState() || stop.signal.aborted) return [];
                  const hits = await lookup(query);
                  return ownsState() && !stop.signal.aborted ? hits : [];
                });
                turnInput.metadata?.onMemoryContextReady?.({
                  stepIndex: safetyBreak - 1,
                  ...(activeLookup ? { lookupMemory: activeLookup } : {}),
                  hop: resolution?.hop ?? 0,
                  ...(stepMemoryContextText !== undefined ? { memoryContext: stepMemoryContextText } : {}),
                  ...(effectiveRagSources ? { ragSources: effectiveRagSources } : {}),
                  ...(hopHasConfiguredFormat ? { responseFormat: hopResponseFormat } : {}),
                  providerId: modelTargetInfo.providerId,
                  modelId: modelTargetInfo.modelId,
                });
              } catch (readyErr) {
                this.addTraceEntry(
                  ReasoningEntryType.WARNING,
                  `onMemoryContextReady callback failed: ${readyErr instanceof Error ? readyErr.message : String(readyErr)}`,
                );
              }
            }

            for await (const chunk of primedAttempt) {
              if (chunk.error) {
                errorChunkUsage = asUsageReport(chunk.usage);
                throw new GMIError(`LLM stream error: ${chunk.error.message}`, GMIErrorCode.LLM_PROVIDER_ERROR, chunk.error.details);
              }

              if (chunk.responseTextDelta) {
                currentIterationTextResponse += chunk.responseTextDelta;
                if (!structuredReply || structuredReply.streamDeltas) {
                  yield this.createOutputChunk(turnInput.interactionId, GMIOutputChunkType.TEXT_DELTA, chunk.responseTextDelta, { usage: chunk.usage });
                }
                textDeltaEmitted = true;
              }

              // Handle fully formed tool_calls if present in the chunk's message
              const choice = chunk.choices?.[0];
              // Capture extended-thinking blocks from the final chunk so they ride
              // the assistant turn into history (replayed verbatim next tool turn).
              if (choice?.message?.thinkingBlocks?.length) {
                currentIterationThinkingBlocks = choice.message.thinkingBlocks;
              }
              // The gateway lifts a streamed schema tool call into `structuredOutput`.
              const structured = (chunk as { structuredOutput?: unknown }).structuredOutput;
              if (structured !== undefined) stepStructuredOutput = structured;

              // An answer that holds the model's refusal ends the turn on it: OpenAI may send tool calls beside the
              // refusal, and they are neither requested nor run, as generateText() and streamText() drop them.
              if (chunk.isFinal && typeof choice?.refusal === 'string') stepRefusal = choice.refusal;

              if (schemaRepairPrompt === undefined && stepRefusal === undefined && choice?.message?.tool_calls && choice.message.tool_calls.length > 0) {
                currentIterationToolCallRequests = choice.message.tool_calls.map((tc: any) => ({ // tc is from IProvider.ChatMessage.tool_calls
                    id: tc.id || `toolcall-${uuidv4()}`, // Ensure ID
                    name: tc.function.name,
                    arguments: typeof tc.function.arguments === 'string'
                        ? JSON.parse(tc.function.arguments)
                        : tc.function.arguments,
                    ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
                }));
                aggregatedToolCalls.push(...currentIterationToolCallRequests); // Aggregate for final output
                const internalCalls: ToolCallRequest[] = [];
                for (const call of currentIterationToolCallRequests) {
                  if (turnInput.metadata?.hostRunsTools && (await this.toolOrchestrator.getTool?.(call.name))?.runBy === 'host') {
                    hostStepCalls.add(call);
                  } else {
                    internalCalls.push(call);
                  }
                }
                if (internalCalls.length) {
                  yield this.createOutputChunk(
                    turnInput.interactionId,
                    GMIOutputChunkType.TOOL_CALL_REQUEST,
                    internalCalls,
                    { metadata: { executionMode: 'internal', requiresExternalToolResult: false } },
                  );
                }
                this.addTraceEntry(ReasoningEntryType.TOOL_CALL_REQUESTED, `LLM requested tool(s).`, { requests: currentIterationToolCallRequests });
              }

              // A provider that sends no deltas: its final content is the step's text, emitted once.
              if (chunk.isFinal && !textDeltaEmitted && typeof choice?.message?.content === 'string' && choice.message.content.length > 0) {
                currentIterationTextResponse = choice.message.content;
                if (!structuredReply || structuredReply.streamDeltas) {
                  yield this.createOutputChunk(turnInput.interactionId, GMIOutputChunkType.TEXT_DELTA, choice.message.content, { usage: chunk.usage });
                }
                textDeltaEmitted = true;
              }

              if (chunk.isFinal && choice?.finishReason) {
                // The calls' own reason no longer holds once they are dropped: the turn stopped on the model's answer.
                stepFinishReason = stepRefusal !== undefined && choice.finishReason === 'tool_calls' ? 'stop' : choice.finishReason;
                this.addTraceEntry(ReasoningEntryType.LLM_CALL_COMPLETE, `LLM stream part finished. Reason: ${choice.finishReason}`, { usage: chunk.usage });
              }
              if (chunk.isFinal) stepFinalChunk = chunk;
              // Usage on every chunk that carries it, choice or not. Providers report
              // the request's running total, so the turn total takes the step's last value once.
              if (chunk.usage) {
                stepUsage = chunk.usage;
                yield this.createOutputChunk(turnInput.interactionId, GMIOutputChunkType.USAGE_UPDATE, chunk.usage);
              }
            } // End LLM stream
          } catch (stepError) {
            // A step that fails once its attempt has started was still billed.
            // Providers report the request's running total, so the bill is the
            // latest report: the error chunk's own usage, else the usage the
            // error carries (a refused turn reports it), else the last usage the
            // step reported. It counts toward the turn once and is reported on a
            // USAGE_UPDATE of its own, marked as a failed attempt's, because no
            // STEP_FINISHED will carry it.
            const billed =
              errorChunkUsage ??
              asUsageReport((stepError as { details?: { usage?: unknown } } | null | undefined)?.details?.usage) ??
              stepUsage;
            if (billed) {
              addUsage(aggregatedUsage, billed);
              yield this.createOutputChunk(turnInput.interactionId, GMIOutputChunkType.USAGE_UPDATE, billed, {
                metadata: { attemptFailed: true, hop: resolution?.hop ?? 0, providerId: modelTargetInfo.providerId, modelId: modelTargetInfo.modelId },
              });
            }
            throw stepError;
          }
          // Read once the stream has ended: a provider that sent the request again without the
          // schema payload (OpenRouter's json_object retry) has said so by then.
          stepSchemaInPayload = gatewayAttempt?.schemaInPayload;
          stepSchemaRoute = gatewayAttempt?.schemaRoute;

          if (gateway && route && resolution && attemptOutcome) {
            const outcome = await attemptOutcome;
            if (outcome.kind === 'hopFailed') {
              const failedHop = resolution;
              lastHopError = outcome.error;
              this.addTraceEntry(ReasoningEntryType.WARNING, `Provider '${failedHop.providerId}' (hop ${failedHop.hop}) failed before any output: ${outcome.error.message}`);
              // A failed attempt can still be billed (a refused turn reports its
              // usage). It counts toward the turn once, whether or not the turn
              // goes on, and is reported on its own USAGE_UPDATE: no STEP_FINISHED
              // carries it.
              if (outcome.usage) {
                addUsage(aggregatedUsage, outcome.usage);
                yield this.createOutputChunk(turnInput.interactionId, GMIOutputChunkType.USAGE_UPDATE, outcome.usage, {
                  metadata: { attemptFailed: true, hop: failedHop.hop, providerId: failedHop.providerId, modelId: failedHop.modelId },
                });
              }
              if (!outcome.retryable) {
                throw new GMIError(`LLM provider error: ${outcome.error.message}`, GMIErrorCode.LLM_PROVIDER_ERROR, {
                  turnId, providerId: failedHop.providerId, hop: failedHop.hop,
                  ...(outcome.budgetRefused && { budgetRefused: true }),
                });
              }
              const next = await gateway.resolve(route, failedHop, outcome.error);
              if (!next) {
                throw new GMIError(`LLM provider error after ${failedHop.hop + 1} hop(s): ${lastHopError.message}`, GMIErrorCode.LLM_PROVIDER_ERROR, { turnId, providerId: failedHop.providerId, hop: failedHop.hop });
              }
              // Nothing of the failed attempt carries over to the next hop.
              currentIterationTextResponse = "";
              currentIterationToolCallRequests = [];
              currentIterationThinkingBlocks = [];
              stepUsage = undefined;
              stepFinishReason = null;
              stepRefusal = undefined;
              stepFinalChunk = undefined;
              stepStructuredOutput = undefined;
              stepSchemaRoute = undefined;
              resolution = next;
              continue hopLoop;
            }
          }
          break hopLoop;
        }
        if (resolution) {
          streamResolution = resolution;
          // an older stream never writes back over the hop of a newer continuation's route
          if (ownsState()) this.turnResolution = resolution;
        }

        // The step's usage, counted once.
        if (stepUsage) addUsage(aggregatedUsage, stepUsage);
        // The serving request's cut counts toward the turn's report; a failed hop's prompt does not.
        if (stepHistoryOmitted && (!turnHistoryOmitted || stepHistoryOmitted.messages > turnHistoryOmitted.messages)) {
          turnHistoryOmitted = { ...stepHistoryOmitted };
        }
        // Always reflect the latest serving step so a step that omitted memory clears an earlier step's block.
        turnMemoryContextText = stepMemoryContextText;

        // The next step's diagnostics compare against this step's response.
        if (stepCacheDiagnostics) {
          const responseId = stepFinalChunk?.id;
          stepCacheDiagnostics = { previousMessageId: typeof responseId === 'string' && responseId.length > 0 ? responseId : null };
        }

        if (currentIterationTextResponse) {
          if (!structuredReply) aggregatedResponseText += stepGap(aggregatedResponseText, currentIterationTextResponse);
          aggregatedResponseText += currentIterationTextResponse;
        }

        // The step boundary: the step's own text, finish reason, hop and usage.
        const stepPayload: StepFinishedChunkPayload = {
          stepIndex: safetyBreak - 1,
          text: currentIterationTextResponse,
          finishReason: stepFinishReason,
          providerId: modelTargetInfo.providerId,
          modelId: modelTargetInfo.modelId,
          hop: resolution?.hop ?? 0,
          ...(stepUsage ? { usage: stepUsage } : {}),
          ...(stepFinalChunk?.modelId ? { responseModel: stepFinalChunk.modelId } : {}),
          ...(stepFinalChunk?.serviceTier ? { serviceTier: stepFinalChunk.serviceTier } : {}),
          ...(stepFinalChunk?.id ? { providerMessageId: stepFinalChunk.id } : {}),
          ...(stepFinalChunk?.cacheDiagnostics !== undefined ? { cacheDiagnostics: stepFinalChunk.cacheDiagnostics } : {}),
          ...(stepStructuredOutput !== undefined ? { structuredOutput: stepStructuredOutput } : {}),
          // A refused step's text and lifted value are no answer: a host that parses them (a session's structured
          // send) reads the flag first. The flag and the message come from one value, so they never disagree. The
          // message stays on this payload only, out of the turn's output and its structured value and error.
          ...(stepRefusal !== undefined ? { refused: true as const, refusal: stepRefusal } : {}),
          ...(currentIterationThinkingBlocks.length > 0 ? { thinkingBlocks: [...currentIterationThinkingBlocks] } : {}),
          ...(stepMemoryContextText ? { memoryContext: stepMemoryContextText } : {}),
          ...(stepHasConfiguredFormat ? { responseFormat: stepResponseFormat } : {}),
        };
        lastStep = stepPayload;
        lastStepCalledTools = currentIterationToolCallRequests.length > 0;
        yield this.createOutputChunk(turnInput.interactionId, GMIOutputChunkType.STEP_FINISHED, stepPayload, {
          ...(stepFinishReason ? { finishReason: stepFinishReason } : {}),
          ...(stepUsage ? { usage: stepUsage } : {}),
        });

        // The structured check, on a step that answered with text rather than tool calls. A reply that does not match
        // is asked for again: the invalid reply and the repair request join this turn's prompt and never the durable
        // history, and the turn's text starts over with the next attempt.
        if (structuredReply && currentIterationToolCallRequests.length === 0) {
          structuredAttempts += 1;
          const lifted = stepStructuredOutput !== undefined;
          // 'forced_tool' when the gateway lifted a forced schema tool call; a JSON text answer the gateway lifted
          // from an Anthropic hop on the JSON output format is 'provider_schema', as any payload that carried the
          // schema; a hop that sent it in the prompt alone reports 'prompt_only'. The route is the one the hop's
          // request took, as its provider said it, so the label says what was sent. A gateway that does not say
          // keeps the earlier report.
          const enforcement =
            lifted && stepSchemaRoute !== 'json_schema'
              ? 'forced_tool'
              : gateway && stepSchemaInPayload !== false
                ? 'provider_schema'
                : 'prompt_only';
          if (stepRefusal !== undefined) {
            // A refusal is the model's answer, not JSON to repair: the turn ends on it with no repair request, as
            // generateObject() ends. Its message stays out of this structured error and value: the turn's output
            // guards have not judged it. The step payload keeps it for session callers, as generateText does.
            if (structuredReply.onExhausted === 'error') {
              throw new GMIError(
                `The model refused the request instead of writing the reply "${structuredReply.name}".`,
                GMIErrorCode.STRUCTURED_OUTPUT_INVALID,
                { schemaName: structuredReply.name, attempts: structuredAttempts, refused: true },
              );
            }
            structuredResult = { value: null, meta: { schemaName: structuredReply.name, valid: false, attempts: structuredAttempts, enforcement, stage: 'model', issues: [STRUCTURED_REPLY_REFUSED_ISSUE] } };
          } else {
            // The schema's check runs on a step the model answered, never on a refusal: a check that throws (a refinement
            // that throws, an async one under safeParse) would end the turn on its own error in place of the refusal.
            const check = lifted ? structuredReply.checkValue(stepStructuredOutput) : checkStructuredReply(currentIterationTextResponse, structuredReply);
            if (check.ok) {
              structuredResult = { value: check.value, meta: { schemaName: structuredReply.name, valid: true, attempts: structuredAttempts, enforcement, stage: 'model' } };
              if (lifted && !currentIterationTextResponse) {
                // the forced tool call carried the reply: its text is the value, so the final response holds it too
                currentIterationTextResponse = JSON.stringify(check.value);
                aggregatedResponseText += currentIterationTextResponse;
              }
            } else {
              const canRetry = structuredAttempts <= structuredReply.maxRetries && safetyBreak < maxToolLoopIterations;
              if (canRetry) {
                this.addTraceEntry(ReasoningEntryType.WARNING, `The reply did not match the schema "${structuredReply.name}" (attempt ${structuredAttempts}); asking again.`, { issues: check.issues });
                turnMessages.push({ role: 'assistant', content: currentIterationTextResponse || null });
                turnMessages.push({ role: 'user', content: structuredRepairMessage(check.issues, structuredReply, currentIterationTextResponse) });
                aggregatedResponseText = '';
                continue main_processing_loop;
              }
              if (structuredReply.onExhausted === 'error') {
                throw new GMIError(
                  `The reply did not match the schema "${structuredReply.name}" after ${structuredAttempts} attempt(s).`,
                  GMIErrorCode.STRUCTURED_OUTPUT_INVALID,
                  { schemaName: structuredReply.name, attempts: structuredAttempts, issues: check.issues },
                );
              }
              structuredResult = { value: check.value ?? null, meta: { schemaName: structuredReply.name, valid: false, attempts: structuredAttempts, enforcement, stage: 'model', issues: check.issues } };
            }
          }
        }

        const assistantMessage: ChatMessage = {
          role: 'assistant',
          content: currentIterationTextResponse || null,
          tool_calls: currentIterationToolCallRequests.length > 0
            ? currentIterationToolCallRequests.map(tc => ({
                id: tc.id,
                type: 'function' as const,
                function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
              }))
            : undefined,
          ...(currentIterationThinkingBlocks.length > 0 && { thinkingBlocks: currentIterationThinkingBlocks }),
        };
        if (currentIterationToolCallRequests.length > 0) {
          this.conversationHistoryManager.push(assistantMessage);
          turnMessages.push(assistantMessage);
          // The first tool round reads the turn's user context: the sentiment analysis settles first, within its budget.
          if (!firstToolSentimentRead) {
            firstToolSentimentRead = true;
            await settleSentiment(false);
          }
          if (ownsState()) this.state = GMIPrimeState.AWAITING_TOOL_RESULT;
          const toolExecutionResults: ToolCallResult[] = [];
          // The call awaiting its result; cleared once processToolCall returns.
          let callInFlight: ToolCallRequest | undefined;
          let toolRoundFailure: { error: unknown } | undefined;
          // Each call's refusal by the turn's tool-call gate, or null, by the call's position in the step.
          let refusals: Array<GMIToolCallRefusal | null> = [];
          const requestDetailsFor = (toolCallReq: ToolCallRequest): ToolExecutionRequestDetails => ({
            toolCallRequest: toolCallReq,
            ...(turnInput.metadata?.hostRunsTools === true ? { handToHost: true } : {}),
            gmiId: this.gmiId, personaId: this.activePersona.id,
            personaCapabilities: this.activePersona.allowedCapabilities || [],
            userContext: this.currentUserContext, correlationId: turnId,
            sessionData: this.buildToolSessionData(turnInput, turnLearning, launchFrame),
            // The turn's stop: a call whose checks or approval finish after the turn stopped is refused before it
            // runs (STEP_ABORTED), and the tool receives it as its context's signal; a composed tool hands it to
            // each step, so it stops between steps. A call already running is never cut.
            signal: stop.signal,
            // The gate the turn asks before each call, beside the turn's sources: a team the call launches has its
            // seats' calls asked it too.
            ...(toolCallGate ? { callerTurn: { toolCallGate: withTurnSources(toolCallGate, lastRagSources ?? continuedTurnSources) } } : {}),
            // The model that asked for the call: the step's provider, and the model its final chunk names, labelled
            // requested when its adapter marks the id as the request's, or the model the step asked for, labelled
            // requested, when the chunk names none. Tools read it; it is never sent to a model.
            callerModel: callerModelOf(modelTargetInfo.providerId, modelTargetInfo.modelId, stepFinalChunk),
          });
          try {
            // The gate is asked about every call of the step before any of them runs, as the stream's chunk for the
            // step holds them all.
            refusals = toolCallGate
              ? await this.askToolCallGateForStep(toolCallGate, currentIterationToolCallRequests, lastRagSources ?? continuedTurnSources, hostStepCalls)
              : [];
            for (const [callIndex, toolCallReq] of currentIterationToolCallRequests.entries()) {
              const requestDetails = requestDetailsFor(toolCallReq);
              this.addTraceEntry(ReasoningEntryType.TOOL_EXECUTION_START, `Orchestrating tool: ${toolCallReq.name}`, { reqId: toolCallReq.id });
              callInFlight = toolCallReq;
              // A call the gate refused is recorded as a refused result the model reads; the tool is not called. The
              // orchestrator is told of it, so a refused forge_tool call has its forge trace.
              const refusal = refusals[callIndex] ?? null;
              if (refusal) await this.recordRefusedToolCall(requestDetails, refusal);
              const result = refusal
                ? refusedToolCallResult(toolCallReq, refusal)
                : await this.toolOrchestrator.processToolCall(requestDetails);
              callInFlight = undefined;
              toolExecutionResults.push(result);
              if (result.awaitsHost) {
                const checked = result.hostArguments ?? toolCallReq.arguments;
                hostCalls.push({ ...toolCallReq, arguments: checked });
                assistantMessage.tool_calls![callIndex].function.arguments = JSON.stringify(checked);
                continue;
              }
              this.addTraceEntry(ReasoningEntryType.TOOL_EXECUTION_RESULT, `Tool '${toolCallReq.name}' result. Success: ${!result.isError}`, { result });
              // A call that fails once the turn has stopped (refused for the stop, or running when it came) is the
              // stop's, not a tool failure: the turn ends as a stopped turn does, with the stop's abort, under any
              // failure mode.
              if (result.isError && plannedToolFailureMode === 'fail_closed' && !stop.signal.aborted) {
                throw new GMIError(
                  `Tool '${toolCallReq.name}' failed and execution policy is fail_closed.`,
                  GMIErrorCode.TOOL_ERROR,
                  {
                    toolCallId: toolCallReq.id,
                    toolName: toolCallReq.name,
                    errorDetails: result.errorDetails,
                  },
                );
              }
            }
          } catch (error) {
            toolRoundFailure = { error };
            // A call the gate refused that the round never reached (a call before it failed under fail_closed, or the
            // turn stopped) is told to the orchestrator here, so a refused forge_tool call has its forge trace all the
            // same. A call the round reached was told as it was reached. The skipped calls are told at once and waited
            // for together, up to one hook bound for the round, so a stalled trace hook delays the failure by one bound
            // in all; a delivery still running at the bound goes on in the background.
            const skippedRefusals: Array<Promise<void>> = [];
            for (let callIndex = toolExecutionResults.length; callIndex < currentIterationToolCallRequests.length; callIndex += 1) {
              const refusal = refusals[callIndex] ?? null;
              const toolCallReq = currentIterationToolCallRequests[callIndex];
              if (refusal && toolCallReq !== callInFlight) {
                skippedRefusals.push(this.recordRefusedToolCall(requestDetailsFor(toolCallReq), refusal));
              }
            }
            if (skippedRefusals.length > 0) {
              await settlesWithin(Promise.all(skippedRefusals), FORGE_TRACE_HOOK_BOUND_MS);
            }
            toolExecutionResults.push(...this.resultsForUnfinishedToolCalls(
              currentIterationToolCallRequests,
              toolExecutionResults.length,
              callInFlight,
              error,
            ));
          }
          // The host's calls stay open until its results arrive or a new turn replaces this one.
          if (hostCalls.length) this.pendingHostTurn = { id: turnId, calls: hostCalls };
          for (const tcResult of toolExecutionResults) {
            if (tcResult.awaitsHost) continue;
            turnMessages.push(this.conversationHistoryManager.updateWithToolResult(tcResult));
            const toolResultPayload: ToolResultChunkPayload = {
              toolCallId: tcResult.toolCallId,
              name: tcResult.toolName,
              result: tcResult.output,
              isError: tcResult.isError === true,
              ...(tcResult.errorDetails !== undefined ? { errorDetails: tcResult.errorDetails } : {}),
            };
            yield this.createOutputChunk(turnInput.interactionId, GMIOutputChunkType.TOOL_RESULT, toolResultPayload);
          }
          if (toolRoundFailure) throw toolRoundFailure.error;
          if (ownsState()) this.state = GMIPrimeState.PROCESSING;
          if (hostCalls.length) break main_processing_loop;
          if (!checkTurnReply || safetyBreak < maxToolLoopIterations) continue main_processing_loop;
        }

        // A repair continues this turn. Its messages are prompt context only, and the history budget protects them
        // along with the original question and tool results. Only the accepted answer goes to after-turn work.
        if (checkTurnReply && !stop.signal.aborted) {
          replyCheck = await checkTurnReply(true, aggregatedResponseText);
          if (stop.signal.aborted) break main_processing_loop;
          if (replyCheck.kind === 'rejected') break main_processing_loop;
          if (replyCheck.kind === 'repair') {
            if (currentIterationToolCallRequests.length === 0) {
              turnMessages.push({ ...assistantMessage, content: replyCheck.text || null });
            }
            schemaRepairPrompt = replyCheck.prompt;
            turnMessages.push({ role: 'user', content: schemaRepairPrompt });
            aggregatedResponseText = '';
            continue main_processing_loop;
          }
          aggregatedResponseText = replyCheck.text;
          if (currentIterationToolCallRequests.length === 0) assistantMessage.content = replyCheck.text || null;
        }
        // A stopped turn leaves no reply for the next turn to read.
        if (stop.signal.aborted) break main_processing_loop;
        if (currentIterationToolCallRequests.length === 0) {
          this.conversationHistoryManager.push(assistantMessage);
          turnMessages.push(assistantMessage);
        }
        break main_processing_loop; // Break if no tool calls
      }

      // Commit before the first after-turn operation, including on a GMI without cognitive memory.
      if (stop.signal.aborted) {
        throw new GMIError('Turn aborted before it committed.', GMIErrorCode.LLM_PROVIDER_ERROR, { turnId });
      }
      if (safetyBreak === stepsUsed) {
        replyCheck = await checkTurnReply?.(false, aggregatedResponseText);
        if (stop.signal.aborted) {
          throw new GMIError('Turn aborted before it committed.', GMIErrorCode.LLM_PROVIDER_ERROR, { turnId });
        }
        if (replyCheck?.kind === 'accepted') {
          aggregatedResponseText = replyCheck.text;
        }
      }
      if (replyCheck?.kind === 'rejected') {
        return { isFinal: true, responseText: null, usage: aggregatedUsage };
      }
      const turnOutput = {
        responseText: aggregatedResponseText || null,
        usage: aggregatedUsage,
        // A live continuation reuses the sources. A restart retrieves them again.
        ragSources: lastRagSources ?? continuedTurnSources,
        ...(turnMemoryRecall ? { memoryRecall: turnMemoryRecall } : {}),
        ...(turnMemoryShown ? { memoryShown: turnMemoryShown } : {}),
        ...(turnMemoryContextText ? { memoryContext: turnMemoryContextText } : {}),
        ...(turnHistoryOmitted ? { historyOmitted: turnHistoryOmitted } : {}),
      };
      if (hostCalls.length) {
        const { inputMessageId, executionPolicy, capabilityDiscovery, skillPromptContext, mode } = turnInput.metadata ?? {};
        const turnTime = turnInput.metadata?.turnTime ?? turnInput.timestamp?.getTime();
        const inputMessage = currentUserMessage ?? historyAtTurnStart[historyAtTurnStart.length - 1];
        // A structured reply that was refused, and the request to repair it, are no part of the turn that goes on.
        const keptMessages = turnMessages.filter((message, i) => message.role !== 'user' && turnMessages[i + 1]?.role !== 'user');
        if (turnInput.metadata) {
          const start = paused?.messages.length ?? 1;
          const drafts = keptMessages.slice(start - 1)
            .map((message, i) => ({ message, index: start + i, content: message.content }))
            .filter(draft => draft.message.role === 'assistant');
          turnInput.metadata.prepared = {
            setReleasedText(text: string | null, record?: ChatMessage[]) {
              // Preserve step boundaries only when the guard released the entire draft unchanged.
              for (const draft of drafts) {
                const target = record ? record[draft.index] : draft.message;
                target.content = text === aggregatedResponseText
                  ? draft.content
                  : draft === drafts[drafts.length - 1] ? text : null;
              }
            },
            history: durableHistoryForPrompt ? [] : historyAtTurnStart.filter(m => m !== inputMessage),
            resolution: streamResolution, learning: turnLearning, memory: turnMemoryContext, lookupMemory,
            sources: turnOutput.ragSources, retrieved: turnRetrievedContext,
          };
        }
        return {
          ...turnOutput, isFinal: false, toolCalls: hostCalls,
          pausedTurn: {
            interactionId: turnId, inputType: turnInput.type, inputMessageId,
            userContextOverride: turnInput.userContextOverride, taskContextOverride: turnInput.taskContextOverride,
            messages: [inputMessage, ...keptMessages],
            steps: safetyBreak, limit: maxToolLoopIterations, usage: aggregatedUsage,
            options: savedTurnOptions(turnInput.metadata?.options),
            appendOnlyPrompt: paused?.appendOnlyPrompt ?? turnInput.metadata?.appendOnlyPrompt,
            executionPolicy, capabilityDiscovery, skillPromptContext, mode, turnTime, recalled: turnInput.metadata?.recalled,
            relationship: turnRelResult, soulAnswer, promptProfile: turnInput.metadata?.promptProfile, pinnedStaticPrefixMaxTokens,
            cacheDiagnostics: stepCacheDiagnostics, structuredAttempts,
          },
        };
      }

      // A host wrapper can append its own call to a completed step. Keep the runtime rounds
      // with the live input so that wrapper can resume without reading the session's history.
      if (turnInput.metadata?.hostRunsTools && aggregatedToolCalls.length) {
        turnInput.metadata.runtimeRounds = turnMessages
          .filter(message => message.role === 'tool' || message.tool_calls?.length)
          .map(message => this.conversationHistoryManager.convertToConversationMessage(message));
      }
      committed = true;
      turnInput.metadata?.onTurnCommitted?.();
      // The exchange is filed under the turn's memory scope session, when it named one, and, with a learning layer's
      // scope ids, under the turn's own through its guard. On a souled agent's mind it is filed through the turn's view
      // of the soul, and the turn does not wait for it: the output carries the record of the write.
      const memorySessionId = this.turnMemoryScope?.sessionId;
      const turnPremiseOutcome =
        replyCheck?.kind === 'accepted' ? replyCheck.premiseGuardOutcome : undefined;
      const releasedText = wholeTurnText(paused, aggregatedResponseText);
      const synced = await this.memoryBridge?.syncForTurn(
        memorySessionId ? { ...turnInput, sessionId: taggedScopeId(memorySessionId, '') } : turnInput,
        releasedText,
        turnLearning.memory,
        turnSoul,
        turnPremiseOutcome,
      );
      const memoryWrite = synced?.write;
      const skipPostTurnIngestion =
        turnPremiseOutcome?.quarantineUser === true ||
        turnPremiseOutcome?.quarantineAssistant === true;
      if (!skipPostTurnIngestion) {
        await this.performPostTurnIngestion(
          this.stringifyTurnContent(turnInput.content) ?? '',
          releasedText,
          turnInput.userId,
        );
      }

      // Check and trigger all metaprompts (turn_interval, event_based, manual).
      // A paused user turn counts when its reply commits.
      const isUserTurn =
        (paused !== undefined || turnInput.metadata?.isToolContinuation !== true) &&
        (turnInput.type === GMIInteractionType.TEXT ||
          turnInput.type === GMIInteractionType.MULTIMODAL_CONTENT);
      if (
        (isUserTurn || continuesTurn) &&
        streamRelState &&
        !streamRelState.observed &&
        this.activeLogicalRelationshipTurnId === streamRelState.logicalTurnId
      ) {
        streamRelState.observed = true;
        try {
          const obs = await streamRelState.engine.observeTurn({
            counterpartyId: streamRelState.userId,
            userText: streamRelState.userText,
            assistantText: releasedText,
            prep: streamRelState.result,
            ...(relTurnTime !== undefined ? { nowMs: relTurnTime } : {}),
            ...(streamRelState.context !== undefined ? { turnContext: streamRelState.context } : {}),
          });
          const stillHeld = this.activeLogicalRelationshipTurnId === streamRelState.logicalTurnId;
          for (const hint of stillHeld ? obs.gmiEvents : []) {
            const eventType =
              hint.kind === 'milestone'
                ? GMIEventType.RELATIONSHIP_MILESTONE
                : hint.kind === 'trust_milestone'
                  ? GMIEventType.RELATIONSHIP_TRUST_MILESTONE
                  : hint.kind === 'tension_spike'
                    ? GMIEventType.RELATIONSHIP_TENSION_SPIKE
                    : hint.kind === 'repair'
                      ? GMIEventType.RELATIONSHIP_REPAIR
                      : GMIEventType.RELATIONSHIP_THRESHOLD_CROSSED;
            const severity =
              hint.kind === 'tension_spike'
                ? 'high'
                : hint.kind === 'milestone' ||
                    hint.kind === 'trust_milestone' ||
                    hint.kind === 'repair'
                  ? 'medium'
                  : 'low';
            this.sentimentTracker.recordExternalEvent(
              createGMIEvent(eventType, turnId, severity, {
                triggeredBy: 'pattern',
                source: hint.source,
                nextStage: hint.nextStage,
                ...(hint.previousStage ? { previousStage: hint.previousStage } : {}),
                ...(hint.milestoneCount !== undefined ? { milestoneCount: hint.milestoneCount } : {}),
                ...(hint.trust !== undefined ? { trust: hint.trust } : {}),
                ...(hint.tension !== undefined ? { tension: hint.tension } : {}),
              }),
            );
          }
        } catch (err) {
          streamRelState.engine.reportObservationError(err);
        }
      }
      // The check reads the events the turn's sentiment analysis raised: it waits for the rest of the budget, and an
      // analysis that has not answered by then is dropped.
      await settleSentiment(true);
      try {
        await this.metapromptExecutor.checkAndTriggerMetaprompts(turnId, { countTurn: isUserTurn });
      } catch (metaErr: unknown) {
        this.addTraceEntry(
          ReasoningEntryType.WARNING,
          'Metaprompt trigger check failed after turn memory persistence.',
          { error: metaErr instanceof Error ? metaErr.message : String(metaErr) },
        );
      }

      // Prepare the final GMIOutput for the generator's return value
      const finalTurnOutput: GMIOutput = {
        isFinal: true,
        ...turnOutput,
        ...(memoryWrite ? { memoryWrite } : {}),
        finishReason: gmiTurnFinishReason(lastStep, lastStepCalledTools),
        toolCalls: aggregatedToolCalls.length > 0 ? aggregatedToolCalls : undefined,
        uiCommands: aggregatedUiCommands.length > 0 ? aggregatedUiCommands : undefined, // Assuming GMI can populate these
        error: lastErrorForOutput,
        ...(structuredResult ? { structuredOutput: structuredResult } : {}),
      };
      return finalTurnOutput; // Return the aggregated output

    } catch (error: any) {
      const reason = !committed && callerSignal?.aborted ? callerSignal.reason : undefined;
      const gmiError = reason instanceof GMIError && reason.code === GMIErrorCode.TIMEOUT
        ? reason
        : createGMIErrorFromError(
            error,
            error instanceof GMIError ? error.code : GMIErrorCode.GMI_PROCESSING_ERROR,
            { turnId },
            `Error in GMI turn '${turnId}'.`,
          );
      // A failed turn takes no sentiment result: the host may start its next turn while this stream waits at the
      // error chunk below, before the finally runs.
      if (!sentimentSettled) sentimentAbandoned = true;
      if (ownsState()) this.state = GMIPrimeState.ERRORED;
      lastErrorForOutput = { code: gmiError.code, message: gmiError.message, details: gmiError.details };
      // The trace and the log line never carry the request's messages, which a provider's error details can hold.
      this.addTraceEntry(ReasoningEntryType.ERROR, `GMI processing error: ${gmiError.message}`, withoutMessageText(gmiError.toPlainObject()) as Record<string, unknown>);
      if (!readerLeft(callerSignal)) turnLog.error('gmi.turn_failed', { code: String(gmiError.code) });
      yield this.createOutputChunk(turnInput.interactionId, GMIOutputChunkType.ERROR, gmiError.message, { errorDetails: gmiError.toPlainObject() });
      
      // Still need to return a GMIOutput for the generator contract
      return {
        isFinal: true,
        responseText: null,
        error: lastErrorForOutput,
        usage: aggregatedUsage, // Could be partial
        ...(turnMemoryRecall ? { memoryRecall: turnMemoryRecall } : {}),
        // What the hop last tried was sent, as its recall record above reports it.
        ...(turnMemoryShown ? { memoryShown: turnMemoryShown } : {}),
        ...(turnHistoryOmitted ? { historyOmitted: turnHistoryOmitted } : {}),
      };
    } finally {
      this.lastTurnEndedAt = Date.now();
      // An analysis the turn did not wait for applies nothing once the turn ends.
      if (!sentimentSettled) sentimentAbandoned = true;
      // The turn's work is done: shutdown() stops waiting for it, and the
      // caller's signal no longer reaches it.
      this.runningTurns.delete(turnNumber);
      callerSignal?.removeEventListener('abort', requestStop);
      endTurn();
      // A newer turn may already own the lifecycle state (this generator was
      // drained after a failure, once the next turn had started), or shutdown()
      // took it back; leave the state and the trace's turn id alone then.
      if (
        ownsState() &&
        this.state !== GMIPrimeState.ERRORED &&
        this.state !== GMIPrimeState.AWAITING_TOOL_RESULT
      ) {
        this.state = GMIPrimeState.READY;
      }
      // This final chunk is part of the stream, not the return value of the generator
      yield this.createOutputChunk(turnInput.interactionId, GMIOutputChunkType.FINAL_RESPONSE_MARKER, 'Turn processing sequence complete.', { isFinal: true });
      this.addTraceEntry(ReasoningEntryType.INTERACTION_END, `Turn '${turnId}' finished. GMI State: ${this.state}.`);
      // Checked after the yield: a newer turn can start while this one waits there.
      if (ownsState() && this.reasoningTrace) this.reasoningTrace.turnId = undefined;
    }
  }

  /** @inheritdoc */
  public async handleToolResult(
    toolCallId: string,
    toolName: string,
    resultPayload: ToolResultPayload,
    userId: string,
    _userApiKeys?: Record<string, string>, // Not used by the GMI: providers handle keys
    options?: GMIToolResultOptions,
  ): Promise<GMIOutput> {
    return this.handleToolResults(
      [
        {
          toolCallId,
          toolName,
          output: resultPayload.type === 'success' ? resultPayload.result : resultPayload.error,
          isError: resultPayload.type === 'error',
          errorDetails: resultPayload.type === 'error' ? resultPayload.error : undefined,
        },
      ],
      userId,
      undefined,
      options,
    );
  }

  /** @inheritdoc */
  public async handleToolResults(
    toolResults: ToolCallResult[],
    userId: string,
    _userApiKeys?: Record<string, string>, // Not used by the GMI: providers handle keys
    options?: GMIToolResultOptions,
  ): Promise<GMIOutput> {
    if (!this.isInitialized) {
        throw new GMIError("GMI is not initialized. Cannot handle tool result.", GMIErrorCode.NOT_INITIALIZED);
    }
    if (!Array.isArray(toolResults) || toolResults.length === 0) {
        throw new GMIError(
          'At least one tool result is required to continue the turn.',
          GMIErrorCode.VALIDATION_ERROR,
        );
    }
    // Allow handling tool results if processing or specifically awaiting
    if (
      this.state !== GMIPrimeState.AWAITING_TOOL_RESULT &&
      this.state !== GMIPrimeState.PROCESSING &&
      this.state !== GMIPrimeState.READY
    ) {
        this.addTraceEntry(
          ReasoningEntryType.WARNING,
          `handleToolResults called when GMI state is ${this.state}. Expected READY, AWAITING_TOOL_RESULT, or PROCESSING.`,
          {
            toolCallIds: toolResults.map((toolResult) => toolResult.toolCallId),
            toolNames: toolResults.map((toolResult) => toolResult.toolName),
          },
        );
        // Depending on desired robustness, could throw an error or try to proceed.
    }
    this.state = GMIPrimeState.PROCESSING; // Set state to processing

    // Use current turnId if available, or generate a new interactionId for this specific handling
    const interactionId = options?.continuation?.interactionId || this.reasoningTrace?.turnId || `tool_handler_turn_${uuidv4()}`;

    this.addTraceEntry(
      ReasoningEntryType.TOOL_EXECUTION_RESULT,
      toolResults.length === 1
        ? `Received external tool result for '${toolResults[0].toolName}' (ID: ${toolResults[0].toolCallId}) to be processed.`
        : `Received ${toolResults.length} external tool results to be processed together.`,
      {
        interactionId,
        toolResults: toolResults.map((toolResult) => ({
          toolCallId: toolResult.toolCallId,
          toolName: toolResult.toolName,
          success: !toolResult.isError,
        })),
      },
    );

    if (!options?.continuation) {
      toolResults.forEach((toolResult) => this.conversationHistoryManager.updateWithToolResult(toolResult));
      this.pendingHostTurn = undefined;
    }

    // Construct a system turn input to represent the continuation after tool result
    const continuationUserId =
      typeof userId === 'string' && userId.trim().length > 0
        ? userId
        : this.currentUserContext.userId;
    // The caller's signal was for the previous request. A continuation has its own lifetime.
    const { abortSignal: _abortSignal, ...processingOptions } = options?.options ?? {};
    const resumed = options?.continuation;
    const systemTurnInput: GMITurnInput = {
        interactionId,
        userId: continuationUserId,
        sessionId: resumed ? resumed.sessionId : this.reasoningTrace?.sessionId,
        userContextOverride: resumed?.userContextOverride,
        taskContextOverride: resumed?.taskContextOverride,
        type: resumed?.type ?? GMIInteractionType.SYSTEM_MESSAGE,
        content: resumed?.content ?? (
          toolResults.length === 1
            ? `Internally processing result for tool '${toolResults[0].toolName}'.`
            : `Internally processing ${toolResults.length} external tool results.`),
        metadata: {
            ...resumed?.metadata,
            ...(resumed ? { hostResults: toolResults } : {}),
            isToolContinuation: true,
            ...(options?.hostRunsTools ? { hostRunsTools: true } : {}),
            originalToolCallId: toolResults.length === 1 ? toolResults[0].toolCallId : undefined,
            originalToolCallIds: toolResults.map((toolResult) => toolResult.toolCallId),
            ...(!resumed && this.reasoningTrace?.conversationId
              ? { conversationId: this.reasoningTrace.conversationId }
              : {}),
            ...(!resumed && this.reasoningTrace?.organizationId
              ? { organizationId: this.reasoningTrace.organizationId }
              : {}),
            ...(options?.toolCallGate ? { toolCallGate: options.toolCallGate } : {}),
            ...(options?.onMemoryContextReady ? { onMemoryContextReady: options.onMemoryContextReady } : {}),
            ...(options?.onTurnReply ? { onTurnReply: options.onTurnReply } : {}),
            // the note of the turn the results continue, which the caller keeps: this GMI keeps none between calls
            ...(options?.applicationNote ? { applicationNote: options.applicationNote } : {}),
            // and that turn's time, at which the continuation files its reply
            ...(options?.turnTime !== undefined ? { turnTime: options.turnTime } : {}),
            options: {
              ...processingOptions,
              ...resumed?.metadata?.options,
              ...(options?.preferredModelId !== undefined ? { preferredModelId: options.preferredModelId } : {}),
              ...(options?.preferredProviderId !== undefined ? { preferredProviderId: options.preferredProviderId } : {}),
            },
        }
    };
    
    // Collect all chunks from processTurnStream to form a single GMIOutput
    let _aggregatedResponseText = "";
    const aggregatedToolCalls: ToolCallRequest[] = [];
    const aggregatedUsage: CostAggregator = { totalTokens: 0, promptTokens: 0, completionTokens: 0, breakdown: [] };
    let _lastErrorForOutput: GMIOutput['error'] = undefined;

    const stream = this.processTurnStream(systemTurnInput); // This now returns GMIOutput
    let finalGmiOutputFromStream: GMIOutput | undefined;

    while (true) {
      const { value, done } = await stream.next();
      if (done) {
        finalGmiOutputFromStream = value;
        break;
      }

      const chunk = value;
      if (chunk.type === GMIOutputChunkType.TEXT_DELTA && typeof chunk.content === 'string') {
        _aggregatedResponseText += chunk.content;
      }
      if (chunk.type === GMIOutputChunkType.TOOL_CALL_REQUEST && Array.isArray(chunk.content)) {
        aggregatedToolCalls.push(...chunk.content);
      }
      if (chunk.usage) {
        aggregatedUsage.promptTokens += chunk.usage.promptTokens || 0;
        aggregatedUsage.completionTokens += chunk.usage.completionTokens || 0;
        aggregatedUsage.totalTokens = aggregatedUsage.promptTokens + aggregatedUsage.completionTokens;
        if (chunk.usage.costUSD) aggregatedUsage.totalCostUSD = (aggregatedUsage.totalCostUSD || 0) + chunk.usage.costUSD;
      }
      if (chunk.type === GMIOutputChunkType.ERROR) {
        _lastErrorForOutput =
          chunk.errorDetails || { code: GMIErrorCode.GMI_PROCESSING_ERROR, message: String(chunk.content) };
      }
    }

    if (!finalGmiOutputFromStream) {
      finalGmiOutputFromStream = {
        isFinal: _lastErrorForOutput ? true : false,
        responseText: _aggregatedResponseText || null,
        toolCalls: aggregatedToolCalls.length > 0 ? aggregatedToolCalls : undefined,
        usage: aggregatedUsage,
        error: _lastErrorForOutput,
      };
    }

    if (resumed?.metadata) resumed.metadata.prepared = systemTurnInput.metadata?.prepared;
    this.addTraceEntry(
      ReasoningEntryType.INTERACTION_END,
      toolResults.length === 1
        ? `Continuation after tool '${toolResults[0].toolName}' (ID: ${toolResults[0].toolCallId}) processed.`
        : `Continuation after ${toolResults.length} external tool results processed.`,
    );
    return finalGmiOutputFromStream;
  }

  /**
   * Files a finished turn in the persona's data source, if it is set to. The turn belongs to the user who said it, and
   * a retrieval gives it back to them alone (filedTurns.ts); a turn of nobody named is not filed.
   * @private
   */
  private async performPostTurnIngestion(userInput: string, gmiResponse: string, userId: string | undefined): Promise<void> {
    const ragConfig = this.activePersona.memoryConfig?.ragConfig;

    const ingestionTriggers = ragConfig?.ingestionTriggers as PersonaRagConfigIngestionTrigger | undefined;
    const ingestionProcessingConfig = ragConfig?.ingestionProcessing;

    if (!this.retrievalAugmentor || !ragConfig?.enabled || !ingestionTriggers?.onTurnSummary) {
      return;
    }
    const speaker = namedUser(userId);
    if (speaker === undefined) {
      this.addTraceEntry(ReasoningEntryType.RAG_INGESTION_DETAIL, 'The turn names no user, so it is not filed.');
      return;
    }
    
    try {
      const textToSummarize = `User: ${userInput}\n\nAssistant: ${gmiResponse}`;
      let documentContent = textToSummarize;

      // Summarization is an explicit opt-in; ingestion can be cheap even when enabled.
      const summarizationEnabled = ingestionProcessingConfig?.summarization?.enabled === true;
      if (this.utilityAI && summarizationEnabled) {
        const configuredMethod = ingestionProcessingConfig?.summarization?.method;
        const summarizationOptions: SummarizationOptions = {
          desiredLength: ingestionProcessingConfig?.summarization?.targetLength || 'short',
          // The persona's 'extractive' is the statistical class's extractive method.
          method: configuredMethod === 'extractive' ? 'extractive_sentence_rank' : configuredMethod || 'abstractive_llm',
          ...this.resolveModelSelection({
            modelId: ingestionProcessingConfig?.summarization?.modelId,
            providerId: ingestionProcessingConfig?.summarization?.providerId,
          }),
        };
        this.addTraceEntry(ReasoningEntryType.RAG_INGESTION_DETAIL, "Summarizing turn for RAG ingestion.", { textLength: textToSummarize.length, options: summarizationOptions });
        try {
          documentContent = await this.utilityAI.summarize(textToSummarize, summarizationOptions);
        } catch (summaryError: any) {
          // The summary only shortens what is ingested: a turn whose summary fails, such as one asked of a utility class
          // without the method, goes in as it is.
          const reason = summaryError?.message ?? String(summaryError);
          this.addTraceEntry(ReasoningEntryType.WARNING, "Turn summary failed; ingesting the turn as it is.", { method: summarizationOptions.method, error: reason });
          console.warn(`GMI (ID: ${gmiIdForLine(this.gmiId)}): Turn summary failed (${reason}); ingesting the turn as it is.`);
        }
      }
      
      const turnIdForMetadata = this.reasoningTrace.turnId || "unknown_turn"; // Handle undefined turnId

      const docToIngest: RagDocumentInput = {
        id: `turnsummary-${this.gmiId}-${turnIdForMetadata}-${uuidv4()}`, // Ensure unique ID
        content: documentContent,
        metadata: {
          gmiId: this.gmiId, personaId: this.activePersona.id, userId: speaker,
          timestamp: new Date().toISOString(), type: FILED_TURN_TYPE,
          turnId: turnIdForMetadata, // Now guaranteed to be a string
        },
        dataSourceId: ragConfig.defaultIngestionDataSourceId,
      };
      const ingestionOptions: RagIngestionOptions = {
        userId: speaker, personaId: this.activePersona.id,
      };

      this.addTraceEntry(ReasoningEntryType.RAG_INGESTION_START, "Ingesting turn summary to RAG.", { documentId: docToIngest.id });
      const ingestionResult = await this.retrievalAugmentor.ingestDocuments(docToIngest, ingestionOptions);
      if (ingestionResult.failedCount > 0) {
        this.addTraceEntry(ReasoningEntryType.WARNING, "Post-turn RAG ingestion encountered errors.", { errors: ingestionResult.errors });
      } else {
        this.addTraceEntry(ReasoningEntryType.RAG_INGESTION_COMPLETE, "Post-turn RAG ingestion successful.", { ingestedIds: ingestionResult.ingestedIds });
      }
    } catch (error: any) {

      const gmiError = createGMIErrorFromError(error, GMIErrorCode.RAG_INGESTION_FAILED, undefined, "Error during post-turn RAG ingestion.");
      this.addTraceEntry(ReasoningEntryType.ERROR, gmiError.message, gmiError.toPlainObject());
      console.error(`GMI (ID: ${gmiIdForLine(this.gmiId)}): RAG Ingestion Error - ${gmiError.message}`, error);
    }
  }

  /** @inheritdoc */
  public async _triggerAndProcessSelfReflection(): Promise<void> {
    await this.metapromptExecutor.triggerAndProcessSelfReflection();
  }

  /**
   * The model and the provider a call runs on, from three levels, most specific first: `selection` (what the turn or
   * the call names), the persona's `defaultModelId` / `defaultProviderId`, and the GMI config's
   * `defaultLlmModelId` / `defaultLlmProviderId`. Each comes from the first level that names it, except that a
   * provider named at a more specific level than the model runs on its own `defaultModelId`: a persona that names
   * `minimax` and no model is never sent the runtime's default model of another provider. A model whose own level
   * names the same provider is kept, so a turn that repeats the persona's provider keeps the persona's model. When no level names a
   * model, the named provider's default model is used, else the default provider with its default model. A provider
   * that is not served here, or serves no default model, keeps the model of the less specific level.
   *
   * @param selection - The model and the provider the turn or the call names, if any.
   * @returns The model and the provider; either is undefined when no level and no provider supplies it.
   */
  private resolveModelSelection(selection: TurnModelSelection = {}): TurnModelSelection {
    const levels: TurnModelSelection[] = [
      selection,
      { modelId: this.activePersona.defaultModelId, providerId: this.activePersona.defaultProviderId },
      { modelId: this.config.defaultLlmModelId, providerId: this.config.defaultLlmProviderId },
    ];
    const modelLevel = levels.findIndex((level) => Boolean(level.modelId));
    const providerLevel = levels.findIndex((level) => Boolean(level.providerId));
    const modelId = modelLevel >= 0 ? levels[modelLevel].modelId : undefined;
    const providerId = providerLevel >= 0 ? levels[providerLevel].providerId : undefined;

    // A model whose own level names the same provider, in any letter case, belongs to it and is kept.
    const modelBelongsToProvider =
      modelLevel >= 0 && levels[modelLevel].providerId?.toLowerCase() === providerId?.toLowerCase();
    if (providerId && !modelBelongsToProvider && (modelLevel < 0 || providerLevel < modelLevel)) {
      const providerDefault = this.servedProvider(providerId)?.defaultModelId;
      return { modelId: providerDefault || modelId, providerId };
    }
    if (!modelId && !providerId) {
      const defaultProvider = this.defaultServedProvider();
      if (defaultProvider?.defaultModelId) {
        return { modelId: defaultProvider.defaultModelId, providerId: defaultProvider.providerId };
      }
    }
    return { modelId, providerId };
  }

  /** The provider `providerId` names when the manager serves it; undefined otherwise or before the manager is ready. */
  private servedProvider(providerId: string): IProvider | undefined {
    try {
      return typeof this.llmProviderManager?.getProvider === 'function'
        ? this.llmProviderManager.getProvider(providerId)
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** The manager's default provider; undefined when it has none or is not ready. */
  private defaultServedProvider(): IProvider | undefined {
    try {
      return typeof this.llmProviderManager?.getDefaultProvider === 'function'
        ? this.llmProviderManager.getDefaultProvider()
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The model and the provider an internal LLM call runs on: {@link resolveModelSelection} over the call's preferred
   * pair, then the provider inferred from the model when no level names one, and the provider prefix dropped from
   * the model id.
   * @private
   */
  private getModelAndProviderForLLMCall(
    preferredModelId?: string, preferredProviderId?: string,
  ): { modelId: string; providerId: string } {
    const resolved = this.resolveModelSelection({ modelId: preferredModelId, providerId: preferredProviderId });
    let modelId = resolved.modelId;
    let providerId = resolved.providerId;

    if (!modelId) {
      throw new GMIError("Cannot determine modelId for LLM call: No preferred, persona default, system default, or provider default found.", GMIErrorCode.CONFIGURATION_ERROR);
    }

    if (!providerId && modelId.includes('/')) {
      // A namespaced id names its provider only when that provider is
      // registered here. Otherwise it is a router's model id (OpenRouter
      // lists `openai/gpt-4o-mini`), and the registry lookup below finds the
      // provider that serves it.
      // A default gateway that pins a vendor's endpoint by such an id (Opper) takes it first, so
      // `anthropic/claude-sonnet-4-6` goes through the gateway and not to Anthropic's provider.
      const gateway = this.llmProviderManager.getVendorPinningGateway?.(modelId);
      const prefix = modelId.split('/')[0];
      if (gateway) {
        providerId = gateway.providerId;
      } else if (prefix && this.llmProviderManager.getProvider(prefix)) {
        providerId = prefix;
      }
    }

    if (!providerId) {
      const foundProvider = this.llmProviderManager.getProviderForModel(modelId);
      if (foundProvider) {
        providerId = foundProvider.providerId;
      } else {

        throw new GMIError(`Cannot determine providerId for model '${modelId}'. No explicit providerId, unable to infer from modelId, and no default provider found for it.`, GMIErrorCode.CONFIGURATION_ERROR, {modelId});
      }
    }
    // Drop the provider prefix from the model id. OpenRouter's and BF16's own
    // ids include namespaced slugs naming the provider itself (`openrouter/auto`,
    // `bf16/auto`, `bf16/auto:fast`), so there the prefix goes only when it wraps
    // another vendor's slug (`openrouter/openai/gpt-4o` sends `openai/gpt-4o`).
    if (modelId.startsWith(providerId + '/')) {
      const unprefixed = modelId.substring(providerId.length + 1);
      if ((providerId !== 'openrouter' && providerId !== 'bf16') || unprefixed.includes('/')) {
        modelId = unprefixed;
      }
    }

    return { modelId, providerId };
  }

  /** @inheritdoc */
  public async onMemoryLifecycleEvent(event: MemoryLifecycleEvent): Promise<LifecycleActionResponse> {
    this.ensureReady();
    this.addTraceEntry(ReasoningEntryType.MEMORY_LIFECYCLE_EVENT_RECEIVED, `Received memory lifecycle event: ${event.type}`, { eventId: event.eventId, itemId: event.itemId });
    
    const personaLifecycleConf = this.activePersona.memoryConfig?.lifecycleConfig;
    let gmiDecision: LifecycleAction = event.proposedAction;
    let rationale = 'GMI default action: align with MemoryLifecycleManager proposal.';

    if (personaLifecycleConf?.negotiationEnabled && event.negotiable) {
      this.addTraceEntry(ReasoningEntryType.MEMORY_LIFECYCLE_NEGOTIATION_START, "GMI negotiation for memory item.", { event });

      if (event.category === RagMemoryCategory.USER_EXPLICIT_MEMORY.toString() &&
          (event.type === 'DELETION_PROPOSED' || event.type === 'EVICTION_PROPOSED') &&
          event.proposedAction === 'DELETE') {
        gmiDecision = 'PREVENT_ACTION';
        rationale = 'GMI policy: User explicit memory requires careful review; preventing immediate deletion/eviction.';
      }
    }
    const response: LifecycleActionResponse = {
      gmiId: this.gmiId, eventId: event.eventId, actionTaken: gmiDecision, rationale,
    };
    this.addTraceEntry(ReasoningEntryType.MEMORY_LIFECYCLE_RESPONSE_SENT, `Responding to memory event: ${response.actionTaken}`, { response });
    return response;
  }

  /** @inheritdoc */
  public async analyzeAndReportMemoryHealth(): Promise<GMIHealthReport['memoryHealth']> {
    this.ensureReady();
    this.addTraceEntry(ReasoningEntryType.HEALTH_CHECK_REQUESTED, "Analyzing GMI memory health.");
    const workingMemorySize = await this.workingMemory.size();
    const ragHealth = this.retrievalAugmentor ? await this.retrievalAugmentor.checkHealth() : { isHealthy: true, details: "RAG not configured." };

    const memoryHealthReport: GMIHealthReport['memoryHealth'] = { // Explicit type
      overallStatus: ragHealth.isHealthy ? 'OPERATIONAL' : 'DEGRADED',
      workingMemoryStats: { itemCount: workingMemorySize },
      ragSystemStats: ragHealth,
      issues: [],
    };
    if (!ragHealth.isHealthy) memoryHealthReport.issues?.push({severity: 'warning', component: 'RetrievalAugmentor', description: "RAG system health check failed.", details: ragHealth.details});
    this.addTraceEntry(ReasoningEntryType.HEALTH_CHECK_RESULT, "Memory health analysis complete.", { status: memoryHealthReport.overallStatus });
    return memoryHealthReport;
  }

  /** @inheritdoc */
  public async getOverallHealth(): Promise<GMIHealthReport> {
    this.addTraceEntry(ReasoningEntryType.HEALTH_CHECK_REQUESTED, "Overall GMI health check.");
    const memoryHealth = await this.analyzeAndReportMemoryHealth();
    const dependenciesStatus: GMIHealthReport['dependenciesStatus'] = [];

    // Example extended dependency check
    const checkDep = async (name: string, service?: { checkHealth?: () => Promise<{isHealthy: boolean, details?: any}> }): Promise<void> => {
        if (!service || typeof service.checkHealth !== 'function') {
            dependenciesStatus.push({ componentName: name, status: 'UNKNOWN', details: `${name} service not configured or has no health check.`});
            return;
        }
        try {
            const health = await service.checkHealth();
            dependenciesStatus.push({ componentName: name, status: health.isHealthy ? 'HEALTHY' : 'UNHEALTHY', details: health.details });
        } catch (e: any) {
            dependenciesStatus.push({ componentName: name, status: 'ERROR', details: e.message });
        }
    };

    await Promise.all([
        checkDep('AIModelProviderManager', this.llmProviderManager as any), // Cast if AIModelProviderManager doesn't directly implement checkHealth
        checkDep('ToolOrchestrator', this.toolOrchestrator),
        checkDep('UtilityAI', this.utilityAI as any), // Cast if IUtilityAI doesn't have checkHealth
        checkDep('PromptEngine', this.promptEngine as any), // Cast if IPromptEngine doesn't have checkHealth
        // retrievalAugmentor already included in memoryHealth
    ]);
    
    let overallSystemHealthy = memoryHealth?.overallStatus === 'OPERATIONAL';
    dependenciesStatus.forEach(dep => { if (dep.status !== 'HEALTHY') overallSystemHealthy = false; });

    const report: GMIHealthReport = {
        gmiId: this.gmiId,
        personaId: this.activePersona?.id || 'uninitialized',
        timestamp: new Date(),
        overallStatus: overallSystemHealthy ? 'HEALTHY' : 'DEGRADED',
        currentState: this.state,
        memoryHealth,
        dependenciesStatus,
        recentErrors: this.reasoningTrace.entries.filter(e => e.type === ReasoningEntryType.ERROR).slice(-5),
        // uptimeSeconds, activeTurnsProcessed would need dedicated tracking if required
    };
    this.addTraceEntry(ReasoningEntryType.HEALTH_CHECK_RESULT, "Overall GMI health check complete.", { status: report.overallStatus });
    return report;
  }

  /**
   * Shuts the GMI down. It stops uncommitted turns, waits for running turns at most `shutdownTimeoutMs`,
   * gives metaprompt work in flight a bounded window to finish, then closes the
   * cognitive and working memory. It owns the lifecycle state from the start,
   * so a turn that ends later leaves the state SHUTDOWN.
   *
   * One shutdown runs at a time: a call made while one runs (a manager that
   * shuts down while a session is deactivated, a second signal to the host)
   * returns the same promise, so the memories are closed once. A call after
   * the shutdown has finished returns at once.
   */
  public shutdown(): Promise<void> {
    if (!this.shutdownInProgress) {
      this.shutdownInProgress = this.shutDownOnce().finally(() => {
        this.shutdownInProgress = undefined;
      });
    }
    return this.shutdownInProgress;
  }

  /** The work of {@link GMI.shutdown}, run by one call at a time. */
  private async shutDownOnce(): Promise<void> {
    if (this.state === GMIPrimeState.SHUTDOWN || (this.state === GMIPrimeState.IDLE && !this.isInitialized)) {
      console.log(`GMI (ID: ${gmiIdForLine(this.gmiId)}) already shut down or was never fully initialized.`);
      this.state = GMIPrimeState.SHUTDOWN; return;
    }
    this.state = GMIPrimeState.SHUTTING_DOWN;
    // Shutdown owns the lifecycle state from here on: a turn that ends later
    // writes neither READY nor ERRORED over SHUTTING_DOWN or SHUTDOWN.
    this.stateOwnerTurn = 0;
    this.addTraceEntry(ReasoningEntryType.LIFECYCLE, "GMI shutting down.");
    try {
      // Stop uncommitted turns, and give running turns the shutdown bound to end
      // before the memories they write to are closed.
      await this.stopRunningTurns();
      // Give metaprompt work still in flight a bounded window to store its
      // updates before the memories it writes to are closed, then stop the
      // queue: work not yet started is skipped, and late results are dropped.
      await this.metapromptExecutor?.drain();
      this.metapromptExecutor?.close();
      await this.adaptationPersistChain;
      await this.cognitiveMemory?.shutdown?.();
      await this.workingMemory?.close?.();
      // Shared dependencies (tool orchestrator, retrieval augmentor, utility AI, etc.) are owned by
      // the host (AgentOS/GMIManager) and may be shared across GMIs. Do not shut them down here,
      // otherwise deactivating one idle GMI can break other active sessions.
    } catch (error: any) {
        const shutdownError = createGMIErrorFromError(error, GMIErrorCode.INTERNAL_SERVER_ERROR, undefined, "Error during GMI component shutdown.");
        this.addTraceEntry(ReasoningEntryType.ERROR, shutdownError.message, shutdownError.toPlainObject());
        console.error(`GMI (ID: ${gmiIdForLine(this.gmiId)}): Error during component shutdown:`, shutdownError);
    } finally {
      this.state = GMIPrimeState.SHUTDOWN;
      this.isInitialized = false; // Mark as not initialized
      this.addTraceEntry(ReasoningEntryType.LIFECYCLE, "GMI shutdown complete.");
      console.log(`GMI (ID: ${gmiIdForLine(this.gmiId)}) shut down.`);
    }
  }

  /**
   * Stops uncommitted turns and waits for running turns to end, at most the shutdown bound
   * (`GMIBaseConfig.shutdownTimeoutMs`). A turn whose consumer stops reading its
   * stream does not end; shutdown goes on without it.
   */
  private async stopRunningTurns(): Promise<void> {
    if (this.runningTurns.size === 0) return;
    const turns = Array.from(this.runningTurns.values());
    for (const turn of turns) turn.requestStop();
    const bound = shutdownTimeoutOrDefault(this.config?.shutdownTimeoutMs);
    if (await settlesWithin(Promise.all(turns.map((turn) => turn.ended)), bound)) return;
    const message = `${this.runningTurns.size} turn(s) still running after ${bound} ms; closing the memories anyway.`;
    this.addTraceEntry(ReasoningEntryType.WARNING, message);
    console.warn(`GMI (ID: ${gmiIdForLine(this.gmiId)}): ${message}`);
  }
}
