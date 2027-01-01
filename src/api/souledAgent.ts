/**
 * @fileoverview souledAgent — first-class factory for a soul-file agent whose
 * long-term memory is kept per subject beside its `memory/` wiki.
 *
 * Composes existing, tested pieces:
 * - {@link loadSoulFromOption} resolves the soul and its `memory/` dir.
 * - {@link Memory.createSqlite} opens the single backing store, in `memory/.store/`; with `soulStore`,
 *   {@link Memory.createWithAdapter} opens it on the host's own adapter.
 * - {@link resolveWikiMemory} wires the wiki provider, page tool, and memory lifecycle over the store.
 * - {@link agent} runs it; its `buildSystemPrompt` already injects the index of the operator's pages.
 *
 * One `Memory` facade is both the agent's live memory and the wiki store, so the
 * conversation the agent observes lands where the wiki compiler reads it. Each turn is filed under the key of its
 * subject (the session's user, else the session) and recalls that subject's memory and the operator's pages alone.
 *
 * @module agentos/api/souledAgent
 */

import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { listNamedMemoryUsers, readStoredTraceRefs, type Memory } from '../cognition/memory/io/facade/Memory.js';
import { forgetUserMemory, reapplyTombstones, writeTombstonesTogether, type ForgetMemoryReport, type TombstoneReplayResult } from '../cognition/memory/io/forgetUserMemory.js';
import { assertLegacyMemory, type LegacyMemoryReason } from '../cognition/memory/io/legacyMemory.js';
import { correctSubjectMemory, exportSubjectMemory, type UserMemoryExport } from '../cognition/memory/io/userMemoryExport.js';
import { conversationScopeKey } from '../cognition/memory/retrieval/store/conversationScopeKey.js';
import type { TombstoneKey } from '../cognition/memory/suppression/ForgottenLedger.js';
import { soulAgentIdOf } from '../cognition/substrate/personas/SoulLoader.js';
import { soulLog } from '../cognition/substrate/personas/soulLog.js';
import { agent, loadSoulFromOption, type AgentOptions, type Agent, type MemoryHookContext } from './agent.js';
import { FOLDER_PRESET_EXPORT, markMemoryProtections } from './agentExportMemory.js';
import { generateText } from './generateText.js';
import { resolveModelOption, resolveProviderRoute, routedProviderOf } from './model.js';
import { embeddingRouteOf, openAgentMemoryBrain } from './runtime/agentCognitiveMemory.js';
import { credentialsGoWith, modelNamesAnotherProvider } from './runtime/credentialOwner.js';
import { resolveCognition, type CognitionInputs, type ResolvedCognition } from './runtime/gmiCognition.js';
import type { MemoryRecipient } from './runtime/memoryRecipients.js';
import { isAnonymousUserId } from './runtime/memorySubject.js';
import { shareSoulStore } from './runtime/soulStore.js';
import { asSpendBudget } from './runtime/spendBudget.js';
import type { AgentOSUsageLedgerOptions } from './runtime/usageLedger.js';
import {
  DEFAULT_PENDING_WRITES_TIMEOUT_MS,
  resolveWikiMemory,
  type LegacyGmiUnattributed,
  type LegacyGmiMove,
  type MemoryPolicy,
  type MemoryRetention,
} from './runtime/wikiMemory.js';

export { DEFAULT_PENDING_WRITES_TIMEOUT_MS, SOULED_AGENT_COMPILE_SOURCE, SPEAKER_METADATA_KEY } from './runtime/wikiMemory.js';
export type { MemoryPolicy, MemoryRetention } from './runtime/wikiMemory.js';

/** What a `soulStore` that is not `{ adapter }` with a storage adapter is refused with. */
const SOUL_STORE_SHAPE = 'souledAgent: soulStore must be { adapter } with a StorageAdapter of @framers/sql-storage-adapter';

/** What an open with `soulStore` and no `tombstoneCopy`, or one that names no file and no adapter, is refused with. */
const SOUL_STORE_NEEDS_COPY =
  "souledAgent: soulStore needs tombstoneCopy ({ path } or { adapter }), the tombstones' second copy outside what a restore of the store replaces; the default copy is a file on one machine, and a store in the host's database usually serves several";

/** What an open on the file store with a `tombstoneCopy` that is set and names no file and no adapter is refused with. */
const TOMBSTONE_COPY_NAMES_NOTHING =
  "souledAgent: tombstoneCopy names no copy; pass { path } with a non-empty file path or { adapter } with a StorageAdapter, or leave it out for the default file memory/.store/forgotten.sqlite in the store's own folder";

/** What an open with `soulStore` and no `retention`, or no `tombstoneKey` that holds a key, is refused with. */
const SOUL_STORE_NEEDS_RETENTION_AND_KEY =
  "souledAgent: soulStore needs retention and tombstoneKey: the agent counts the people and sessions it holds memory of in its own process, and a store in the host's database is usually served by several processes, each of which would let its own first one in without them";


/** Whether `value` has the calls of a `StorageAdapter` the store and the ledger make, and a `kind`. */
function isStorageAdapter(value: unknown): value is StorageAdapter {
  const calls = ['get', 'all', 'run', 'exec', 'transaction'];
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { kind?: unknown }).kind === 'string' &&
    calls.every((name) => typeof (value as Record<string, unknown>)[name] === 'function')
  );
}

/** Throws {@link SOUL_STORE_SHAPE} unless `soulStore` is `{ adapter }` with an adapter's calls. */
function assertSoulStore(soulStore: unknown): asserts soulStore is { adapter: StorageAdapter } {
  const adapter = soulStore !== null && typeof soulStore === 'object' ? (soulStore as { adapter?: unknown }).adapter : undefined;
  if (!isStorageAdapter(adapter)) throw new TypeError(SOUL_STORE_SHAPE);
}

