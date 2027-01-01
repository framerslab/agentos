// File: backend/agentos/core/conversation/ConversationManager.ts
/**
 * @fileoverview Manages the lifecycle of ConversationContext instances in AgentOS.
 * Responsible for creating, retrieving, storing (both in-memory and persistently
 * using sql-storage-adapter), and managing active conversation states. It ensures conversations
 * can be rehydrated and maintained across sessions.
 *
 * @module backend/agentos/core/conversation/ConversationManager
 * @see ./ConversationContext.ts
 * @see ../../ai_utilities/IUtilityAI.ts
 * @see @framers/sql-storage-adapter
 */

import { ConversationContext, ConversationContextConfig } from './ConversationContext';
import { ConversationMessage as InternalConversationMessage } from './ConversationMessage';
import { IUtilityAI } from '../../cognition/nlp/ai_utilities/IUtilityAI';
import { uuidv4 } from '../utils/uuid.js';
import { GMIError, GMIErrorCode } from '../utils/errors.js';
import { createLogger } from '../logging/index.js';
import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { initializeStorageTables } from '../storage/tableInitialization.js';
import { isOwner, namedUser, notTheOwner, type OwnedKind } from './conversationOwner.js';
import { OwnerRecords } from './OwnerRecords.js';
import {
  ConversationTableConflictError,
  conversationTableNames,
  resolveConversationTablePrefix,
  ensureConversationTables,
  isPostgresAdapter,
  type ConversationTableNames,
} from './conversationTables';
import {
  insertMessageSql,
  messageFromRow,
  messageRowValues,
  readNumber,
  replaceMessageSql,
  selectMessagesSql,
  updateMessageSql,
  updateMessageValues,
  type ConversationMessageRow,
} from './conversationRows';
import { createContentSafeConsole } from '../logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('conversation');

/**
 * Configuration for the ConversationManager.
 * Defines settings for managing conversation contexts, including persistence options.
 *
 * @interface ConversationManagerConfig
 * @property {Partial<ConversationContextConfig>} [defaultConversationContextConfig] - Default configuration for newly created ConversationContext instances.
 * @property {number} [maxActiveConversationsInMemory=1000] - Maximum number of active conversations to keep in memory. LRU eviction may apply.
 * @property {boolean} [persistenceEnabled=true] - Controls whether storage adapter is used for database persistence of conversations.
 * If true, a StorageAdapter instance must be provided during initialization.
 * @property {string} [tablePrefix=''] - A prefix for the names of the tables conversations are persisted in.
 */
export interface ConversationManagerConfig {
  defaultConversationContextConfig?: Partial<ConversationContextConfig>;
  maxActiveConversationsInMemory?: number;
  /** @deprecated no conversation is closed on a timer; `GMIManager.cleanupInactiveGMIs()` frees the agents of idle sessions. */
  inactivityTimeoutMs?: number;
  persistenceEnabled?: boolean;
  /**
   * When enabled, persistence becomes append-only:
   * - `conversations` and `conversation_messages` rows are never updated or deleted
   * - new messages are inserted once and subsequent saves are idempotent
   *
   * This is intended to support provenance "sealed" mode / immutability guarantees.
   */
  appendOnlyPersistence?: boolean;
  /**
   * A prefix for the names of the two tables conversations are persisted in: `<prefix>conversations` and
   * `<prefix>conversation_messages`, and their indexes. An empty prefix selects the unprefixed tables. Omit the
   * option to detect an existing `agentos_` table or use the unprefixed names. Set it explicitly if both exist.
   * Set one where the storage adapter holds another component's table of either name: a
   * memory Brain on the same database makes a `conversations` table of its own, with other columns, and
   * `SqlStorageAdapter` makes one too. Letters, digits and underscores, starting with a letter or an underscore, at
   * most 32 characters (`'agentos_'`, for one). Changing it on a database that holds conversations leaves them in the
   * tables of the old name. A provenance storage policy that lists the tables it protects lists the prefixed names:
   * `AgentOS.initialize()` refuses one that protects `conversations` or `conversation_messages` and not the table of
   * that kind under the prefix.
   */
  tablePrefix?: string;
  /**
   * Lets any user continue any conversation or session whose id they send. Off by default: a conversation belongs to
   * the user who started it, and a turn from another user is refused with `PERMISSION_DENIED`.
   *
   * Turn it on for a conversation several people hold, such as a group chat, and only where the host has checked that
   * the sender may use the ids: anyone who sends one can then read the conversation too.
   */
  allowSharedConversations?: boolean;
}

