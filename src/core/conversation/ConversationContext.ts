// File: backend/agentos/core/conversation/ConversationContext.ts
/**
 * @fileoverview Manages the state, history, and metadata of a single conversation in AgentOS.
 * It provides robust methods for adding messages, retrieving history with various strategies
 * (including AI-powered summarization if an IUtilityAI service is provided),
 * and managing session-specific metadata. Designed for comprehensive state export and import.
 *
 * @module backend/agentos/core/conversation/ConversationContext
 * @see ./ConversationMessage.ts For ConversationMessage and MessageRole definitions.
 * @see ../ai_utilities/IUtilityAI.ts For IUtilityAI and SummarizationOptions definitions.
 */

import { ConversationMessage, MessageRole, createConversationMessage, MessageMetadata } from './ConversationMessage';
import { AGENTOS_PENDING_EXTERNAL_TOOL_REQUEST_METADATA_KEY as requestKey } from '../../api/types/AgentOSExternalToolRequest';
import { toolRoundBounds, type ToolRoundBounds } from './toolRounds';
import { IUtilityAI, SummarizationOptions } from '../../cognition/nlp/ai_utilities/IUtilityAI';
import { uuidv4 } from '../utils/uuid.js';
import { GMIError, GMIErrorCode } from '../utils/errors.js'; // Corrected path
import { createContentSafeConsole } from '../logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('conversation');

// Constants for summarization logic
const DEFAULT_MAX_HISTORY_MESSAGES = 100;
const DEFAULT_VERBATIM_TAIL_COUNT = 10;
const DEFAULT_VERBATIM_HEAD_COUNT = 2;
const DEFAULT_SUMMARIZATION_CHUNK_SIZE = 20; // Messages to group for one summary
const MIN_SUMMARIZATION_CHUNK_SIZE = 2; // A summary of fewer messages could not shorten the history
const MIN_MESSAGES_FOR_SUMMARIZATION_ATTEMPT = 5; // Don't try to summarize too few messages
const DEFAULT_SUMMARIZATION_OPTIONS: SummarizationOptions = { desiredLength: 'medium', method: 'abstractive_llm' };

/**
 * Where to cut `messages` to keep their first `headCount` and their last `tailCount` messages. Providers refuse a tool
 * call without its result and a tool result without its call, so neither cut falls inside a tool round (an assistant
 * message that names tool calls, the tool messages that answer them and anything between, as `toolRoundBounds` finds
 * them): a round the head reaches into is kept whole in the head, and a round the tail reaches into is kept whole in
 * the tail. When that keeps more than `headCount` or `tailCount` messages, the round is kept whole anyway, as the
 * prompt engine's token trim (`PromptEngine.truncateMessages`) keeps a round it cannot drop.
 *
 * @param messages - The messages, oldest first.
 * @param headCount - How many of the first messages to keep.
 * @param tailCount - How many of the last messages to keep.
 * @param rounds - The tool rounds of `messages`, when the caller has them.
 * @returns `headEnd`, the index after the kept head, and `tailStart`, the index of the kept tail's first message, never
 * before `headEnd`. The cut leaves out the messages between them, none when the two are equal.
 */
function cutsKeepingToolRounds(
  messages: ReadonlyArray<ConversationMessage>,
  headCount: number,
  tailCount: number,
  rounds?: ToolRoundBounds,
): { headEnd: number; tailStart: number } {
  const head = Math.min(Math.floor(Math.max(0, headCount)), messages.length);
  const tail = Math.min(Math.floor(Math.max(0, tailCount)), messages.length);
  if (head + tail >= messages.length) {
    return { headEnd: messages.length, tailStart: messages.length };
  }
  const bounds = rounds ?? toolRoundBounds(messages);
  const headEnd = head > 0 ? bounds.end[head - 1] + 1 : 0;
  const tailStart = tail > 0 ? bounds.start[messages.length - tail] : messages.length;
  return { headEnd, tailStart: Math.max(headEnd, tailStart) };
}

/**
 * Whether the tool round that ends `messages` waits for a result: an assistant message in it names a call that no tool
 * message after it answers. A tool message answers the nearest assistant message before it that names its call id, as
 * `toolRoundBounds` reads them.
 *
 * @param messages - The messages, oldest first.
 * @param rounds - The tool rounds of `messages`.
 * @returns True when a call of the last round has no result yet.
 */
function lastRoundWaitsForResults(messages: ReadonlyArray<ConversationMessage>, rounds: ToolRoundBounds): boolean {
  const last = messages.length - 1;
  if (last < 0) return false;
  // each call id of the round by the nearest assistant message that names it, and the calls no result answers yet
  const callerOf = new Map<string, number>();
  const unanswered = new Set<string>();
  for (let index = rounds.start[last]; index <= last; index += 1) {
    const message = messages[index];
    const calls = message.role === MessageRole.ASSISTANT ? message.tool_calls : undefined;
    if (Array.isArray(calls) && calls.length > 0) {
      for (const call of calls) {
        const callId = call?.id;
        if (typeof callId === 'string' && callId) {
          callerOf.set(callId, index);
          unanswered.add(`${index} ${callId}`);
        }
      }
    } else if (message.role === MessageRole.TOOL && typeof message.tool_call_id === 'string') {
      const caller = callerOf.get(message.tool_call_id);
      if (caller !== undefined) unanswered.delete(`${caller} ${message.tool_call_id}`);
    }
  }
  return unanswered.size > 0;
}

/**
 * The messages a summary can take its chunk from: those after the first `headCount` and before the last `tailCount`,
 * each cut moved to keep a tool round whole, as `cutsKeepingToolRounds` moves it. A round that ends `messages` and
 * waits for a result stays out too, as a tail of one or more keeps it: its results are recorded later, and a summary of
 * its call would leave them without it. The runtime records nothing after a pause's call until each of its calls is
 * answered (a new turn answers them as not run before it records its input), so a round that waits is the last one.
 * A call followed by other messages before its results, which no provider accepts and the runtime never records, is
 * cut as any other round: a cut cannot tell a call still waiting from one never answered, which a conversation stored
 * before pauses were answered can hold, and holding such calls out of every cut would keep them for good.
 *
 * @param messages - The messages, oldest first.
 * @param headCount - How many of the first messages to keep.
 * @param tailCount - How many of the last messages to keep.
 * @param rounds - The tool rounds of `messages`, when the caller has them.
 * @returns `start`, the index of the first message a summary can take, and `end`, the index after the last. None when
 * `end` is not after `start`.
 */