/**
 * Whether `tombstoneCopy` names a second copy, read as the open reads it: an option that has an `adapter` key is an
 * adapter's, whatever else it holds, so it names one only when that key holds an object with an adapter's calls; any
 * other option names a file by a non-empty path.
 */
function namesTombstoneCopy(tombstoneCopy: unknown): boolean {
  if (tombstoneCopy === null || typeof tombstoneCopy !== 'object') return false;
  if ('adapter' in tombstoneCopy) return isStorageAdapter((tombstoneCopy as { adapter?: unknown }).adapter);
  const file = (tombstoneCopy as { path?: unknown }).path;
  return typeof file === 'string' && file !== '';
}


/**
 * Throws unless `compile.minors`, when the key is there with a value, names a provider and a model as non-empty
 * strings, with an `apiKey` and a `baseUrl` that are strings when given. A target with no provider or no model would
 * resolve to the agent's or the environment's provider, which the host never named for minors.
 *
 * @throws TypeError naming `compile.minors` and what it must hold.
 */
function assertCompileMinors(compile: unknown): void {
  if (compile === null || typeof compile !== 'object') return;
  const minors = (compile as { minors?: unknown }).minors;
  if (minors === undefined) return;
  const target = (
    minors !== null && typeof minors === 'object' && !Array.isArray(minors) ? minors : {}
  ) as Record<string, unknown>;
  const named = (value: unknown) => typeof value === 'string' && value !== '';
  const optional = (value: unknown) => value === undefined || typeof value === 'string';
  if (!named(target.provider) || !named(target.model) || !optional(target.apiKey) || !optional(target.baseUrl)) {
    throw new TypeError(
      "souledAgent: compile.minors needs { provider, model } as non-empty strings (apiKey and baseUrl strings when given): a minor's compile goes only to the target named for it",
    );
  }
  // A `provider:` prefix the library knows wins over the named provider when the call resolves, so such a model
  // would send a minor's compile to the provider of the prefix, on that provider's key from the environment.
  if (modelNamesAnotherProvider(target.provider as string, target.model as string)) {
    throw new TypeError(
      "souledAgent: compile.minors.model names another provider than compile.minors.provider; name the model without that provider's prefix, or name that provider",
    );
  }
}

/**
 * Throws unless `retention` names a period for traces (and, when given, for sessions) that is `'until-deletion'` or a
 * positive number of days, and a page rule that is one of the two.
 *
 * @throws TypeError naming what the option must hold.
 */
function assertRetention(retention: unknown): void {
  const given = (retention !== null && typeof retention === 'object' ? retention : {}) as Record<string, unknown>;
  const assertPeriod = (period: unknown): void => {
    if (period === 'until-deletion') return;
    const days = period !== null && typeof period === 'object' ? (period as { days?: unknown }).days : undefined;
    if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0) {
      throw new TypeError('souledAgent: retention days must be a positive number');
    }
  };
  assertPeriod(given.traces);
  if (given.sessions !== undefined) assertPeriod(given.sessions);
  if (given.pages !== undefined && given.pages !== 'delete-whole' && given.pages !== 'rebuild') {
    throw new TypeError("souledAgent: retention pages must be 'delete-whole' or 'rebuild'");
  }
}


/** What a GMI built from `opts` runs; undefined for options that do not resolve, which are left for agent() to refuse. */
function cognitionOf(opts: CognitionInputs): ResolvedCognition | undefined {
  try {
    return resolveCognition(opts);
  } catch {
    return undefined;
  }
}

/** Whether a GMI built from `opts` runs cognitive memory; options that do not resolve are left for agent() to refuse. */
function cognitiveMemoryOf(opts: CognitionInputs): boolean {
  return Boolean(cognitionOf(opts)?.memory);
}

/**
 * Throws unless the cognitive memory a souled agent runs on `runtime: 'gmi'` names the provider that embeds what
 * people say, and leaves consolidation off.
 *
 * - `memory.embedding.provider` must be a non-blank string. A memory that names none picks its provider from the
 *   default provider or the environment when it is built, so a person's words would go to a recipient the host never
 *   named.
 * - `memory.embedding.model` must not carry another provider's prefix (`'openai:text-embedding-3-small'` under
 *   `provider: 'gemini'`): a known `provider:` prefix wins over `provider` when the model is resolved, so the words
 *   would go to the prefix's provider. A prefix that repeats the provider is accepted.
 * - Leave `memory.consolidation.enabled` off. The mind files only conversation traces. The cycle reads the agent's
 *   user scope and skips conversations for summaries. Only fact replacement can revisit those conversations.
 *
 * Nothing is probed: no call leaves the process before a turn does.
 *
 * @throws TypeError naming `memory.embedding`, or `memory.consolidation` with its reason.
 */
function assertSoulMindMemory(memory: Exclude<ResolvedCognition['memory'], false>): void {
  const provider: unknown = memory.embedding?.provider;
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw new TypeError(
      "souledAgent: cognitive memory on runtime: 'gmi' needs memory.embedding.provider, the provider that embeds what people say (memory: { embedding: { provider: 'openai' } }, or a local one such as 'ollama'); a souled agent picks none from the default provider or the environment, so a person's words go only where you named",
    );
  }
  const model: unknown = memory.embedding?.model;
  const routed = routedProviderOf({ provider, model: typeof model === 'string' ? model : undefined });
  if (routed !== provider) {
    throw new TypeError(
      `souledAgent: memory.embedding.model names the provider '${String(routed)}' by its prefix, and memory.embedding.provider is '${provider}'; a souled agent embeds what people say only with the provider memory.embedding.provider names, so drop the prefix or name that provider`,
    );
  }
  if (memory.consolidation?.enabled === true) {
    throw new TypeError(
      "souledAgent: leave memory.consolidation.enabled off. The mind files only conversation traces. The cycle reads the agent's own user scope and skips conversations for summaries. Only fact replacement can revisit them, and it already runs after turns when enabled.",
    );
  }
}