/**
 * @class ConversationManager
 * @description Manages ConversationContext instances for AgentOS, handling their
 * creation, retrieval, in-memory caching, and persistent storage via sql-storage-adapter.
 * This class is vital for maintaining conversational state across user sessions and
 * GMI interactions.
 */
export class ConversationManager {
  /**
   * Configuration for the ConversationManager instance.
   * @private
   * @type {Required<ConversationManagerConfig>}
   */
  private config!: Required<ConversationManagerConfig>;

  /**
   * In-memory cache for active ConversationContext instances.
   * Key: Conversation ID (sessionId of ConversationContext).
   * Value: ConversationContext instance.
   * @private
   * @type {Map<string, ConversationContext>}
   */
  private activeConversations: Map<string, ConversationContext>;
  private readonly deletedConversationIds = new Set<string>();

  /**
   * Optional IUtilityAI service instance, passed to ConversationContexts.
   * @private
   * @type {IUtilityAI | undefined}
   */
  private utilityAIService?: IUtilityAI;

  /**
   * Optional StorageAdapter instance for database interaction.
   * @private
   * @type {StorageAdapter | undefined}
   */
  private storageAdapter?: StorageAdapter;

  /** The tables' names, under the configured prefix. */
  private tables: ConversationTableNames = conversationTableNames();

  /** The first named user of each conversation and session: in the database when conversations are kept there. */
  private owners = new OwnerRecords();

  /**
   * Flag indicating if the manager has been successfully initialized.
   * @private
   * @type {boolean}
   */
  private initialized: boolean = false;

  /**
   * Unique identifier for this ConversationManager instance.
   * @public
   * @readonly
   * @type {string}
   */
  public readonly managerId: string;

  /**
   * Constructs a ConversationManager instance.
   * Initialization via `initialize()` is required before use.
   */
  constructor() {
    this.managerId = `conv-mgr-${uuidv4()}`;
    this.activeConversations = new Map();
  }

  /**
   * Initializes the ConversationManager with its configuration and dependencies.
   * This method sets up persistence if enabled and prepares the manager for operation.
   *
   * @public
   * @async
   * @param {ConversationManagerConfig} config - Configuration for the manager.
   * @param {IUtilityAI} [utilityAIService] - Optional IUtilityAI instance, primarily
   * used by ConversationContext instances for features like summarization.
   * @param {StorageAdapter} [storageAdapter] - Optional storage adapter for database persistence.
   * Required if `config.persistenceEnabled` is true.
   * @param schema - The unwrapped adapter for schema coordination and a check of the chosen names before creation.
   * @returns {Promise<void>} A promise that resolves when initialization is complete.
   * @throws {GMIError} If configuration is invalid or dependencies are missing when required:
   * `CONFIGURATION_ERROR` (`SYS_CONFIGURATION_ERROR`) for a `tablePrefix` that is not a plain name, or for a table of
   * either name on the storage adapter that another component made (the message names
   * `conversationManagerConfig.tablePrefix`); `DATABASE_ERROR` (`SYS_DATABASE_ERROR`) when the tables cannot be made.
   */
  public async initialize(
    config: ConversationManagerConfig,
    utilityAIService?: IUtilityAI,
    storageAdapter?: StorageAdapter,
    schema?: { adapter: StorageAdapter; beforeCreate?: (tables: ConversationTableNames) => void },
  ): Promise<void> {
    if (this.initialized) {
      console.warn(`ConversationManager (ID: ${this.managerId}) already initialized. Consider if re-initialization is intended and its effects on state.`);
    }

    // Avoid spreading `config` last because `undefined` values would override defaults.
    this.config = {
      defaultConversationContextConfig: config.defaultConversationContextConfig || {},
      maxActiveConversationsInMemory: config.maxActiveConversationsInMemory ?? 1000,
      inactivityTimeoutMs: config.inactivityTimeoutMs ?? 3600000, // 1 hour
      persistenceEnabled: config.persistenceEnabled ?? true, // Default to true
      appendOnlyPersistence: config.appendOnlyPersistence ?? false,
      tablePrefix: config.tablePrefix ?? '',
      allowSharedConversations: config.allowSharedConversations ?? false,
    };
    try {
      this.tables = conversationTableNames(this.config.tablePrefix);
    } catch (error: any) {
      throw new GMIError(error.message, GMIErrorCode.CONFIGURATION_ERROR, { tablePrefix: this.config.tablePrefix });
    }

    this.utilityAIService = utilityAIService;
    this.storageAdapter = this.config.persistenceEnabled ? storageAdapter : undefined;
    this.owners = new OwnerRecords();

    if (this.config.persistenceEnabled && !this.storageAdapter) {
      console.warn(`ConversationManager (ID: ${this.managerId}): Persistence is enabled in config, but no StorageAdapter was provided. Persistence will be effectively disabled.`);
      this.config.persistenceEnabled = false;
    }

    // Initialize schema if persistence is enabled
    if (this.config.persistenceEnabled && this.storageAdapter) {
      const adapter = this.storageAdapter;
      try {
        const { addedColumns, widenedColumns } = await initializeStorageTables(schema?.adapter ?? adapter, async () => {
          if (config.tablePrefix == null) {
            this.config.tablePrefix = await resolveConversationTablePrefix(adapter);
            this.tables = conversationTableNames(this.config.tablePrefix);
          }
          schema?.beforeCreate?.(this.tables);
          return ensureConversationTables(adapter, this.tables);
        });
        if (addedColumns.length > 0 || widenedColumns > 0) {
          createLogger('ConversationManager').info('Brought the conversation tables up to date', {
            addedColumns: addedColumns.join(','),
            widenedColumns,
          });
        }
        this.owners = new OwnerRecords({ adapter, table: this.tables.owners });
        console.log(`ConversationManager (ID: ${this.managerId}): Schema initialized.`);
      } catch (error: any) {
        if (error instanceof GMIError && error.code === GMIErrorCode.CONFIGURATION_ERROR) throw error;
        if (error instanceof ConversationTableConflictError) {
          throw new GMIError(error.message, GMIErrorCode.CONFIGURATION_ERROR, { table: error.table });
        }
        console.error(`ConversationManager (ID: ${this.managerId}): Failed to initialize schema:`, error);
        throw new GMIError(`Failed to initialize conversation schema.`, GMIErrorCode.DATABASE_ERROR, { underlyingError: error.message });
      }
    }

    this.initialized = true;
    console.log(
      `ConversationManager (ID: ${this.managerId}) initialized. Persistence: ${this.config.persistenceEnabled}. Append-only: ${this.config.appendOnlyPersistence}. Max in-memory: ${this.config.maxActiveConversationsInMemory}.`
    );
  }