function summaryMiddle(
  messages: ReadonlyArray<ConversationMessage>,
  headCount: number,
  tailCount: number,
  rounds: ToolRoundBounds = toolRoundBounds(messages),
): { start: number; end: number } {
  const { headEnd, tailStart } = cutsKeepingToolRounds(messages, headCount, tailCount, rounds);
  const end = lastRoundWaitsForResults(messages, rounds)
    ? Math.min(tailStart, rounds.start[messages.length - 1])
    : tailStart;
  return { start: headEnd, end };
}

/**
 * Where a trim cuts a message list: it keeps the messages before `headEnd`, the summaries at `summaryIndexes`, in their
 * order, and the messages from `tailStart` on.
 */
interface TrimCuts {
  headEnd: number;
  summaryIndexes: number[];
  tailStart: number;
}

/**
 * The messages a trim keeps, in their order.
 *
 * @param messages - The messages, oldest first.
 * @param cuts - Where the trim cuts them.
 * @returns The kept messages.
 */
function keptByTrim<T>(messages: ReadonlyArray<T>, cuts: TrimCuts): T[] {
  return [
    ...messages.slice(0, cuts.headEnd),
    ...cuts.summaryIndexes.map((index) => messages[index]),
    ...messages.slice(cuts.tailStart),
  ];
}

/**
 * A history setting read as a number of messages: the whole part of the number it reads as, never below 0, and
 * `fallback` when it reads as none. A number, or a string that holds one, reads as that number; anything else (given
 * as undefined, null, a blank string, NaN, or a value of another type) reads as none, since `Number()` would read null,
 * a blank string and false as 0.
 *
 * @param value - The setting.
 * @param fallback - The setting's default.
 * @returns The number of messages.
 */
function messageCount(value: unknown, fallback: number): number {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return fallback;
  const count = Number(value);
  return Number.isNaN(count) ? fallback : Math.max(0, Math.floor(count));
}

/**
 * Whether `message` is a tool call (an assistant message that names calls) or a tool result.
 *
 * @param message - The message.
 * @returns True for a call or a result.
 */
function isCallOrResult(message: ConversationMessage): boolean {
  return (
    message.role === MessageRole.TOOL ||
    (message.role === MessageRole.ASSISTANT && Array.isArray(message.tool_calls) && message.tool_calls.length > 0)
  );
}

/**
 * Configuration for the ConversationContext, defining its behavior and limits. Each of the four counts of messages
 * (`maxHistoryLengthMessages`, `messagesToKeepVerbatimTail`, `messagesToKeepVerbatimHead`, `summarizationChunkSize`)
 * counts the whole part of the number it reads as, never below 0 (2 for `summarizationChunkSize`), and one that reads
 * as none (given as undefined, null, a blank string, NaN, or a value that is neither a number nor a string) keeps its
 * default.
 * @interface ConversationContextConfig
 * @property {number} [maxHistoryLengthMessages=100] - The number of messages the history keeps: past it, the oldest messages after the first `messagesToKeepVerbatimHead` are dropped, or summarized with `enableAutomaticSummarization`, and the summary right after those first messages and the last summary after them are kept with them. A tool round the kept messages reach into is kept whole, past this number when it has to be. 0 sets no limit: the history keeps every message.
 * @property {boolean} [enableAutomaticSummarization=false] - If true, attempts to summarize older parts of the conversation when history exceeds limits. Requires `utilityAI`.
 * @property {number} [messagesToKeepVerbatimTail=10] - Number of most recent messages to always keep verbatim (not summarized), more when the oldest of them is part of a tool round. A tool round that ends the history and waits for a result is not summarized either, with a tail of 0 too.
 * @property {number} [messagesToKeepVerbatimHead=2] - Number of earliest messages (e.g., system prompts, initial user query) to always keep verbatim, more when the last of them is part of a tool round.
 * @property {number} [summarizationChunkSize=20] - Number of messages to group for a single summarization pass, at least 2 (a summary takes the place of the messages it summarizes, so fewer could not shorten the history), more when the last of them is part of a tool round: the round is summarized whole.
 * @property {SummarizationOptions} [summarizationOptions] - Default options for the summarization process.
 * @property {IUtilityAI} [utilityAI] - Optional. An instance of `IUtilityAI` used for summarization and other NLP tasks.
 * @property {string} [defaultLanguage='en-US'] - Default language (BCP-47) for context-sensitive operations if not otherwise specified.
 * @property {string} [userId] - Optional. The ID of the user associated with this conversation.
 * @property {string} [gmiInstanceId] - Optional. The ID of the GMI instance managing this conversation.
 * @property {string} [activePersonaId] - Optional. The ID of the persona active in this conversation.
 */
export interface ConversationContextConfig {
  maxHistoryLengthMessages?: number;
  enableAutomaticSummarization?: boolean;
  messagesToKeepVerbatimTail?: number;
  messagesToKeepVerbatimHead?: number;
  summarizationChunkSize?: number;
  summarizationOptions?: SummarizationOptions;
  utilityAI?: IUtilityAI;
  defaultLanguage?: string;
  userId?: string;
  gmiInstanceId?: string;
  activePersonaId?: string;
}

const turnRecordKey = '__agentosPausedTurn';

/**
 * @class ConversationContext
 * @description Manages the messages, metadata, and operational state for a single conversation.
 * It ensures that conversation history is handled efficiently, including potential summarization
 * to manage context length, and provides a structured way to access and modify conversation-related data.
 */
export class ConversationContext {
  /**
   * Unique identifier for this conversation session.
   * @public
   * @readonly
   * @type {string}
   */
  public readonly sessionId: string;

  /**
   * Timestamp (Unix epoch in milliseconds) of when this context was created.
   * @public
   * @readonly
   * @type {number}
   */
  public readonly createdAt: number;