/**
 * The refusal of `memoryPolicy`, `screen` or `sharedMemory` beside cognitive memory on a soul that gives no store: an
 * inline soul, or an optional soul that did not load.
 */
const SOULLESS_HOOKS_WITH_COGNITIVE_MEMORY =
  "souledAgent: memoryPolicy, screen and sharedMemory act on the soul's own store, and this soul gives none (an inline { content } soul has no workspace folder, and an optional soul that did not load has none either), so the plain agent built in its place keeps its GMI's cognitive memory (runtime: 'gmi' with cognition memory on) in a store none of them reaches; pass the folder that holds SOUL.md, turn cognitive memory off, or leave them out";
/** What `sharedMemory` must be, as the rejection of an option that is not says it. */
const SHARED_MEMORY_SHAPE =
  "souledAgent: sharedMemory needs { as: <a user id>, reason: 'one-persons-machine' | 'operators-notes' }";

/**
 * Throws unless `sharedMemory` is `{ as, reason }` with a user id that names someone, which a conversation key can be
 * built from, and one of the two reasons.
 *
 * @param sharedMemory - The option as the caller gave it.
 * @param anonymousUserIds - The ids the agent itself reads as naming nobody, beside the built-in ones.
 * @throws TypeError naming the shape the option must have.
 */
function assertSharedMemory(sharedMemory: unknown, anonymousUserIds: readonly string[] | null | undefined): void {
  const given = (sharedMemory !== null && typeof sharedMemory === 'object' ? sharedMemory : {}) as Record<string, unknown>;
  const user = given.as;
  const reason = given.reason;
  if (typeof user !== 'string' || isAnonymousUserId(user, anonymousUserIds)) throw new TypeError(SHARED_MEMORY_SHAPE);
  if (reason !== 'one-persons-machine' && reason !== 'operators-notes') throw new TypeError(SHARED_MEMORY_SHAPE);
  try {
    // An id that is not well-formed text has no key.
    conversationScopeKey('agent', { kind: 'user', id: user });
  } catch {
    throw new TypeError(SHARED_MEMORY_SHAPE);
  }
}