  /**
   * Ensures that the manager has been initialized before performing operations.
   * @private
   * @throws {GMIError} If the manager is not initialized.
   */
  private ensureInitialized(): void {
    if (!this.initialized) {
      throw new GMIError("ConversationManager is not initialized. Call initialize() first.", GMIErrorCode.NOT_INITIALIZED, { managerId: this.managerId });
    }
  }

  /**
   * Creates a new conversation context or retrieves an existing one.
   * If `conversationId` is provided:
   * - Tries to find it in the active (in-memory) cache.
   * - If not in cache and persistence is enabled, tries to load from the database.
   * - If not found in DB or persistence disabled, creates a new context with this ID.
   * If no `conversationId` is provided, a new one is generated.
   * Manages in-memory cache size by evicting the oldest conversation if capacity is reached.
   *
   * @public
   * @async
   * @param {string} [conversationId] - Optional ID of an existing conversation. This ID will also be used as the `ConversationContext.sessionId`.
   * @param {string} [userId] - ID of the user the caller acts for. Omit it only in host code that acts for no user: such
   * a call is not checked against the conversation's owner.
   * @param {string} [gmiInstanceId] - ID of the GMI instance this conversation is for.
   * @param {string} [activePersonaId] - ID of the active persona for the conversation.
   * @param {Record<string, any>} [initialMetadata={}] - Initial metadata for a new conversation.
   * @param {Partial<ConversationContextConfig>} [overrideConfig] - Config overrides for a new context.
   * @returns {Promise<ConversationContext>} The created or retrieved ConversationContext.
   * @throws {GMIError} If essential parameters for creating a new context are missing or if an error occurs;
   * `PERMISSION_DENIED` for a conversation of another user, unless `allowSharedConversations` is on.
   */
  public async getOrCreateConversationContext(
    conversationId?: string,
    userId?: string,
    gmiInstanceId?: string,
    activePersonaId?: string,
    initialMetadata: Record<string, any> = {},
    overrideConfig?: Partial<ConversationContextConfig>
  ): Promise<ConversationContext> {
    this.ensureInitialized();
    const effectiveConversationId = conversationId || `conv_${uuidv4()}`;
    this.deletedConversationIds.delete(effectiveConversationId);
    if (userId !== undefined && !this.sharedConversationsAllowed) {
      await this.assertConversationAccess(effectiveConversationId, userId);
      this.assertCallerOwns(await this.owners.claim('conversation', effectiveConversationId, userId), userId);
    }

    const context = this.activeConversations.get(effectiveConversationId);
    if (context) {
      this.assertCallerOwns(context.userId, userId);
      // Update context identifiers if provided and different. These setters should exist on ConversationContext or be handled via setMetadata.
      if (userId && context.getMetadata('userId') !== userId) context.setMetadata('userId', userId);
      if (gmiInstanceId && context.getMetadata('gmiInstanceId') !== gmiInstanceId) context.setMetadata('gmiInstanceId', gmiInstanceId);
      if (activePersonaId && context.getMetadata('activePersonaId') !== activePersonaId) context.setMetadata('activePersonaId', activePersonaId);
      context.setMetadata('_lastAccessed', Date.now());
      return context;
    }

    if (this.config.persistenceEnabled && this.storageAdapter) {
      const loadedContext = await this.loadConversationFromDB(effectiveConversationId);
      // Another turn can have opened the conversation while the database answered.
      const openedMeanwhile = this.activeConversations.get(effectiveConversationId);
      if (openedMeanwhile) this.assertCallerOwns(openedMeanwhile.userId, userId);
      if (loadedContext) {
        this.assertCallerOwns(loadedContext.userId, userId);
        // The first named user to open a visitor's conversation owns it from here, as on the path above.
        if (userId && loadedContext.userId !== userId) loadedContext.setMetadata('userId', userId);
        if (this.activeConversations.size >= this.config.maxActiveConversationsInMemory) {
          await this.evictOldestConversation();
        }
        this.activeConversations.set(effectiveConversationId, loadedContext);
        loadedContext.setMetadata('_lastAccessed', Date.now());
        return loadedContext;
      }
    }

    const contextConfig: ConversationContextConfig = {
      ...this.config.defaultConversationContextConfig,
      userId: userId || this.config.defaultConversationContextConfig?.userId,
      gmiInstanceId: gmiInstanceId || this.config.defaultConversationContextConfig?.gmiInstanceId,
      activePersonaId: activePersonaId || this.config.defaultConversationContextConfig?.activePersonaId,
      utilityAI: this.utilityAIService || this.config.defaultConversationContextConfig?.utilityAI,
      ...(overrideConfig || {}), // Apply overrides
    } as ConversationContextConfig; // Cast as fully required after merging

    const newContext = new ConversationContext(effectiveConversationId, contextConfig, [], initialMetadata);
    newContext.setMetadata('_lastAccessed', Date.now());

    if (this.activeConversations.size >= this.config.maxActiveConversationsInMemory) {
      await this.evictOldestConversation();
    }
    this.activeConversations.set(effectiveConversationId, newContext);

    return newContext;
  }