  /**
   * Array holding all messages in the conversation, ordered by timestamp.
   * @private
   * @type {ConversationMessage[]}
   */
  private messages: ConversationMessage[];

  /**
   * Readonly configuration applied to this context instance.
   * @private
   * @readonly
   * @type {Required<ConversationContextConfig>}
   */
  private readonly config: Required<ConversationContextConfig>;

  /**
   * A key-value store for arbitrary metadata associated with this conversation session.
   * @private
   * @type {Record<string, any>}
   */
  private sessionMetadata: Record<string, any>;

  // The conversation uses the undefined key. An append-only message uses its own id.
  #turnRecords = new Map<string | undefined, { live: unknown; stored?: unknown }>();

  /**
   * Optional instance of a utility AI service for tasks like summarization.
   * @private
   * @readonly
   * @type {IUtilityAI | undefined}
   */
  private readonly utilityAI?: IUtilityAI;

  /**
   * A lock to prevent concurrent summarization operations on the same context.
   * @private
   * @type {boolean}
   */
  private isSummarizing: boolean = false;

  /**
   * The passes of `manageHistoryLength()` that found a summary being made. Each runs once it is made, so the messages
   * recorded meanwhile get the passes they started: the pass that made the summary runs them, and leaves the rest to
   * one that starts another summary before they have all run.
   * @private
   * @type {number}
   */
  private deferredHistoryPasses: number = 0;

  /**
   * Creates an instance of ConversationContext.
   *
   * @constructor
   * @param {string} [sessionId] - Optional. A specific ID for this conversation session. If not provided, a UUID will be generated.
   * @param {Partial<ConversationContextConfig>} [config={}] - Optional. Configuration overrides for this context. Defaults will be applied.
   * @param {ConversationMessage[]} [initialMessages=[]] - Optional. An array of messages to pre-populate the context.
   * @param {Record<string, any>} [initialMetadata={}] - Optional. Initial key-value metadata for the session.
   */
  constructor(
    sessionId?: string,
    config: Partial<ConversationContextConfig> = {},
    initialMessages: ConversationMessage[] = [],
    initialMetadata: Record<string, any> = {}
  ) {
    this.sessionId = sessionId || `conv_ctx_${uuidv4()}`;
    this.createdAt = Date.now();

    this.messages = initialMessages.map(m => ({
      ...m,
      id: m.id || `msg_${uuidv4()}`,
      timestamp: m.timestamp || Date.now(),
    }));

    const defaultConfig: Required<Omit<ConversationContextConfig, 'utilityAI' | 'userId' | 'gmiInstanceId' | 'activePersonaId'>> & Partial<Pick<ConversationContextConfig, 'utilityAI' | 'userId' | 'gmiInstanceId' | 'activePersonaId'>> = {
      maxHistoryLengthMessages: DEFAULT_MAX_HISTORY_MESSAGES,
      enableAutomaticSummarization: false,
      messagesToKeepVerbatimTail: DEFAULT_VERBATIM_TAIL_COUNT,
      messagesToKeepVerbatimHead: DEFAULT_VERBATIM_HEAD_COUNT,
      summarizationChunkSize: DEFAULT_SUMMARIZATION_CHUNK_SIZE,
      summarizationOptions: { ...DEFAULT_SUMMARIZATION_OPTIONS },
      defaultLanguage: 'en-US',
    };
    
    this.config = {
        ...defaultConfig,
        ...config,
        summarizationOptions: { // Ensure deep merge for nested config objects
            ...defaultConfig.summarizationOptions,
            ...(config.summarizationOptions || {}),
        },
    } as Required<ConversationContextConfig>;
    // The history's cuts index the messages with these settings, so each is read as a whole number of messages, and a
    // setting given as undefined, which the spread above puts in place of its default, keeps the default. A summary
    // takes the place of the messages it summarizes, so its chunk is two messages or more: a summary of fewer would
    // leave the history as long as it was, or make it longer.
    this.config.maxHistoryLengthMessages = messageCount(this.config.maxHistoryLengthMessages, DEFAULT_MAX_HISTORY_MESSAGES);
    this.config.messagesToKeepVerbatimTail = messageCount(this.config.messagesToKeepVerbatimTail, DEFAULT_VERBATIM_TAIL_COUNT);
    this.config.messagesToKeepVerbatimHead = messageCount(this.config.messagesToKeepVerbatimHead, DEFAULT_VERBATIM_HEAD_COUNT);
    this.config.summarizationChunkSize = Math.max(
      MIN_SUMMARIZATION_CHUNK_SIZE,
      messageCount(this.config.summarizationChunkSize, DEFAULT_SUMMARIZATION_CHUNK_SIZE),
    );

    this.utilityAI = this.config.utilityAI; // Use the one from the fully merged config
    this.sessionMetadata = { ...initialMetadata };
    this.restoreRecord(this.sessionMetadata);
    for (const message of this.messages) {
      if (message.metadata && turnRecordKey in message.metadata) {
        message.metadata = { ...message.metadata };
        this.restoreRecord(message.metadata, message.id);
      }
    }

    // Set well-known metadata from config if present
    if (this.config.userId) this.sessionMetadata.userId = this.config.userId;
    if (this.config.gmiInstanceId) this.sessionMetadata.gmiInstanceId = this.config.gmiInstanceId;
    if (this.config.activePersonaId) this.sessionMetadata.activePersonaId = this.config.activePersonaId;
    if (this.config.defaultLanguage && !this.sessionMetadata.currentLanguage) {
      this.sessionMetadata.currentLanguage = this.config.defaultLanguage;
    }
    
    this.sessionMetadata['_lastAccessed'] = this.createdAt; // Initialize last accessed time

    if (this.config.enableAutomaticSummarization && !this.utilityAI) {
      console.warn(`ConversationContext: Automatic summarization is enabled, but no IUtilityAI service was provided. Summarization will be disabled for this context.`);
      // Update the effective configuration for this instance
      (this.config as { -readonly [K in keyof Required<ConversationContextConfig>]: Required<ConversationContextConfig>[K] }).enableAutomaticSummarization = false;
    }
  }