/** Options for {@link souledAgent}: those of {@link AgentOptions}, with `soul` required. */
export interface SouledAgentOptions extends AgentOptions {
  soul: NonNullable<AgentOptions['soul']>;
  /**
   * Which engine serves this agent. `'gmi'` (the default) serves every session with a Generalized Mind Instance
   * (docs/GMI.md, "GMIs from agent()"), on the `light` profile unless `cognition` names another: cognitive memory off
   * unless `memory` is set, no sentiment tracking and no metaprompts. `'legacy'` calls the model through generateText
   * and streamText, as `agent()` does by default; it stays as a setting.
   *
   * @default 'gmi'
   */
  runtime?: AgentOptions['runtime'];
  /**
   * How long `close()` waits, in milliseconds, for the agent's turns still running and then for the memory writes of
   * its turns, one deadline for both, before it compiles the wiki. Default {@link DEFAULT_PENDING_WRITES_TIMEOUT_MS}
   * (5 seconds); 0 waits for none, and `Infinity` (or any wait past the longest timer, about 24.8 days) waits for them
   * all. When the wait ends with turns or writes still pending, the compile takes what is stored and one
   * `memory.close_pending` line, through the host's logger, gives their number. A deletion (`forgetUser`) waits as
   * long for the person's pending writes and then, with `runtime: 'gmi'`, as long again for a turn still running on a
   * session it empties, unless the deletion was called from that turn's own hook or tool.
   */
  pendingWritesTimeoutMs?: number;
  /**
   * For one person's own machine, or an operator's own notes: every session that names no user, and every one-shot
   * `generate()` or `stream()`, runs as the user `as`, so they share one memory. A session that names another user is
   * refused, and so is opening a store that already holds the memory of another user or session.
   */
  sharedMemory?: { as: string; reason: 'one-persons-machine' | 'operators-notes' };
  /**
   * Where the wiki compile's model calls go. Unset: the agent's own provider and model, on its route, budget and
   * ledger. An object names another provider or model (a local model included): the compile's text then goes to that
   * provider alone, with no fallback and no router, and the agent's own key is sent only to the agent's own provider.
   * `false`: no compile; raw traces only, and no per-user page is ever written.
   *
   * `minors` names where the compile of an account `memoryPolicy` answers `minor: true` for goes: that provider and
   * model alone, with no fallback and no router, as a named target above, and no other provider in its place: with no
   * key for it, the compile fails rather than going to OpenRouter, and a `setDefaultProvider()` default that names no
   * provider lends it nothing. The agent's own key and base URL go with it only when the agent names that provider, as
   * its `provider` or its model's prefix, never when the environment picks it. `provider` and `model` are required and
   * non-empty, and a `model` whose `provider:` prefix names another provider is refused, or the agent does not open
   * (`TypeError`). Without it, no page is compiled for a minor.
   * Each merge of a compile is sent on the route the account's latest answer gives at that moment. An object that
   * holds `minors` alone leaves every other account's compile on the agent's own provider, model and route.
   */
  compile?:
    | {
        provider?: string;
        model?: string;
        apiKey?: string;
        baseUrl?: string;
        minors?: { provider: string; model: string; apiKey?: string; baseUrl?: string };
      }
    | false;
  /**
   * The host's policy for the account a turn serves. A session asks once and keeps the answer for its next turns,
   * until a later answer for the same account, given to any session or call of this agent, replaces it from the
   * session's next turn; a later answer that failed makes the session ask again. A hook that throws, rejects, does not
   * answer within the memory hooks' timeout (`memoryProviderOptions.timeoutMs`) or answers anything but one of the
   * three policies, with `minor: true` and `profiling: 'off'` as the only marks it may add, fails closed: nothing is
   * filed for that turn, it recalls the operator's pages alone (one that does not answer in time holds the turn's recall
   * for the same timeout, so that turn recalls nothing), and the next turn asks again. `retentionDays` on a
   * policy that keeps memory shortens the agent's `retention` period for that account, in the sweeps of the process
   * that asked; it never lengthens it. Another agent object, in this process or another, reads the host's answer at
   * its own sessions' next ask.
   */
  memoryPolicy?: (context: MemoryHookContext) => MemoryPolicy | Promise<MemoryPolicy>;
  /**
   * Screens or redacts text before it is filed (and so embedded) and before it is sent to a compile. Returns the text
   * to use, or null to drop it. A hook that throws, rejects, does not answer within the memory hooks' timeout or
   * answers anything else fails closed: the text is not filed, and a compile that needs it does not run.
   */
  screen?: (text: string, context: MemoryHookContext & { stage: 'file' | 'compile' }) => Promise<string | null>;
  /**
   * How long conversation traces, and the pages compiled from them, are kept. Required once the store holds, or would
   * hold, the memory of a second user or session under this agent ID: a session that names no user is a subject of its own, so a product
   * that opens one anonymous session a visitor chooses a period. One stable `userId`, or `sharedMemory`, is one subject
   * and needs none. `close()` and `agent.sweepRetention()` delete expired memory under this agent ID.
   */
  retention?: MemoryRetention;
  /**
   * The secret that keys the tombstones (HMAC-SHA-256). Without it tombstones are unkeyed SHA-256 hashes, which can be
   * matched by hashing a guessed id. After a rotation the previous keys are still needed to check the old tombstones.
   * A store whose tombstones are keyed does not open without it.
   *
   * Required once the store holds, or would hold, the memory of a second user or session under this agent ID, while its ledger holds no
   * tombstone: the open of such a store, and the second subject's session, are refused without it. A ledger that
   * already holds unkeyed tombstones lets the second subject in, and one `memory.tombstones_unkeyed` line an open
   * says so. One stable `userId`, or `sharedMemory`, is one subject and needs none.
   */
  tombstoneKey?: TombstoneKey | { current: TombstoneKey; previous?: ReadonlyArray<TombstoneKey> };
  /**
   * Where the second copy of the tombstones lives, out of what a restore of the store replaces: a SQLite file path, or
   * an adapter (left open on close). Default: `memory/.store/forgotten.sqlite`. A store whose copy is missing or
   * unreadable does not open, and an option that names neither a file by a non-empty path nor an adapter (`null`,
   * `{}`, `{ path: undefined }`, `{ adapter: undefined }`) is refused before anything opens.
   */
  tombstoneCopy?: { path: string } | { adapter: StorageAdapter };
  /**
   * For a single person's own machine: attributes all memory the store holds from before per-user scope (traces
   * under the agent's plain scope, pages an earlier version compiled under `memory/`) to one named user, who then
   * recalls it, reads and lists those pages, gets both in an export, and whose deletion removes them. Unset, the
   * default, that memory stays in place and is read by nobody new. The store refuses the attribution when it records
   * any other user or session, and it is never moved to another user. A page whose front matter does not parse is
   * never attributed.
   */
  legacyMemory?: { attributeTo: string; reason: LegacyMemoryReason };
  /**
   * Keeps the store in the host's own database: a `StorageAdapter` of `@framers/sql-storage-adapter`, SQLite or
   * PostgreSQL, in place of the SQLite file `memory/.store/memory.sqlite`. Every call reaches the store there as it
   * reaches the file. `close()` leaves the adapter open, and on SQLite the agent turns `secure_delete` on for it.
   *
   * Give the agent a database or PostgreSQL schema of its own: the tombstone ledger is database-wide, so the open is
   * refused on a database that holds another agent's memory, before anything is written there. Give it an adapter
   * object of its own too: the agent runs its own transactions on a PostgreSQL adapter one after another, and a
   * transaction the host runs on the same adapter is outside that order. A PostgreSQL adapter must read BIGINT as
   * numbers (`typeParsers: { int8: 'number' }`).
   * `tombstoneCopy` is required with it, and the open is refused while a store file is still at
   * `memory/.store/memory.sqlite`: the memory it holds would be out of reach of every call on the new store.
   * `retention` and `tombstoneKey` are required with it too, with or without `sharedMemory`: the agent counts the
   * people and sessions it holds memory of in its own process, and other processes serve the same database.
   */
  soulStore?: { adapter: StorageAdapter };
  /**
   * Whether a session turn on `runtime: 'gmi'` sends the end user's id to the model provider: the `userId` the session
   * was opened with, in the provider's end-user field (OpenAI's `user` or `safety_identifier`), as the name the user's
   * messages are sent under (which OpenAI's Chat Completions API receives) and as a tag of the cognitive memory a turn
   * files (a memory block's lines showed a trace's tags to the model through 0.21.7 and carry none now; a memory
   * manager of a host's own may still show them), a seat's session included. Default
   * `false`: no turn of the agent sends one, and a team a session launches seats its sessions as the session's user and
   * sends none either. Set it only where the session's `userId` is an opaque or hashed id, never an email address: the
   * provider receives it. Tools, the user context and the memory hooks get the user id either way. The legacy runtime
   * sends no end-user id, with or without it.
   */
  sendUserIdToProvider?: boolean;
  /**
   * The emotional state each side of a session turn is stored with on `runtime: 'gmi'` with cognitive memory on.
   *
   * - `'neutral'`, the default: a neutral state (no valence, no dominance, the middle of the arousal scale, the mood
   *   `neutral`), whatever the mood of the agent's mind; the trace's encoding strength reads no mood either.
   * - `'mood'`: the mood of the agent's mind when the turn's filing starts, its own mood and never a reading of the
   *   person's message. Under sentiment tracking (`cognition: 'full'`) a metaprompt that answers a sentiment event can
   *   change that mood, so a stored mood can follow how a conversation went. An account whose `memoryPolicy` answer
   *   holds `minor: true` or `profiling: 'off'` is stored neutral under this setting too.
   *
   * The legacy runtime's store keeps no emotional state of anyone, with or without it. A plain agent (an inline
   * soul, or an optional soul that did not load) has no store, and its GMI stamps its own mood on what its cognitive
   * memory keeps, as `gmi()` does, with or without it.
   *
   * @default 'neutral'
   */
  emotionalStamp?: 'neutral' | 'mood';
}