  /**
   * Retrieves a ConversationContext if present in memory or persistent storage.
   * Returns null when not found.
   */
  public async getConversation(conversationId: string): Promise<ConversationContext | null> {
    this.ensureInitialized();
    const inMemory = this.activeConversations.get(conversationId);
    if (inMemory) {
      return inMemory;
    }
    const loaded = await this.loadConversationFromDB(conversationId);
    return loaded ?? null;
  }

  /** Whether any user may continue a conversation whose id they send (`allowSharedConversations`). */
  public get sharedConversationsAllowed(): boolean {
    return this.config?.allowSharedConversations ?? false;
  }

  /**
   * Refuses a user who may not continue a conversation, without loading its messages. A conversation that does not
   * exist, or that names no owner, refuses nobody.
   *
   * @throws {GMIError} `PERMISSION_DENIED` when the conversation belongs to another user.
   */
  public async assertConversationAccess(conversationId: string, userId: string): Promise<void> {
    if (this.sharedConversationsAllowed) return;
    const recorded = await this.owners.ownerOf('conversation', conversationId);
    this.assertCallerOwns(recorded, userId);
    const active = this.activeConversations.get(conversationId);
    // A copy in memory that names somebody other than the record is of a conversation another process deleted: its id
    // is the recorded owner's now, and the copy is not saved over theirs.
    if (active && namedUser(recorded) && !isOwner(active.userId, recorded)) this.activeConversations.delete(conversationId);
    else if (active) return this.assertCallerOwns(active.userId, userId);
    if (!this.config?.persistenceEnabled || !this.storageAdapter) return;
    // A conversation an earlier version stored has its owner on its own row alone.
    const row = await this.storageAdapter.get<{ user_id: string | null }>(
      `SELECT user_id FROM ${this.tables.conversations} WHERE id = ?`,
      [conversationId],
    );
    if (row) this.assertCallerOwns(row.user_id, userId);
  }

  /** The user recorded as a conversation's owner, who may have come after the one on its stored row; or undefined. */
  public recordedOwner(conversationId: string): Promise<string | undefined> {
    return this.owners.ownerOf('conversation', conversationId);
  }