  private restoreRecord(metadata: Record<string, unknown>, messageId?: string): void {
    const record = metadata[turnRecordKey];
    if (record !== undefined) this.setTurnRecord(record, record, messageId);
    delete metadata[turnRecordKey];
  }

  /** The record to continue in this process. @internal */
  getTurnRecord(messageId?: string): unknown {
    return this.#turnRecords.get(messageId)?.live;
  }

  /** Keep the live record and, when persistence is enabled, the copy for the store. @internal */
  setTurnRecord(live: unknown, stored?: unknown, messageId?: string): void {
    // With the conversation's pause over, no message waits for its record either. An append-only row keeps its own.
    if (live === undefined && messageId === undefined) this.#turnRecords.clear();
    else if (live === undefined) this.#turnRecords.delete(messageId);
    else if (messageId === undefined || this.messages.some(message => message.id === messageId)) {
      this.#turnRecords.set(messageId, { live, stored });
    }
  }

  private discardRemovedRecords(): void {
    if (!this.#turnRecords.size) return;
    const kept = new Set(this.messages.map(message => message.id));
    for (const id of this.#turnRecords.keys()) {
      if (id !== undefined && !kept.has(id)) this.#turnRecords.delete(id);
    }
  }

  /** Restore the messages and metadata if a single conversation write fails. @internal */
  checkpoint(): () => void {
    const messages = this.messages.map(message => ({ ...message }));
    const metadata = { ...this.sessionMetadata };
    const records = new Map(this.#turnRecords);
    return () => {
      this.#turnRecords = records;
      this.messages = messages;
      this.sessionMetadata = metadata;
    };
  }

  /**
   * Adds a new message to the conversation history.
   * The message is created using `createConversationMessage` to ensure default fields like `id` and `timestamp` are set.
   * After adding, it asynchronously triggers history management (truncation/summarization).
   *
   * @public
   * @param {Omit<ConversationMessage, 'id' | 'timestamp'>} messageData - The data for the new message, excluding `id` and `timestamp` which will be auto-generated.
   * @returns {Readonly<ConversationMessage>} A readonly version of the newly added message.
   */
  public addMessage(messageData: Omit<ConversationMessage, 'id' | 'timestamp'>): Readonly<ConversationMessage> {
    const newMessage = createConversationMessage(messageData.role, messageData.content, messageData);
    this.messages.push(newMessage);
    this.sessionMetadata['_lastAccessed'] = Date.now();

    // Asynchronously manage history length to avoid blocking the addMessage call.
    this.manageHistoryLength().catch(error => {
      console.error(`ConversationContext: Error during background history management after adding message:`, error);
      // Fallback to simple truncation if manageHistoryLength fails critically
      if (this.messages.length > this.config.maxHistoryLengthMessages) {
        this.truncateHistorySimple(this.config.maxHistoryLengthMessages);
      }
    });
    return Object.freeze({ ...newMessage });
  }

  /**
   * Retrieves a portion of the conversation history, optionally limited and filtered.
   * Returns readonly copies of the messages to prevent external modification.
   *
   * With `limit`, the newest `limit` messages. Without it, the messages a trim to `maxHistoryLengthMessages` keeps:
   * the first `messagesToKeepVerbatimHead`, the summary right after them and the last summary after them, and the
   * newest, `maxHistoryLengthMessages` in all, or every message when it is 0. Providers refuse a tool call without its
   * result and a tool result without its call, so neither cut falls inside a tool round (an assistant message that
   * names tool calls, the tool messages that answer them and anything between): a round the returned messages reach
   * into is returned whole, past the limit when it has to be, as the prompt engine's token trim keeps a round it cannot
   * drop.
   *
   * @public
   * @param {number} [limit] - Optional. The number of recent messages to return, more when the oldest of them is part of a tool round. Without it, the messages a trim to `config.maxHistoryLengthMessages` keeps.
   * @param {MessageRole[]} [excludeRoles] - Optional. An array of message roles to exclude from the returned history. A tool round that loses a call or a result to them loses its other calls and results too, since a provider refuses a call without its results and a result without its call. The other messages are the ones counted.
   * @returns {ReadonlyArray<Readonly<ConversationMessage>>} A readonly array of readonly message objects.
   */
  public getHistory(limit?: number, excludeRoles?: MessageRole[]): ReadonlyArray<Readonly<ConversationMessage>> {
    this.sessionMetadata['_lastAccessed'] = Date.now();
    let effectiveMessages = this.messages;
    if (excludeRoles && excludeRoles.length > 0) {
      const rolesToExclude = new Set(excludeRoles);
      // A call left out would leave its results without it and a result left out its call, so a tool round that loses
      // a call or a result loses its other calls and results too. A message of another role leaves the round whole.
      const rounds = toolRoundBounds(this.messages);
      const brokenRounds = new Set<number>();
      this.messages.forEach((message, index) => {
        if (rolesToExclude.has(message.role) && isCallOrResult(message) && rounds.start[index] < rounds.end[index]) {
          brokenRounds.add(rounds.start[index]);
        }
      });
      effectiveMessages = this.messages.filter(
        (message, index) =>
          !rolesToExclude.has(message.role) && !(isCallOrResult(message) && brokenRounds.has(rounds.start[index])),
      );
    }
    let returned = effectiveMessages;
    if (limit !== undefined && limit > 0) {
      // the newest `limit` messages, from the first message of a tool round they reach into
      const count = Math.floor(limit);
      if (count > 0 && count < effectiveMessages.length) {
        returned = effectiveMessages.slice(toolRoundBounds(effectiveMessages).start[effectiveMessages.length - count]);
      }
    } else if (this.config.maxHistoryLengthMessages > 0) {
      const cuts = this.trimCuts(effectiveMessages, this.config.maxHistoryLengthMessages);
      if (cuts.headEnd < cuts.tailStart) returned = keptByTrim(effectiveMessages, cuts);
    }

    // Ensure both array and its elements are treated as readonly
    return Object.freeze(
        returned.map(m => Object.freeze({ ...m }) as Readonly<ConversationMessage>)
    ) as ReadonlyArray<Readonly<ConversationMessage>>;
  }

  /**
   * Retrieves all messages in the conversation.
   * Returns readonly copies to prevent external modification.
   *
   * @public
   * @returns {ReadonlyArray<Readonly<ConversationMessage>>} A readonly array of all readonly message objects.
   */
  public getAllMessages(): ReadonlyArray<Readonly<ConversationMessage>> {
    this.sessionMetadata['_lastAccessed'] = Date.now();
    return Object.freeze(
        this.messages.map(m => Object.freeze({ ...m }) as Readonly<ConversationMessage>)
    ) as ReadonlyArray<Readonly<ConversationMessage>>;
  }

  /**
   * Retrieves a specific message by its unique ID.
   *
   * @public
   * @param {string} messageId - The ID of the message to retrieve.
   * @returns {Readonly<ConversationMessage> | undefined} A readonly copy of the message if found, otherwise `undefined`.
   */
  public getMessageById(messageId: string): Readonly<ConversationMessage> | undefined {
    this.sessionMetadata['_lastAccessed'] = Date.now();
    const message = this.messages.find(m => m.id === messageId);
    return message ? Object.freeze({ ...message }) : undefined;
  }

  /**
   * Retrieves the most recent message in the conversation.
   *
   * @public
   * @returns {Readonly<ConversationMessage> | undefined} A readonly copy of the last message, or `undefined` if the history is empty.
   */
  public getLastMessage(): Readonly<ConversationMessage> | undefined {
    this.sessionMetadata['_lastAccessed'] = Date.now();
    return this.messages.length > 0 ? Object.freeze({ ...this.messages[this.messages.length - 1] }) : undefined;
  }

  /**
   * Replaces a message's content in place, keeping its id, role and time. For a reply an output guardrail rewrote or
   * replaced after it was stored: the history then holds what the person saw. Metadata given is merged over the
   * message's own. False when no message has the id.
   *
   * @public
   */
  public replaceMessageContent(messageId: string, content: ConversationMessage['content'], metadata?: Partial<NonNullable<ConversationMessage['metadata']>>): boolean {
    const message = this.messages.find(m => m.id === messageId);
    if (!message) return false;
    message.content = content;
    if (metadata) message.metadata = { ...(message.metadata ?? {}), ...metadata };
    this.sessionMetadata['_lastAccessed'] = Date.now();
    return true;
  }

  /**
   * Calculates the current "turn number" based on the count of user messages.
   * This can be a simple proxy for conversation length from the user's perspective.
   *
   * @public
   * @returns {number} The number of messages with `role: MessageRole.USER`.
   */
  public getTurnNumber(): number {
    return this.messages.filter(msg => msg.role === MessageRole.USER).length;
  }

  /**
   * Clears the conversation history, with options to preserve certain messages or metadata.
   *
   * @public
   * @param {object} [options] - Options for clearing the history.
   * @param {boolean} [options.keepMetadata=true] - If true, session metadata is preserved. Otherwise, it's reset to essential defaults.
   * @param {boolean} [options.keepSystemMessages=true] - If true, messages with `role: MessageRole.SYSTEM` are preserved.
   * @param {ConversationMessage[]} [options.messagesToKeep=[]] - An array of specific message objects to preserve.
   * @returns {void}
   */
  public clearHistory(options: { keepMetadata?: boolean; keepSystemMessages?: boolean; messagesToKeep?: ConversationMessage[] } = {}): void {
    const { keepMetadata = true, keepSystemMessages = true, messagesToKeep = [] } = options;
    
    const preservedMessages: ConversationMessage[] = [...messagesToKeep];
    if (keepSystemMessages) {
      this.messages.forEach(m => {
        if (m.role === MessageRole.SYSTEM && !preservedMessages.find(pm => pm.id === m.id)) {
          preservedMessages.push(m);
        }
      });
    }
    // Use a Map to ensure uniqueness by ID if messagesToKeep and system messages overlap
    this.messages = [...new Map(preservedMessages.map(item => [item.id, item])).values()];
    this.messages.sort((a,b) => a.timestamp - b.timestamp); // Ensure messages remain sorted

    this.discardRemovedRecords();
    if (!keepMetadata) {
      this.#turnRecords.delete(undefined);
      const essentialMetadataKeys = ['userId', 'gmiInstanceId', 'activePersonaId', 'currentLanguage', '_lastAccessed'];
      const newMetadata: Record<string, any> = {};
      for(const key of essentialMetadataKeys) {
          if(this.sessionMetadata[key] !== undefined) {
              newMetadata[key] = this.sessionMetadata[key];
          }
      }
      // Ensure core config-derived metadata is preserved if it was initially set
      if (this.config.userId) newMetadata.userId = this.config.userId;
      if (this.config.gmiInstanceId) newMetadata.gmiInstanceId = this.config.gmiInstanceId;
      if (this.config.activePersonaId) newMetadata.activePersonaId = this.config.activePersonaId;
      if (this.config.defaultLanguage && !newMetadata.currentLanguage) newMetadata.currentLanguage = this.config.defaultLanguage;
      
      this.sessionMetadata = newMetadata;
    }
    this.sessionMetadata['_lastAccessed'] = Date.now();
    console.log(`ConversationContext: History cleared with options. New message count: ${this.messages.length}. Metadata kept: ${keepMetadata}.`);
  }

  /**
   * Sets a custom metadata key-value pair for the session.
   * If `value` is `undefined`, the key is removed.
   *
   * @public
   * @param {string} key - The metadata key.
   * @param {any} value - The metadata value. Use `undefined` to delete the key.
   * @returns {void}
   */
  public setMetadata(key: string, value: any): void {
    if (value === undefined) {
      delete this.sessionMetadata[key];
    } else {
      this.sessionMetadata[key] = value;
    }
    this.sessionMetadata['_lastAccessed'] = Date.now();
  }

  /**
   * Retrieves a metadata value by its key.
   *
   * @public
   * @param {string} key - The metadata key.
   * @returns {any | undefined} The metadata value, or `undefined` if the key does not exist.
   */
  public getMetadata(key: string): any | undefined {
    return this.sessionMetadata[key];
  }

  /**
   * Retrieves the session metadata as a readonly object, without what belongs to the runtime alone.
   *
   * @public
   * @returns {Readonly<Record<string, any>>} A readonly copy of the session metadata.
   */
  public getAllMetadata(): Readonly<Record<string, any>> {
    return Object.freeze({ ...this.sessionMetadata });
  }

  /**
   * Manages the length of the conversation history.
   * If `enableAutomaticSummarization` is true and a `utilityAI` service is available,
   * it attempts to summarize older messages. Otherwise, it falls back to simple truncation.
   * This method is called asynchronously after each new message is added.
   *
   * A summary replaces a chunk of the messages between the first `messagesToKeepVerbatimHead` and the newest
   * `messagesToKeepVerbatimTail`. None of the three ends inside a tool round: a round the head or the tail reaches into
   * stays whole there, and a round the chunk reaches into is summarized whole, past `summarizationChunkSize`. A round
   * that ends the history and waits for a result stays out of the chunk, with a tail of 0 too: a summary of its call
   * would leave the results recorded later without it. The summary takes the chunk's place, so a message recorded while
   * the summary is made stays after it. The summary of a history cleared meanwhile is dropped, and so is one whose
   * chunk a result recorded meanwhile reaches into (a result for a call in the chunk, recorded after other messages):
   * the pass that result started keeps the round whole. A summary whose chunk holds a message rewritten meanwhile (an
   * output guardrail rewrites a stored reply through `replaceMessageContent()`) is dropped too, and made again from the
   * message as it is. A history still past its limit with too few messages left for another chunk, the ones
   * recorded meanwhile counted in, is trimmed, and the trim keeps this summary, and the last summary after it when a
   * conversation loaded from storage holds one. One with enough left for another chunk waits for the next pass. A pass
   * that finds a summary being made runs once it is made, so the messages recorded meanwhile, after a clear too, get
   * their passes; a summary started before they have all run takes the rest.
   *
   * @private
   * @async
   * @returns {Promise<void>}
   */
  private async manageHistoryLength(): Promise<void> {
    // A limit of 0 keeps every message, as getHistory() returns them all.
    if (this.config.maxHistoryLengthMessages <= 0 || this.messages.length <= this.config.maxHistoryLengthMessages) {
      return; // No limit, or already within limits
    }
    if (this.isSummarizing) {
      // A summary is being made: this pass runs once it is made.
      this.deferredHistoryPasses += 1;
      return;
    }

    if (this.config.enableAutomaticSummarization && this.utilityAI) {
      this.isSummarizing = true;
      try {
        const headCount = Math.max(0, this.config.messagesToKeepVerbatimHead);
        const tailCount = Math.max(0, this.config.messagesToKeepVerbatimTail);

        // If keeping head/tail already satisfies max length, or not enough messages to summarize meaningfully
        if (headCount + tailCount >= this.config.maxHistoryLengthMessages || this.messages.length < headCount + tailCount + MIN_MESSAGES_FOR_SUMMARIZATION_ATTEMPT) {
          this.truncateHistorySimple(this.config.maxHistoryLengthMessages);
          return; // Exit after simple truncation
        }
        
        // Ensure there's a middle section to process. It starts after the kept head and ends before the kept tail, each
        // moved to keep a tool round whole, and before a round that ends the history and waits for a result.
        const messages = this.messages;
        const rounds = toolRoundBounds(messages);
        const { start: middleSectionStartIndex, end: middleSectionEndIndex } = summaryMiddle(messages, headCount, tailCount, rounds);
        if (middleSectionStartIndex >= middleSectionEndIndex) {
             this.truncateHistorySimple(this.config.maxHistoryLengthMessages); // Not enough messages for a middle section
             return;
        }

        const middleSectionLength = middleSectionEndIndex - middleSectionStartIndex;

        if (middleSectionLength >= this.config.summarizationChunkSize && middleSectionLength >= MIN_MESSAGES_FOR_SUMMARIZATION_ATTEMPT) {
          // The chunk ends where its last message's tool round ends. No round crosses the middle section's end, so the
          // chunk stays inside the middle section.
          const chunkEndIndex = rounds.end[middleSectionStartIndex + this.config.summarizationChunkSize - 1] + 1;
          const messagesToSummarize = messages.slice(middleSectionStartIndex, chunkEndIndex);
          // what the summary reads of each message, to tell whether one is rewritten while it is made
          const summarizedContents = messagesToSummarize.map((m) => m.content);
          const textToSummarize = messagesToSummarize
            .map(m => `${m.name || m.role}: ${typeof m.content === 'string' ? m.content : (m.tool_calls ? '[Tool Call Invoked]' : '[Structured Content]')}`)
            .join('\n\n');

          const summaryContent = await this.utilityAI.summarize(textToSummarize, this.config.summarizationOptions);

          // A history cleared while the summary was made no longer holds the messages it summarizes.
          if (this.messages !== messages) {
            console.log(`ConversationContext: Summary of ${messagesToSummarize.length} messages dropped: the history was cleared while it was made.`);
            return;
          }
          // A result recorded meanwhile for a call in the chunk, after other messages, ends the call's round past the
          // chunk: the summary would leave the result without its call. It is dropped, and the pass the result
          // started, which found this one making the summary, runs once the lock is released.
          if (toolRoundBounds(messages).end[chunkEndIndex - 1] >= chunkEndIndex) {
            console.log(`ConversationContext: Summary of ${messagesToSummarize.length} messages dropped: a tool result recorded while it was made answers a call in its chunk.`);
            return;
          }
          // A message of the chunk rewritten meanwhile (an output guardrail rewrites a stored reply) is no longer what
          // the summary read, and a summary of what it held could keep what the rewrite removed. The summary is
          // dropped, and a pass of its own makes it again from the message as it is once the lock is released.
          if (messagesToSummarize.some((m, index) => m.content !== summarizedContents[index])) {
            console.log(`ConversationContext: Summary of ${messagesToSummarize.length} messages dropped: a message of its chunk was rewritten while it was made, so it is made again.`);
            this.deferredHistoryPasses += 1;
            return;
          }

          const summaryMessageOptions: Partial<Omit<ConversationMessage, "id" | "timestamp" | "role" | "content">> = {
            // timestamp is removed from options, createConversationMessage will set it.
            originalMessagesSummarizedCount: messagesToSummarize.length,
            metadata: {
              source: 'automatic_history_summary',
              modificationInfo: {
                strategy: 'summarized',
                originalMessageCount: messagesToSummarize.length,
              },
              summarizedMessageIds: messagesToSummarize.map(m => m.id),
            } as MessageMetadata, // Cast to MessageMetadata
          };

          const summaryMessage = createConversationMessage(MessageRole.SUMMARY, summaryContent, summaryMessageOptions);

          // The summary takes the chunk's place. While it was made the history could only grow, so the messages after
          // the chunk, with any recorded meanwhile, stay as they are.
          this.messages = [...messages.slice(0, middleSectionStartIndex), summaryMessage, ...messages.slice(chunkEndIndex)];
          this.discardRemovedRecords();
          console.log(`ConversationContext: History summarized. New length: ${this.messages.length}.`);

          if (this.messages.length > this.config.maxHistoryLengthMessages) {
            // The messages between the summary and the kept tail, the ones recorded meanwhile counted in. Too few for
            // another chunk are trimmed, and the trim keeps this summary. Enough for one wait for the next pass: the
            // one the next message starts, or one that found this pass making the summary.
            const remainingMiddleLength =
              summaryMiddle(this.messages, headCount, tailCount).end - (middleSectionStartIndex + 1);
            if (remainingMiddleLength < MIN_MESSAGES_FOR_SUMMARIZATION_ATTEMPT || remainingMiddleLength < this.config.summarizationChunkSize) {
              this.truncateHistorySimple(this.config.maxHistoryLengthMessages);
            }
          }
        } else {
          this.truncateHistorySimple(this.config.maxHistoryLengthMessages);
        }
      } catch (error: any) {
        console.error(`ConversationContext: Summarization failed: ${error.message}. Falling back to simple truncation.`, error);
        this.truncateHistorySimple(this.config.maxHistoryLengthMessages);
      } finally {
        this.isSummarizing = false;
        // The passes that found this one making its summary run now, one after another, on the history as it is: the
        // messages recorded meanwhile, after a clear too, get the passes they started. A message recorded between two
        // of them can start a summary of its own, and each pass left would find it being made, count itself again
        // and return at once, round after round on microtasks alone, so its reply could never arrive. They are left
        // to the pass making that summary, which runs them once it is made.
        while (this.deferredHistoryPasses > 0 && !this.isSummarizing) {
          this.deferredHistoryPasses -= 1;
          await this.manageHistoryLength();
        }
      }
    } else {
      this.truncateHistorySimple(this.config.maxHistoryLengthMessages);
    }
  }

  /**
   * Where a trim to `targetMessageCount` messages cuts `messages`: it keeps the first `messagesToKeepVerbatimHead` (at
   * most `targetMessageCount`), the summary right after them and the last summary after them, and the newest that fill
   * the rest. The head and the newest keep a tool round they reach into whole. A summary pass puts its summary right
   * after the first messages, and each pass summarizes the one before it there. A conversation loaded from storage
   * holds each stored summary where its own time sorts it, after the messages it replaced, and its last one stands for
   * the ones stored before it; a pass on it starts a summary of its own right after the first messages, from messages
   * the stored ones may not all stand for. So the two can stand for different messages the trim leaves out, and each
   * that is not among the newest takes the place of the oldest of them, as long as one of those is still kept: the last
   * summary alone when both do not fit. A summary is neither a call nor a result, so it is kept alone wherever it sits.
   *
   * @private
   */
  private trimCuts(messages: ReadonlyArray<ConversationMessage>, targetMessageCount: number): TrimCuts {
    const headCount = Math.max(0, Math.min(this.config.messagesToKeepVerbatimHead, targetMessageCount));
    const tailCount = Math.max(0, targetMessageCount - headCount);
    if (headCount + tailCount >= messages.length) {
      return { headEnd: messages.length, summaryIndexes: [], tailStart: messages.length };
    }
    const rounds = toolRoundBounds(messages);
    const cuts = cutsKeepingToolRounds(messages, headCount, tailCount, rounds);
    // the summary right after the head and the last summary after it
    const summaries: number[] = [];
    if (messages[cuts.headEnd]?.role === MessageRole.SUMMARY) summaries.push(cuts.headEnd);
    for (let index = messages.length - 1; index > cuts.headEnd; index -= 1) {
      if (messages[index].role === MessageRole.SUMMARY) {
        summaries.push(index);
        break;
      }
    }
    // Both summaries when they fit, else the last one alone. Each summary before the newest keeps one fewer of them,
    // while one of them is still kept. Neither cut moves before a summary: the head's end stays, and the newest start
    // no earlier than before, so keeping fewer of them can only leave a summary before them.
    for (const kept of [summaries, summaries.slice(-1)]) {
      for (let reserved = 0; reserved <= kept.length && tailCount - reserved >= 1; reserved += 1) {
        const next = reserved === 0 ? cuts : cutsKeepingToolRounds(messages, headCount, tailCount - reserved, rounds);
        const before = kept.filter((index) => index < next.tailStart);
        if (before.length <= reserved) {
          return { headEnd: next.headEnd, summaryIndexes: before, tailStart: next.tailStart };
        }
      }
    }
    return { ...cuts, summaryIndexes: [] };
  }

  /**
   * Performs simple truncation of message history from the middle: it keeps the first `messagesToKeepVerbatimHead`
   * messages (at most `targetMessageCount`), the summary right after them and the last summary after them, and the
   * newest that fill the rest of `targetMessageCount`. Each summary stands for messages the trim leaves out, so one
   * that is not among the newest takes the place of the oldest of them, as long as one of those is still kept. A
   * target of 0 keeps every message.
   *
   * Providers refuse a tool call without its result and a tool result without its call, so neither cut falls inside a
   * tool round (an assistant message that names tool calls, the tool messages that answer them and anything between):
   * a round the kept head or the kept newest messages reach into is kept whole. When keeping it whole passes
   * `targetMessageCount`, the round is kept whole anyway and the history holds more messages, as the prompt engine's
   * token trim (`PromptEngine.truncateMessages`) keeps a round it cannot drop. A round in the head stays; a round the
   * newest messages reach into is left out whole by a later trim, once newer messages fill the rest.
   *
   * @private
   * @param {number} targetMessageCount - The number of messages to keep, passed when a tool round stays whole.
   */
  private truncateHistorySimple(targetMessageCount: number): void {
    if (targetMessageCount <= 0 || this.messages.length <= targetMessageCount) {
      return;
    }

    const cuts = this.trimCuts(this.messages, targetMessageCount);
    if (cuts.headEnd < cuts.tailStart) {
      this.messages = keptByTrim(this.messages, cuts);
      this.discardRemovedRecords();
    }

    console.log(`ConversationContext: History truncated simply. New length: ${this.messages.length}. Target: ${targetMessageCount}.`);
  }

  /**
   * Serializes the ConversationContext instance to a JSON-compatible object.
   * The `utilityAI` instance itself is not serialized; its ID might be stored if needed for rehydration.
   * Metadata that belongs to the runtime alone, such as the record of a paused turn, is left out.
   *
   * @public
   * @returns {object} A plain JavaScript object representing the conversation context.
   */
  public toJSON(): object {
    return this.snapshot(false);
  }

  /** Include only the records meant for the conversation store. @internal */
  public toStored() {
    return this.snapshot(true);
  }

  private snapshot(forStore: boolean) {
    const copy = (metadata: Record<string, any>, messageId?: string) => {
      const result = { ...metadata };
      const record = forStore && this.#turnRecords.get(messageId);
      if (record) {
        if (record.stored !== undefined) result[turnRecordKey] = record.stored;
        // A local request can carry the draft in its rationale. It ends with this process.
        else delete result[requestKey];
      }
      return result;
    };
    // Create a copy of config for serialization, excluding the utilityAI instance
    const serializableConfig = { ...this.config };
    delete (serializableConfig as Partial<ConversationContextConfig>).utilityAI; // Remove instance before stringification
    if (this.utilityAI?.utilityId) {
        (serializableConfig as any).utilityAIServiceId = this.utilityAI.utilityId;
    }

    return {
      sessionId: this.sessionId,
      createdAt: this.createdAt,
      messages: this.messages.map(message => ({
        ...message,
        ...((message.metadata || (forStore && this.#turnRecords.has(message.id))) &&
          { metadata: copy(message.metadata ?? {}, message.id) }),
      })),
      config: serializableConfig,
      sessionMetadata: copy(this.sessionMetadata),
    };
  }

  /**
   * Deserializes a JSON object (typically from `toJSON()`) back into a `ConversationContext` instance.
   *
   * @public
   * @static
   * @param {any} jsonData - The plain JavaScript object to deserialize.
   * @param {(serviceId?: string) => IUtilityAI | undefined} [utilityAIProvider] - Optional. A function that can provide
   * an `IUtilityAI` instance based on a stored `utilityAIServiceId`. This allows for re-injecting dependencies.
   * @returns {ConversationContext} A new instance of `ConversationContext`.
   * @throws {GMIError} If `jsonData` is invalid or missing essential fields.
   */
  public static fromJSON(jsonData: any, utilityAIProvider?: (serviceId?: string) => IUtilityAI | undefined): ConversationContext {
    if (!jsonData || typeof jsonData.sessionId !== 'string' || !Array.isArray(jsonData.messages) || typeof jsonData.config !== 'object' || jsonData.config === null) {
      throw new GMIError(
        "Invalid JSON data: Missing essential fields (sessionId, messages, config) for ConversationContext deserialization.",
        GMIErrorCode.VALIDATION_ERROR,
        { providedKeys: Object.keys(jsonData || {}).join(', ') }
      );
    }

    let utilityAIInstance: IUtilityAI | undefined = undefined;
    if (utilityAIProvider && jsonData.config.utilityAIServiceId) {
        utilityAIInstance = utilityAIProvider(jsonData.config.utilityAIServiceId);
    } else if (jsonData.config.utilityAIServiceId && !utilityAIProvider) {
        console.warn(`ConversationContext.fromJSON: Config contained utilityAIServiceId '${jsonData.config.utilityAIServiceId}', but no utilityAIProvider function was given to resolve the instance. Summarization may be unavailable.`);
    }
    
    const configForNewInstance: Partial<ConversationContextConfig> = {
      ...(jsonData.config as Partial<ConversationContextConfig>), // Cast to allow utilityAIServiceId property
      utilityAI: utilityAIInstance,
    };
    // Remove utilityAIServiceId from config object as it's not part of ConversationContextConfig directly
    delete (configForNewInstance as any).utilityAIServiceId;


    const context = new ConversationContext(
      jsonData.sessionId,
      configForNewInstance,
      jsonData.messages as ConversationMessage[], // Assume messages are correctly structured
      jsonData.sessionMetadata || {}
    );

    // Restore read-only properties if they were part of the JSON
    if (typeof jsonData.createdAt === 'number') {
      // This is a bit of a hack to set a readonly property post-construction.
      // It's generally better if all state is reconstructable via constructor or public methods.
      (context as { -readonly [P in 'createdAt']: ConversationContext[P] }).createdAt = jsonData.createdAt;
    }
    return context;
  }

  /**
   * Gets the User ID associated with this conversation context.
   * @public
   * @type {string | undefined}
   */
  public get userId(): string | undefined { return this.sessionMetadata.userId || this.config.userId; }

  /**
   * Gets the GMI Instance ID associated with this conversation context.
   * @public
   * @type {string | undefined}
   */
  public get gmiInstanceId(): string | undefined { return this.sessionMetadata.gmiInstanceId || this.config.gmiInstanceId; }
  
  /**
   * Gets the Active Persona ID associated with this conversation context.
   * @public
   * @type {string | undefined}
   */
  public get activePersonaId(): string | undefined { return this.sessionMetadata.activePersonaId || this.config.activePersonaId; }

  /**
   * Gets the current primary language for the conversation.
   * @public
   * @type {string}
   */
  public get currentLanguage(): string { return this.sessionMetadata.currentLanguage || this.config.defaultLanguage; }
}