/**
 * Return type of {@link souledAgent}: an {@link Agent} with its backing
 * {@link Memory} store exposed as `memory`, so callers can fold conversation
 * into the wiki mid-session via `await agent.memory.compileWiki()`. `memory` and the
 * members below are present whenever the soul resolves to a workspace directory; they are absent for
 * inline souls that fall back to a plain agent.
 */
export type SouledAgent = Agent & {
  memory?: Memory;
  /**
   * Deletes one person's memory from this agent's store for good and keeps it deleted: it waits for the pending writes
   * of the person and of each linked session (up to `pendingWritesTimeoutMs`), records their tombstones in one write
   * (the ledger's copy holds all of them or none), deletes their traces, document chunks,
   * compiled pages and registry row, writes the vector index again, and empties the sessions this handle holds open
   * for them: on the legacy runtime each session's history is cleared; with `runtime: 'gmi'` each session's messages
   * go at once and its GMI drops its history, its reasoning trace, its sentiment trend, its working-memory slots and
   * its metaprompts' imprints once no turn of the session runs, which the call waits for up to
   * `pendingWritesTimeoutMs`. A session still running a turn then leaves the report's `sessions` part missed, and is
   * emptied when that turn ends. With a learning layer, the layer's own deletion runs once the tombstones are
   * written and before the store's deletes, and `agent.learning.forgetUser(userId)` runs this same deletion. `linkedSessions` names the anonymous sessions the
   * host has tied to the person: each is deleted the same way, and its counts add into the report's parts. With a
   * learning layer, each session id and conversation id the layer's session rows name for the person is forgotten
   * in the same tombstone write and deleted the same way: a later write filed under one of those ids with no user is
   * refused.
   *
   * @returns One report for the user and the linked sessions, the receipt a host keeps beside its own record of the
   *   request: each store with `reached` and a count or a reason, the pages deleted and those that failed, `drained`,
   *   `pendingAtDeadline`, `complete`, `completedAt`, `agentId`, `libraryVersion`, the four `parts` in order
   *   (`tombstone`, `mind`, `store`, `sessions`) and `recipients`. It never holds the user's id, a hash of the id or
   *   any text. The person's deletion and each linked session's write one `memory.forget_incomplete` warn line when
   *   incomplete, with each part reached or missed.
   * @throws TypeError when `userId`, or an entry of `linkedSessions`, is not a non-empty string, or holds a NUL or a
   *   lone surrogate, so no memory key can be built from it; nothing is deleted and no tombstone is written.
   */
  forgetUser?(userId: string, options?: { linkedSessions?: readonly string[] }): Promise<ForgetMemoryReport>;
  /**
   * Applies the tombstones again, as every open does: brings the store's ledger up to date from its copy, then
   * deletes again whatever the store holds of a forgotten user or session. For a restore runbook, and for a schedule
   * when several processes share one store on PostgreSQL.
   *
   * @returns One report per subject deleted again. If the learning store could not be scanned, the result also carries
   *   `diagnostics.learningStoreScan`.
   */
  applyTombstones?(): Promise<TombstoneReplayResult>;
  /**
   * Deletes for good what the agent's `retention` no longer keeps: each subject's traces older than its period, and
   * the pages compiled from them (whole, or rebuilt from the traces that are left with `pages: 'rebuild'`). `close()`
   * runs it too. Without `retention` it deletes nothing.
   *
   * @returns How many traces and pages it deleted, and how many subjects it removed from the registry.
   */
  sweepRetention?(): Promise<{ traces: number; pages: number; scopes: number }>;
  /**
   * One person's memory as JSON: their conversation traces (id, time, speaker, text, tags) and their compiled pages
   * (id, summary, updated, sources, body), read from their own scope alone; what they provided (their own messages);
   * what is held about them (each trace with its entities, filing side, emotional context and strength fields, the
   * memory graph's links between their traces, their pages, and their learned state when the agent runs a learning
   * layer); {@link SouledAgent.recipients}; the retention period; whether their messages are scored for sentiment; and
   * each read that failed (`unread`). Operator pages, other people's memory and a gmi() session's history are not in
   * it; a forgotten person's export holds nothing of them. It reads after the memory writes of the person's turns
   * already sent, so a turn whose `send()` resolved before the call is in it.
   *
   * @throws TypeError when `userId` is not a non-empty string.
   */
  exportUserMemory?(userId: string): Promise<UserMemoryExport>;
  /**
   * Previews a move from a passed GMI `memory.store`, or moves the named learners' traces into this soul's store.
   * The default dry run reads counts. Pass `dryRun: false` to file and then delete each attributable source trace.
   * `users` supplements the people named by the passed store's learning tables.
   */
  copyLegacyGmiMemory?(options?: { dryRun?: boolean; users?: readonly string[] }): Promise<
    | { dryRun: true; people: Array<{ userId: string; traces: number }>; unattributed: LegacyGmiUnattributed[]; forgotten: number }
    | { dryRun: false; people: LegacyGmiMove[]; unattributed: LegacyGmiUnattributed[]; forgotten: number }
  >;
  /**
   * Who receives a person's text from this agent, outside the process: its model's provider and model, a model
   * router's pick, each fallback hop (or the automatic fallback chain), the compile's target, the target for minors'
   * compiles, the embedding provider and model of cognitive memory, and every route a call took that the options do
   * not name (a `generate()` or `stream()` with its own `provider`, `model`, router or `fallbackProviders`, each provider
   * and model a model router picked, or a route the credential layer sent elsewhere), which the store records so it is
   * still named after a restart. An entry names a provider, not the endpoint a `baseUrl` sends it to. Each entry names
   * where the text goes: the provider a model's `provider:` prefix names, and OpenRouter for an Anthropic route with no
   * Anthropic key or base URL while `OPENROUTER_API_KEY` is set. The list is agent-wide, the same for every person.
   * The library sends these recipients nothing.
   *
   * @throws Error when the store cannot be read.
   */
  recipients?(): Promise<MemoryRecipient[]>;
  /**
   * Deletes or corrects one person's memories. It deletes the named traces for good, deletes each page built from a
   * deleted trace and has the next compile build it again from the traces that are left. With `text` it files `text`
   * in their place, as a trace tagged `correction`; with no `text` it files nothing. It rejects, and changes nothing,
   * when any id is not one of that person's live traces. When the person's memory already holds `text` word for
   * word, that trace is the correction: it is tagged `correction`, kept, and not deleted even when it is one of the
   * named traces. No newer statement replaces an older one by itself: this call is how one does.
   *
   * A session turn of the person that was running when the call changed their memory does not file its reply, which
   * can restate what the turn recalled before: the turn's `memoryWrite` names the reply `skipped`, `corrected`. What
   * the person said in that turn is filed.
   *
   * @returns How many traces and pages it deleted, and `recipients`, the list {@link SouledAgent.recipients} returns:
   *   the call sends them nothing, so telling each one is the host's. A correction adds `correctionTraceId`, the id
   *   of the correction's trace, a live trace; a deletion with no `text` has no such key.
   * @throws TypeError when `userId` or the trace ids are missing, or when `text` is given and is not a non-empty
   *   string: a deletion leaves `text` out.
   * @throws Error when the correction's trace was deleted before it was marked; the call deletes no named trace. The
   *   same call made again files the correction anew when every named trace is still live; otherwise it rejects.
   */
  correctUserMemory?: {
    (
      userId: string,
      correction: { traceIds: readonly string[]; text: string },
    ): Promise<{ deleted: number; pagesDeleted: number; correctionTraceId: string; recipients: MemoryRecipient[] }>;
    (
      userId: string,
      correction: { traceIds: readonly string[]; text?: undefined },
    ): Promise<{ deleted: number; pagesDeleted: number; recipients: MemoryRecipient[] }>;
    (
      userId: string,
      correction: { traceIds: readonly string[]; text?: string },
    ): Promise<{ deleted: number; pagesDeleted: number; correctionTraceId?: string; recipients: MemoryRecipient[] }>;
  };
};