  /**
   * Refuses a user who may not run a turn in a session. Only the record is read: the session's conversation is another
   * matter, since a host may open several with one session.
   *
   * @throws {GMIError} `PERMISSION_DENIED` when the session belongs to another user.
   */
  public async assertSessionOwner(sessionId: string, userId: string): Promise<void> {
    if (this.sharedConversationsAllowed) return;
    this.assertCallerOwns(await this.owners.ownerOf('session', sessionId), userId, 'session');
  }

  /**
   * Gives a session to the first named user to open it, and refuses anybody else. It stays theirs once its GMI is gone
   * and after a restart.
   *
   * @throws {GMIError} `PERMISSION_DENIED` when the session belongs to another user.
   */
  public async claimSession(sessionId: string, userId: string): Promise<void> {
    if (this.sharedConversationsAllowed) return;
    this.assertCallerOwns(await this.owners.claim('session', sessionId, userId), userId, 'session');
  }

  private assertCallerOwns(owner: string | null | undefined, userId: string | undefined, kind: OwnedKind = 'conversation'): void {
    if (userId === undefined || this.sharedConversationsAllowed) return;
    if (!isOwner(owner, userId)) throw notTheOwner(kind);
  }

  /**
   * Lists minimal context info for a given session. Currently returns a single entry
   * matching the provided sessionId if found in memory or storage.
   */
  public async listContextsForSession(sessionId: string): Promise<Array<{ sessionId: string; createdAt: number }>> {
    return this.getConversationInfo(sessionId);
  }

  /** True when the store never updates a saved row: a message rewritten in memory keeps its first text on disk. */
  public get appendOnlyPersistence(): boolean {
    return this.config.appendOnlyPersistence === true;
  }

  /**
   * Saves a ConversationContext to persistent storage if persistence is enabled.
   * This is called automatically when a context is evicted from memory or during shutdown.
   *
   * @public
   * @async
   * @param {ConversationContext} context - The ConversationContext to save.
   * @throws {GMIError} If the save operation fails.
   */
  public async saveConversation(context: ConversationContext): Promise<void> {
    this.ensureInitialized();
    if (this.config.persistenceEnabled && this.storageAdapter) {
      await this.saveConversationToDB(context);
    }
  }

  /**
   * Deletes a conversation from both memory and persistent storage.
   *
   * @public
   * @async
   * @param {string} conversationId - The ID of the conversation to delete.
   * @throws {GMIError} If the deletion fails.
   */
  public async deleteConversation(conversationId: string): Promise<void> {
    this.ensureInitialized();
    if (this.config.appendOnlyPersistence) {
      throw new GMIError(
        `Conversation deletion is disabled when appendOnlyPersistence is enabled.`,
        GMIErrorCode.METHOD_NOT_SUPPORTED,
        { conversationId, managerId: this.managerId }
      );
    }
    this.activeConversations.delete(conversationId);
    this.deletedConversationIds.add(conversationId);
    if (this.deletedConversationIds.size > 10_000) {
      const oldestDeleted = this.deletedConversationIds.values().next().value;
      if (oldestDeleted !== undefined) this.deletedConversationIds.delete(oldestDeleted);
    }

    try {
      if (this.config.persistenceEnabled && this.storageAdapter) {
        await this.storageAdapter.run(`DELETE FROM ${this.tables.conversations} WHERE id = ?`, [conversationId]);
        // Messages are deleted via CASCADE, but explicit delete for safety
        await this.storageAdapter.run(`DELETE FROM ${this.tables.messages} WHERE conversation_id = ?`, [conversationId]);
      }
      await this.owners.forget('conversation', conversationId);
    } catch (error: any) {
      console.error(`ConversationManager (ID: ${this.managerId}): Error deleting a conversation from DB:`, error);
      throw new GMIError('Failed to delete the conversation from the database.', GMIErrorCode.DATABASE_ERROR, { conversationId, underlyingError: error.message });
    }
  }

  /** Whether `deleteConversation()` explicitly removed `conversationId` since it was last opened. */
  public isConversationDeleted(conversationId: string): boolean {
    return this.deletedConversationIds.has(conversationId);
  }

  /**
   * Gets basic info about a conversation (ID and creation timestamp).
   * Checks in-memory cache first, then persistent storage if enabled.
   *
   * @public
   * @async
   * @param {string} sessionId - The ID of the conversation.
   * @returns {Promise<Array<{ sessionId: string; createdAt: number }>>} Array with conversation info, or empty if not found.
   */
  public async getConversationInfo(sessionId: string): Promise<Array<{ sessionId: string; createdAt: number }>> {
    this.ensureInitialized();
    const context = this.activeConversations.get(sessionId);
    if (context) {
      return [{ sessionId: context.sessionId, createdAt: context.createdAt }];
    }
    // Optionally, try loading from DB if not in memory to provide info
    if (this.config.persistenceEnabled && this.storageAdapter) {
      try {
        const dbConvo = await this.storageAdapter.get<{ id: string; created_at: number | string }>(
          `SELECT id, created_at FROM ${this.tables.conversations} WHERE id = ?`,
          [sessionId]
        );
        if (dbConvo) {
          return [{ sessionId: dbConvo.id, createdAt: readNumber(dbConvo.created_at) ?? 0 }];
        }
      } catch (error: any) {
        console.error(`ConversationManager (ID: ${this.managerId}): Error fetching a conversation's info:`, error);
      }
    }
    return [];
  }

  /**
   * Gets the last active time for a conversation, typically the timestamp of the last message or update.
   * Checks in-memory cache first, then persistent storage if enabled.
   *
   * @public
   * @async
   * @param {string} conversationId - The ID of the conversation.
   * @returns {Promise<number | undefined>} Timestamp of last activity (Unix epoch ms), or undefined if not found.
   */
  public async getLastActiveTimeForConversation(conversationId: string): Promise<number | undefined> {
    this.ensureInitialized();
    const context = this.activeConversations.get(conversationId);
    if (context) {
      const lastMessage = context.getLastMessage();
      return lastMessage?.timestamp || context.createdAt;
    }
    if (this.config.persistenceEnabled && this.storageAdapter) {
      try {
        if (this.config.appendOnlyPersistence) {
          const row = await this.storageAdapter.get<{ last_ts: number | string | null }>(
            `SELECT MAX(timestamp) AS last_ts FROM ${this.tables.messages} WHERE conversation_id = ?`,
            [conversationId]
          );
          const lastMessageAt = readNumber(row?.last_ts);
          if (lastMessageAt !== undefined) {
            return lastMessageAt;
          }
          const convo = await this.storageAdapter.get<{ created_at: number | string }>(
            `SELECT created_at FROM ${this.tables.conversations} WHERE id = ?`,
            [conversationId]
          );
          return readNumber(convo?.created_at);
        }
        const convo = await this.storageAdapter.get<{ updated_at: number | string }>(
          `SELECT updated_at FROM ${this.tables.conversations} WHERE id = ?`,
          [conversationId]
        );
        return readNumber(convo?.updated_at);
      } catch (error: any) {
        console.error(`ConversationManager (ID: ${this.managerId}): Error fetching 'updated_at' for a conversation from DB:`, error);
        return undefined;
      }
    }
    return undefined;
  }

  /**
   * Evicts the oldest (Least Recently Used based on `_lastAccessed` metadata)
   * conversation from the in-memory cache.
   * If persistence is enabled, ensures the conversation is saved to DB before eviction.
   * @private
   * @async
   */
  private async evictOldestConversation(): Promise<void> {
    if (this.activeConversations.size === 0) return;

    let oldestSessionId: string | undefined;
    let oldestTimestamp = Infinity;
    let oldestPausedSessionId: string | undefined;
    let oldestPausedTimestamp = Infinity;

    for (const [sessionId, context] of this.activeConversations.entries()) {
      const lastAccessed = (context.getMetadata('_lastAccessed') as number) || context.createdAt;
      if (context.getMetadata('agentosPendingExternalToolRequest') !== undefined) {
        if (lastAccessed < oldestPausedTimestamp) {
          oldestPausedTimestamp = lastAccessed;
          oldestPausedSessionId = sessionId;
        }
        continue;
      }
      if (lastAccessed < oldestTimestamp) {
        oldestTimestamp = lastAccessed;
        oldestSessionId = sessionId;
      }
    }

    if (!oldestSessionId && oldestPausedSessionId) {
      oldestSessionId = oldestPausedSessionId;
      oldestTimestamp = oldestPausedTimestamp;
    }

    if (oldestSessionId) {
      const contextToEvict = this.activeConversations.get(oldestSessionId);
      console.warn(`ConversationManager (ID: ${this.managerId}): Max in-memory conversations reached (${this.activeConversations.size}/${this.config.maxActiveConversationsInMemory}). Evicting the oldest one. Last accessed: ${new Date(oldestTimestamp).toISOString()}`);
      
      if (contextToEvict && this.config.persistenceEnabled && this.storageAdapter) {
        try {
          await this.saveConversationToDB(contextToEvict);
          console.log(`ConversationManager (ID: ${this.managerId}): Successfully saved the conversation to DB before eviction.`);
        } catch (error) {
          console.error(`ConversationManager (ID: ${this.managerId}): Failed to save the conversation to DB before eviction. Data might be lost if not already persisted. Error:`, error);
        }
      }
      this.activeConversations.delete(oldestSessionId);
    }
  }