/**
 * Create an agent with a soul and a per-person memory store. It runs on the GMI runtime with the `light`
 * profile unless {@link SouledAgentOptions.runtime} names another: `runtime: 'legacy'` keeps the legacy path, and
 * `agent()` keeps its own default.
 *
 * A workspace soul supplies its operator pages under `memory/`, the `read_memory_page` tool and a wiki compiled
 * from each subject's stored traces. The subject is the named user or the anonymous session id. Recall combines
 * that subject's memory with the operator's pages. A one-shot call without a subject reads only operator pages
 * and files nothing. An inline soul or an optional soul that fails to load falls back to a plain {@link agent}.
 *
 * The `light` profile leaves cognitive memory off unless `memory` is set, scores no sentiment and runs no
 * metaprompt, so the default needs no embedding model. The GMI runtime refuses the `channels`, `voice` and `avatar`
 * options. It leaves a front-matter `voice` or `avatar` out with one `soul.field_ignored` line each, gives a session's history a share of
 * the context window and reports what it left out in `historyOmitted`, and stops running session turns on `close()`.
 *
 * On a workspace-backed agent on the GMI runtime with cognitive memory enabled, the GMI and wiki use the same
 * durable store. The GMI files each accepted side of a session turn under the subject's key and recalls the traces
 * it filed. The soul's memory provider recalls earlier and provider-filed traces and wiki pages. With cognitive
 * memory off, the provider handles both filing and recall. Team seat sessions run with cognitive memory off.
 *
 * The workspace's three memory hooks apply on both runtimes, including with GMI cognitive memory enabled.
 *
 * - {@link SouledAgentOptions.memoryPolicy} chooses `off`, `raw` or `compiled` for the subject. `off` keeps no new
 *   long-term memory and recalls only operator pages. `raw` allows filing and recall without compiling new pages.
 *   `compiled` also allows wiki compilation, subject to {@link SouledAgentOptions.compile}. The latest policy
 *   answer for the subject on this agent takes effect on an open session's next turn.
 * - {@link SouledAgentOptions.screen} can redact or drop text before filing and embedding and before compilation.
 *   A failed or timed-out policy or screening hook fails closed for the affected work.
 * - {@link SouledAgentOptions.sharedMemory} assigns anonymous sessions and one-shot calls to the one named user
 *   on a personal machine or for an operator's notes.
 *
 * {@link SouledAgentOptions.soulStore} uses a host-owned SQLite or PostgreSQL adapter in place of the workspace's
 * SQLite store. Supply `retention`, `tombstoneKey` and a separate `tombstoneCopy`. The host owns the adapter's
 * lifetime. GMI cognitive memory uses the embedding provider you name. Its traces in the workspace-backed store
 * carry a neutral emotional stamp by default. {@link SouledAgentOptions.emotionalStamp} can opt into storing the
 * agent's mood, with neutral stamps still used for minors and subjects whose policy sets `profiling: 'off'`. GMI
 * session requests omit the end-user id by default. Use {@link SouledAgentOptions.sendUserIdToProvider} to opt in
 * with an opaque id.
 *
 * On a workspace-backed session, the `memoryWrite` promise on a `send()` or stream result reports each text
 * side's write outcome without delaying the reply or carrying its text. {@link SouledAgent.recipients} lists
 * the configured and recorded routes that receive text. Export, deletion, correction and retention operate on the
 * unified store. With cognitive memory enabled and a passed GMI `memory.store` attached,
 * {@link SouledAgent.copyLegacyGmiMemory} previews a move by default. Pass `dryRun: false` to move eligible traces to
 * the soul's store and remove their source rows.
 *
 * Closing the agent gives in-flight turns and writes one deadline, set by
 * {@link SouledAgentOptions.pendingWritesTimeoutMs}. It then sweeps expired memory, compiles from stored traces
 * for the subjects whose turns wrote memory, where the policy allows it, and closes its own store handles. Call
 * `agent.memory.compileWiki()` to compile without closing the agent. Closing a GMI session ends that session in
 * process and preserves its durable memory under the same key, subject to retention and forgetting.
 *
 * @param opts - Agent options with a required `soul`.
 * @returns The {@link SouledAgent}. Its memory store and memory operations are available with a workspace soul.
 * @throws SoulLoadError when a required soul fails to load.
 * @throws TypeError for invalid `sharedMemory`, `retention` or `compile.minors` settings.
 * @throws Error on the GMI runtime, which is the default, when `channels`, `voice` or `avatar` is set: the error
 *   names the option, and `runtime: 'legacy'` takes all three.
 * @throws TypeError when GMI cognitive memory is enabled and `memory.embedding.provider` is missing or blank,
 *   a known model prefix routes to a different provider, or `memory.consolidation.enabled` is `true`.
 * @throws TypeError when `memoryPolicy`, `screen` or `sharedMemory` is supplied with GMI cognitive memory enabled
 *   and the soul provides no workspace store.
 * @throws TypeError for an invalid `tombstoneCopy` or `soulStore`, or when `soulStore` lacks an explicit copy,
 *   retention or tombstone key.
 * @throws ForgottenLedgerError when the tombstone ledger cannot open, for example if its copy is unavailable or
 *   its existing keyed tombstones require a key.
 * @throws Error when a workspace soul lacks a usable agent id, `sharedMemory` conflicts with an existing subject,
 *   or the store holds multiple subjects without retention or without a tombstone key on a ledger with no tombstones.
 * @throws Error when `soulStore` conflicts with an existing workspace store file, its PostgreSQL adapter fails to
 *   return BIGINT values as numbers, or its database holds another agent's memory.
 */