  /**
   * Saves a ConversationContext to the database using StorageAdapter.
   * This is an upsert operation: creates if not exists, updates if exists.
   * Handles serialization of messages and metadata within a transaction.
   *
   * @async
   * @private
   * @param {ConversationContext} context - The ConversationContext to save.
   * @throws {GMIError} If the database operation fails.
   */
  private async saveConversationToDB(context: ConversationContext): Promise<void> {
    if (!this.storageAdapter || !this.config.persistenceEnabled) return;
    
    const contextJSON = context.toStored() as {
        sessionId: string;
        createdAt: number;
        messages: InternalConversationMessage[];
        config: any;
        sessionMetadata: Record<string, any>;
    };

    try {
      await this.storageAdapter.transaction(async (tx) => {
        const now = Date.now();
        const conversationData = {
          id: context.sessionId,
          // The column is NOT NULL; a conversation with no user is stored with an
          // empty one and reads back without one.
          user_id: context.userId ?? '',
          gmi_instance_id: context.gmiInstanceId || null,
          title: (contextJSON.sessionMetadata?.title as string) || `Conversation from ${new Date(context.createdAt).toLocaleDateString()}`,
          language: context.currentLanguage || null,
          session_details: JSON.stringify(contextJSON.sessionMetadata || {}),
          is_archived: (contextJSON.sessionMetadata?.isArchived as boolean) ? 1 : 0,
          tags: JSON.stringify((contextJSON.sessionMetadata?.tags as string[]) || []),
          created_at: context.createdAt,
          updated_at: now,
        };

        // Upsert conversation (cross-platform compatible)
        // Check if exists first, then INSERT or UPDATE (unless append-only).
        const existing = await tx.get<{ id: string }>(
          `SELECT id FROM ${this.tables.conversations} WHERE id = ?`,
          [conversationData.id]
        );

        if (!existing) {
          await tx.run(
            `INSERT INTO ${this.tables.conversations} (id, user_id, gmi_instance_id, title, language, session_details, is_archived, tags, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              conversationData.id,
              conversationData.user_id,
              conversationData.gmi_instance_id,
              conversationData.title,
              conversationData.language,
              conversationData.session_details,
              conversationData.is_archived,
              conversationData.tags,
              conversationData.created_at,
              conversationData.updated_at,
            ]
          );
        } else if (!this.config.appendOnlyPersistence) {
          await tx.run(
            `UPDATE ${this.tables.conversations} SET
             user_id = ?, gmi_instance_id = ?, title = ?, language = ?, session_details = ?,
             is_archived = ?, tags = ?, updated_at = ?
             WHERE id = ?`,
            [
              conversationData.user_id,
              conversationData.gmi_instance_id,
              conversationData.title,
              conversationData.language,
              conversationData.session_details,
              conversationData.is_archived,
              conversationData.tags,
              conversationData.updated_at,
              conversationData.id,
            ]
          );
        }

        // Append-only persistence inserts each message once and never updates it.
        // Otherwise a saved message is rewritten: INSERT OR REPLACE on SQLite, and
        // on PostgreSQL, which has no INSERT OR REPLACE, an INSERT or an UPDATE.
        const postgres = isPostgresAdapter(tx);
        for (const [position, msg] of (contextJSON.messages ?? []).entries()) {
          const values = messageRowValues(msg.id || `msg_${uuidv4()}`, context.sessionId, msg, position);

          if (this.config.appendOnlyPersistence || postgres) {
            const existingMsg = await tx.get<{ id: string }>(
              `SELECT id FROM ${this.tables.messages} WHERE id = ?`,
              [values[0]]
            );
            if (!existingMsg) {
              await tx.run(insertMessageSql(this.tables.messages), values);
            } else if (!this.config.appendOnlyPersistence) {
              await tx.run(updateMessageSql(this.tables.messages), updateMessageValues(values));
            }
          } else {
            await tx.run(replaceMessageSql(this.tables.messages), values);
          }
        }
      });
    } catch (error: any) {
      console.error(`ConversationManager (ID: ${this.managerId}): Error saving a conversation to DB: ${error.message}`, error);
      throw new GMIError('Failed to save the conversation to the database.', GMIErrorCode.DATABASE_ERROR, { conversationId: context.sessionId, underlyingError: error.message, stack: error.stack });
    }
  }

  /**
   * Loads a ConversationContext from the database using StorageAdapter.
   * Reconstructs the ConversationContext instance along with its messages and metadata.
   *
   * @async
   * @private
   * @param {string} conversationId - The ID of the conversation to load.
   * @returns {Promise<ConversationContext | undefined>} The loaded ConversationContext or undefined if not found.
   * @throws {GMIError} If the database operation fails or data inconsistency is detected.
   */
  private async loadConversationFromDB(conversationId: string): Promise<ConversationContext | undefined> {
    if (!this.storageAdapter || !this.config.persistenceEnabled) return undefined;

    try {
      const convoData = await this.storageAdapter.get<{
        id: string;
        user_id: string;
        gmi_instance_id: string | null;
        title: string | null;
        language: string | null;
        session_details: string;
        is_archived: number;
        tags: string;
        created_at: number | string;
        updated_at: number | string;
      }>(`SELECT * FROM ${this.tables.conversations} WHERE id = ?`, [conversationId]);

      if (!convoData) return undefined;

      const messages = await this.storageAdapter.all<ConversationMessageRow>(selectMessagesSql(this.tables.messages), [conversationId]);
      const internalMessages: InternalConversationMessage[] = messages.map(messageFromRow);

      const sessionMetadataFromDB = JSON.parse(convoData.session_details || '{}') as Record<string, any>;

      const contextSpecificConfig = (sessionMetadataFromDB.contextConfigOverrides as Partial<ConversationContextConfig>) || {};
      const finalContextConfig: ConversationContextConfig = {
        ...this.config.defaultConversationContextConfig,
        userId: convoData.user_id || this.config.defaultConversationContextConfig?.userId,
        gmiInstanceId: convoData.gmi_instance_id || this.config.defaultConversationContextConfig?.gmiInstanceId,
        activePersonaId: (sessionMetadataFromDB.activePersonaId as string) || this.config.defaultConversationContextConfig?.activePersonaId,
        utilityAI: this.utilityAIService,
        ...contextSpecificConfig,
      } as ConversationContextConfig;

      const context = ConversationContext.fromJSON(
        {
          sessionId: convoData.id,
          createdAt: readNumber(convoData.created_at),
          messages: internalMessages,
          config: {
            ...finalContextConfig,
            utilityAIServiceId: this.utilityAIService?.utilityId,
          },
          sessionMetadata: sessionMetadataFromDB,
        },
        (serviceId) => {
          if (this.utilityAIService && serviceId === this.utilityAIService.utilityId) {
            return this.utilityAIService;
          }
          if (serviceId && (!this.utilityAIService || serviceId !== this.utilityAIService.utilityId)) {
            console.warn(`ConversationManager (ID: ${this.managerId}): A conversation stored utilityAIServiceId '${serviceId}' which differs from current or is unavailable.`);
          }
          return this.utilityAIService;
        }
      );
      
      console.log(`ConversationManager (ID: ${this.managerId}): A conversation loaded from DB with ${internalMessages.length} messages.`);
      return context;
    } catch (error: any) {
      console.error(`ConversationManager (ID: ${this.managerId}): Error loading a conversation from DB: ${error.message}`, error);
      throw new GMIError('Failed to load the conversation from the database.', GMIErrorCode.DATABASE_ERROR, { conversationId, underlyingError: error.message, stack: error.stack });
    }
  }

  /**
   * Shuts down the ConversationManager.
   * If persistence is enabled, ensures all active conversations are saved to the database.
   * Clears the in-memory cache of conversations.
   *
   * @public
   * @async
   * @returns {Promise<void>}
   */
  public async shutdown(): Promise<void> {
    if (!this.initialized) {
        console.warn(`ConversationManager (ID: ${this.managerId}) shutdown called but was not initialized.`);
        return;
    }
    console.log(`ConversationManager (ID: ${this.managerId}): Shutting down...`);
    if (this.config.persistenceEnabled && this.storageAdapter) {
      console.log(`ConversationManager (ID: ${this.managerId}): Saving all active conversations (${this.activeConversations.size}) before shutdown...`);
      let savedCount = 0;
      for (const context of this.activeConversations.values()) {
        try {
          await this.saveConversationToDB(context);
          savedCount++;
        } catch (error) {
          console.error(`ConversationManager (ID: ${this.managerId}): Error saving a conversation during shutdown:`, error);
        }
      }
      console.log(`ConversationManager (ID: ${this.managerId}): ${savedCount} active conversations processed for saving.`);
    }
    this.activeConversations.clear();
    this.initialized = false;
    console.log(`ConversationManager (ID: ${this.managerId}): Shutdown complete. In-memory cache cleared.`);
  }
}