export async function souledAgent(opts: SouledAgentOptions): Promise<SouledAgent> {
  const {
    pendingWritesTimeoutMs,
    sharedMemory,
    compile,
    memoryPolicy,
    screen,
    tombstoneKey,
    tombstoneCopy,
    retention,
    legacyMemory,
    soulStore,
    sendUserIdToProvider,
    emotionalStamp,
    ...given
  } = opts;
  /**
   * The runtime the agent runs on: the GMI runtime unless the host names one. Read once: every check and seam below
   * reads this value, and the options the agent is built from carry it, a plain agent's included.
   */
  const runtime: NonNullable<AgentOptions['runtime']> = given.runtime ?? 'gmi';
  const rest = { ...given, runtime };
  /** The ids the agent itself reads as naming nobody, beside the built-in ones. */
  const anonymousUserIds =
    typeof rest.learning === 'object' && rest.learning !== null ? rest.learning.anonymousUserIds : undefined;
  if (sharedMemory !== undefined) assertSharedMemory(sharedMemory, anonymousUserIds);
  if (retention !== undefined) assertRetention(retention);
  assertCompileMinors(compile);
  if (legacyMemory !== undefined) assertLegacyMemory(legacyMemory, (id) => isAnonymousUserId(id, anonymousUserIds));
  /**
   * What the agent's GMIs run on the GMI runtime; undefined on the legacy runtime, and for options that do not
   * resolve, which agent() refuses.
   */
  const mind = runtime === 'gmi' ? cognitionOf(rest as CognitionInputs) : undefined;
  // Cognitive memory names its embedding provider and leaves consolidation off: refused here, before the soul loads,
  // so nothing has been opened.
  if (mind?.memory) assertSoulMindMemory(mind.memory);
  /** The key the tombstone ledger is handed: one key is the current key. A `tombstoneKey` that holds nothing is none. */
  const key =
    tombstoneKey === undefined
      ? undefined
      : typeof tombstoneKey === 'string' || tombstoneKey instanceof Uint8Array
        ? { current: tombstoneKey }
        : tombstoneKey;
  if (soulStore !== undefined) {
    assertSoulStore(soulStore);
    // An option that names nothing would fall back to the default file, or to a ledger with no second copy.
    if (!namesTombstoneCopy(tombstoneCopy)) throw new TypeError(SOUL_STORE_NEEDS_COPY);
    // The rule that a second person needs a retention period and a tombstone key counts the people this process
    // holds memory of. Another process on the same database counts its own, so each would let its first one in; with
    // sharedMemory, two processes that name different users would each open an empty store as one person's.
    if (retention === undefined || !key) throw new TypeError(SOUL_STORE_NEEDS_RETENTION_AND_KEY);
  } else if (tombstoneCopy !== undefined && !namesTombstoneCopy(tombstoneCopy)) {
    // A copy option built from configuration that is not there ({ path: process.env.X } with X unset, or null) would
    // put the second copy in the default file inside the store's own folder, which a restore of that folder replaces,
    // in a file named by an empty path, or nowhere ({ adapter: undefined } opens the ledger with no copy). Only an
    // option left out keeps the default file.
    throw new TypeError(TOMBSTONE_COPY_NAMES_NOTHING);
  }
  /**
   * Refuses the two hooks and sharedMemory where the soul gives no store and the plain agent built in its place keeps
   * cognitive memory: its GMI files and recalls in a store of its own, which none of them reaches, so an account the
   * policy turns off would still be remembered there, and sessions sharedMemory runs as one user would not share it.
   * Called before the plain agent is built, so nothing has been opened.
   */
  const refuseHooksWithoutStore = (): void => {
    if ((memoryPolicy || screen || sharedMemory !== undefined) && runtime === 'gmi' && cognitiveMemoryOf(rest as CognitionInputs)) {
      throw new TypeError(SOULLESS_HOOKS_WITH_COGNITIVE_MEMORY);
    }
  };
  /**
   * A plain agent, where the soul gives no workspace to keep a store in. On the GMI runtime it keeps the souled
   * agent's rule for the end user's id: no session turn sends it to the model provider unless the host opts in.
   */
  const plainAgent = (options: AgentOptions, agentId: string | undefined): Agent => {
    if (options.runtime === 'gmi') {
      // No store: its cognitive memory, when on, stays its GMI's own.
      shareSoulStore(options, {
        agentId: agentId ?? '',
        sendUserIdToProvider: sendUserIdToProvider === true,
        forTurn: () => undefined,
        mechanisms: undefined,
        memoryBuilt: () => undefined,
        memoryClosed: () => undefined,
        drainWrites: async () => undefined,
      });
    }
    return agent(options);
  };
  const loaded = loadSoulFromOption(rest.soul);
  if (!loaded) {
    // The soul failed to load, and loadSoulFromOption has warned: a plain agent without it, which loads it no
    // second time and so does not warn again.
    refuseHooksWithoutStore();
    return plainAgent({ ...rest, soul: undefined }, opts.name?.trim() || undefined);
  }
  if (!loaded.memoryDir) {
    // Inline soul: no workspace dir, so no wiki. A plain agent, and a line that says so: no memory index, no
    // read_memory_page tool and no compile on close.
    refuseHooksWithoutStore();
    soulLog.warn('soul.inline_no_wiki', {});
    return plainAgent(rest, soulAgentIdOf(loaded.frontmatter, opts.name));
  }
  // NaN, a negative number or none is the default; Infinity is held to the longest timer when the wait starts.
  const waitMs =
    typeof pendingWritesTimeoutMs === 'number' && pendingWritesTimeoutMs >= 0
      ? pendingWritesTimeoutMs
      : DEFAULT_PENDING_WRITES_TIMEOUT_MS;
  // One budget for the agent and the compile, so both draw on the same total.
  const budget = asSpendBudget(rest.budget);
  const ledger = (rest.observability?.usageLedger as AgentOSUsageLedgerOptions | undefined) ?? rest.usageLedger;

  // The soul's one id: the wiki files under it, and nothing files under a shared fallback id.
  const agentId = soulAgentIdOf(loaded.frontmatter, opts.name);
  if (!agentId) {
    throw new Error(
      "souledAgent: the soul has no agentId and no name, and the agent has no name; set agentId in SOUL.md's front matter so the agent's memory has one stable id",
    );
  }

  /** The key the operator's own pages are indexed under; an id no key can be built from is refused before any store is made. */
  const operatorKey = conversationScopeKey(agentId, { kind: 'operator' });
  // Capture the declared protections before the caller can edit the options during an asynchronous open.
  const exportConfig = markMemoryProtections(opts);


  // A learning layer gmi() builds writes tombstones under its namespace: the ledger reads it beside the store-wide one.
  const learningConfig = typeof rest.learning === 'object' && rest.learning !== null ? rest.learning : undefined;
  const namespaces =
    runtime === 'gmi' && (rest.learning === true || learningConfig !== undefined) ? [learningConfig?.namespace ?? ''] : [];

  const { openFolderWiki } = await import('./runtime/wikiFolder.js');
  const store = await openFolderWiki({
    memoryDir: loaded.memoryDir,
    agentId,
    hostAdapter: soulStore?.adapter,
    tombstoneCopy,
    key,
    namespaces,
  });
  let resolved: Awaited<ReturnType<typeof resolveWikiMemory>>;
  try {
    resolved = await resolveWikiMemory({
      agentId,
      operatorKey,
      agentOptions: rest,
      settings: { sharedMemory, compile, memoryPolicy, screen, retention, legacyMemory, sendUserIdToProvider, emotionalStamp },
      store,
      waitMs,
      budget,
      ledger,
      mind,
      learningConfig,
      anonymousUserIds,
      cognitiveMemoryOf: () => cognitiveMemoryOf(rest as CognitionInputs),
      model: { generateText, resolveModelOption, resolveProviderRoute, credentialsGoWith, modelNamesAnotherProvider, embeddingRouteOf },
      operations: {
        openAgentMemoryBrain, listNamedMemoryUsers, readStoredTraceRefs,
        forgetUserMemory, reapplyTombstones, writeTombstonesTogether, correctSubjectMemory, exportSubjectMemory,
      },
    });
  } catch (error) {
    await store.close().catch(() => undefined);
    throw error;
  }
  const built = await resolved.build((options) => agent(options));
  Object.defineProperty(built, '__config', { value: exportConfig, enumerable: false, configurable: true });
  Object.defineProperty(built, FOLDER_PRESET_EXPORT, { value: true });
  return built;
}
