/**
 * @module memory/io/forgetUserMemory
 *
 * One subject's memory deleted from a store for good: the tombstone first, then the traces, the pages and the vector
 * index, then a report that names every store reached and every store not reached, and each of the deletion's four
 * parts.
 */
import { messageOf } from '../../../api/runtime/memoryObserveFailures.js';
import type { MemoryRecipient } from '../../../api/runtime/memoryRecipients.js';
import type { AgentSession } from '../../../api/agent.js';
import type { SoulMind } from '../../../api/runtime/soulStore.js';
import { errorFields } from '../../../core/logging/events.js';
import { agentosVersion } from '../../learning/ledger/canonical.js';
import { memoryLog } from '../log.js';
import { CONVERSATION_SCOPE, conversationScopeKey, parseConversationScopeKey } from '../retrieval/store/conversationScopeKey.js';
import type { ForgottenLedger, SuppressionSubject } from '../suppression/ForgottenLedger.js';
import { guardedWrite } from '../suppression/guardedWrite.js';
import { onBarrierEnd } from '../retrieval/store/barrierSpan.js';
import { findPostgresBrainFamilies, hasBrainMarker } from '../retrieval/store/brain-tables.js';
import { isMissingTableError } from '../retrieval/store/missingTable.js';
import { parseScopeSubject, parseThreadSubject } from '../../learning/scopes.js';
import { brainOf } from './facade/handedBrain.js';
import { listNamedMemoryUsers, readStoredTraceRefs, type Memory } from './facade/Memory.js';
import { LEGACY_GMI_STORE, type LegacyGmiStore } from './legacyGmiStore.js';
import { LEGACY_SCOPE, legacyScopeIds } from './legacyMemory.js';
import { RETENTION_DAY_MS } from './retentionSweep.js';
import { deleteTracesForGood } from './deleteTracesForGood.js';
import { deletePagesBuiltFrom } from './pagesBuiltFrom.js';
import type { PagesListing } from '../../substrate/memory/wiki/types.js';

/** What one part of a deletion did: reached, with what it deleted, or missed, with why. */
export type PartOutcome = { reached: true; deleted: number } | { reached: false; reason: string };

/** One of a deletion's four parts, as its report lists it. */
type DeletionPart = ForgetMemoryReport['parts'][number];

/**
 * What a deletion did: the receipt a host keeps beside its own record of the request, which is what links the receipt
 * to the person. It never holds the subject's id, a hash of the id or any text of theirs.
 */
export interface ForgetMemoryReport {
  /** The tombstone's form, and whether this call wrote it (false when the ledger already held it). */
  tombstone: { form: 'keyed' | 'unkeyed'; written: boolean };
  /** Each store by name: reached with the number of rows deleted, or not reached with the reason. */
  stores: Array<{ store: string; reached: true; deleted: number } | { store: string; reached: false; reason: string }>;
  /** The compiled pages deleted, and each page that could not be. */
  pages: { deleted: number; failed: Array<{ id: string; reason: string }> };
  /** How many of the subject's pending writes and compiles the call waited for. */
  drained: number;
  /** How many of them were still running at the deadline. */
  pendingAtDeadline: number;
  /**
   * False when the passed GMI store was missed, anything was still pending at the deadline, or a part of
   * {@link parts} was not reached: a store the
   * call deletes from failed (the full-text index, the vector index and the write-ahead log included), a page failed,
   * the store holds memory from before per-user scope that nobody attributed, or open sessions kept what they hold of
   * the subject. The stores the call never reaches by design are named and do not count. The same call made again
   * resumes an incomplete deletion. The next open or tombstone replay retries when the soul store names the subject,
   * the passed GMI store names the user in its learning tables or as a speaker or contributor, or the active learning store
   * names the user in its namespace. Replay also deletes traces that are present again by their recorded trace ids.
   */
  complete: boolean;
  /** When the deletion ended, as an ISO 8601 time in UTC. */
  completedAt: string;
  /** The agent whose store this is. */
  agentId: string;
  /** The version of `@framers/agentos` that ran the deletion; `'unknown'` where it has no file system to read it from. */
  libraryVersion: string;
  /**
   * The deletion's four parts, always in this order, each reached with a count or missed with the reason:
   *
   * - `tombstone`: reached once the ledger holds the subject's tombstone; it deletes nothing itself, so its count is 0.
   * - `mind`: what an agent's mind held of the subject, deleted through it (`mind`): reached with the number of rows it
   *   deleted, 0 where it holds none or none of its memory is open in this process, and missed with the reason when
   *   its delete failed, which leaves the keys it failed on as they were for the deletion made again.
   * - `store`: the store's own pass. Reached, with the number of traces deleted, when every store the call deletes
   *   from was reached (the caller's own included), every page was deleted and no memory from before per-user scope
   *   is left unattributed; missed with each of those that failed.
   * - `sessions`: what open sessions hold of the subject, as the caller's `sessions` option answered; reached with 0
   *   when the caller passed none.
   */
  parts: Array<{ part: 'tombstone' | 'mind' | 'store' | 'sessions' } & PartOutcome>;
  /**
   * Who receives a person's text, as the caller listed them (`recipients()` on a souled agent). No deletion reaches
   * them: telling each one is the host's.
   */
  recipients: MemoryRecipient[];
}

/** What a deletion and a retention sweep need of one subject's page store. */
export interface SubjectPages {
  /** The subject's pages, each with the ids of the traces it was compiled from. */
  listPages(): Promise<Array<{ id: string; sources: string[] }>>;
  /** Deletes one page with its chunks, for good; with `only`, while it lists one of those traces. */
  deletePage(id: string, only?: PagesListing): Promise<unknown>;
}

export interface ForgetUserMemoryOptions {
  /** The store, opened with a forgotten-user ledger. */
  memory: Memory;
  /** Defaults to `memory.forgotten`. */
  ledger?: ForgottenLedger;
  /** The page store of one subject, by its conversation key. */
  wiki: { storeFor(scopeId: string): SubjectPages };
  /** A user, or an anonymous session. */
  subject: SuppressionSubject;
  /**
   * The agent whose store this is: its key for the subject is always deleted, with every other agent's key of the
   * subject the store's registry holds.
   */
  agentId: string;
  /** Waits for the subject's pending writes and compiles, up to the caller's deadline. Unset: nothing is pending. */
  drain?: () => Promise<{ drained: number; pendingAtDeadline: number }>;
  /** Runs the deletes in the subject's turn, after its writes and compiles. Unset: they run at once. */
  onChain?: <T>(work: () => Promise<T>) => Promise<T>;
  /**
   * How many of the subject's writes are running that `drain` did not count: those started after its wait was read.
   * It is read in the same step that places the deletes, with nothing awaited between, so no write starts between the
   * count and the placing. One running counts as running at the deadline: the deletes then run at once rather than
   * behind it on the subject's turn, and its guard takes it back when it lands. Unset: none.
   */
  runningSinceDrain?: () => number;
  /** False when a tombstone that is already written is being applied again, at open or on demand. Default true. */
  writeTombstone?: boolean;
  /**
   * The tombstone the caller wrote for this deletion before it started, as {@link writeTombstonesTogether} returns it
   * for each subject of a set: the deletion writes none, and reports this one.
   */
  writtenTombstone?: ForgetMemoryReport['tombstone'];
  /**
   * Entries the caller adds to the report: stores it reached itself, and stores it knows are not reached. They do not
   * change `complete`. A function is called once the tombstone is written and the deletes are done, so what it
   * deletes stays while the tombstone cannot be written; one that throws or rejects is named as "the caller's own
   * stores" not reached, and the report's `store` part is missed.
   */
  extraStores?: ForgetMemoryReport['stores'] | (() => ForgetMemoryReport['stores'] | Promise<ForgetMemoryReport['stores']>);
  /**
   * Empties what open sessions hold of the subject. It is called once the tombstone is written and the deletes are
   * done, before `extraStores`, so the sessions keep what they hold while the tombstone cannot be written. Its answer
   * is the report's `sessions` part: reached with the number of sessions emptied, or missed with why, which leaves the
   * report incomplete. A call that throws is the part missed. Unset: the part is reached with 0.
   */
  sessions?: () => PartOutcome | Promise<PartOutcome>;
  /** Who receives a person's text (`recipients()` of a souled agent), copied into the report. Unset: none is listed. */
  recipients?: readonly MemoryRecipient[];
  /**
   * The deletion side of a souled agent's mind, on either runtime and with cognitive memory on or off: each of the
   * subject's conversation keys, and each trace that names the user under another scope, is deleted through it first,
   * after the document chunks its rows were filed from and each trace's knowledge-graph copy and memory-graph node, and
   * then by the store's own pass, which reaches each row's vector and what the key still holds. A key the mind fails to
   * delete keeps what the mind did not delete of it, its traces, pages and registry row, so the deletion made again
   * finds it; the report's `mind` part is then missed. With no cognitive memory manager live in this process, it drops
   * each trace's archived original and access log by trace id, with no model or embedding call.
   * The report's stores name it as `cognitive memory`. Unset: the part is reached with 0.
   *
   * @internal
   */
  mind?: Pick<SoulMind, 'deleteKey' | 'deleteTraces'>;
  /** The caller's own stores failed: the report's `store` part is missed, and the report is incomplete. */
  alsoIncomplete?: boolean;
  /**
   * The passed GMI store's deletion, after the tombstone, mind, store and sessions. Its outcome changes `complete`
   * independently of those four parts. @internal
   */
  afterParts?: () => Promise<{ stores: ForgetMemoryReport['stores']; incomplete: boolean }>;
  /**
   * Whether the store holds memory from before per-user scope that nobody attributed, read when the deletes are
   * done.
   */
  legacyUnattributed?: () => Promise<boolean>;
  /**
   * The memory from before per-user scope a single person's install attributed to one user (`legacyMemory`). When
   * `ownerKey` is the subject's key for this agent, the deletion also deletes the legacy traces under each of `forms`
   * and each legacy compiled page, and then, once every such page is gone, the attribution. Any other subject never
   * touches it.
   */
  legacy?: LegacyDeletion;
  /**
   * Whether the report names each Brain table family of the ledger's schema the store's role may not read. Default
   * true; false for the erase of one Brain of several, whose caller names them once. @internal
   */
  otherFamilies?: boolean;
  /** Whether the agent has RelationshipEngine enabled (emits a `'relationship store'` report entry even on 0 rows). @internal */
  relationshipActive?: boolean;
}

/** What a deletion of the owner of attributed legacy memory reaches: see {@link ForgetUserMemoryOptions.legacy}. */
export interface LegacyDeletion {
  /** The conversation key the legacy memory is attributed to; undefined when it is attributed to nobody. */
  ownerKey: string | undefined;
  /** The written forms of the agent's plain scope id the legacy traces sit under. */
  forms: readonly string[];
  /** The legacy pages on disk: only the compiled ones (`parsed`) are the owner's. */
  pages: { list(): Promise<Array<{ id: string; parsed: boolean }>>; deletePage(id: string): Promise<unknown> };
  /** Removes the attribution. */
  clearOwner(): Promise<void>;
}

/** The stores a deletion never reaches, each with why. */
const NEVER_REACHED: ForgetMemoryReport['stores'] = [
  {
    store: "a conversation's own history",
    reached: false,
    reason: "the host's conversation store keeps a conversation's messages until the host deletes them",
  },
  { store: "documents ingested outside the subject's scope", reached: false, reason: 'they carry no subject to find them by' },
  { store: 'memory under the organization scope', reached: false, reason: "it is the organization's" },
];

/**
 * Deletes every trace of one scope for good, the document chunks its traces were filed from with their text: the
 * traces first, with their chunks, then whatever the scope still holds (a wiki page's chunks, the knowledge-graph
 * copies filed under it) and, for a conversation scope with no page left, its registry row.
 *
 * @returns How many trace rows it deleted.
 */
export async function deleteScopeWithDocuments(memory: Memory, scope: string, scopeId: string): Promise<number> {
  const ids = await memory.tracesStoredBefore(scope, scopeId, Number.MAX_SAFE_INTEGER);
  const { deleted } = await memory.deleteTraces(ids, { documentChunks: 'delete' });
  return deleted + (await memory.deleteScope(scope, scopeId)).deleted;
}

/**
 * Deletes each page that lists one of `ids` under a key `skip` does not name, after naming its other sources for that
 * key's next compile. Call it while the rows are still there. A page that stays is named in `pages.failed`, and a
 * lookup that fails as every page; the traces they are found by are recorded for the next re-application.
 *
 * @throws What the ledger throws when it cannot record them. The caller then keeps the rows, which find the pages too.
 */
async function deletePagesElsewhere(input: {
  memory: Memory;
  wiki: { storeFor(scopeId: string): SubjectPages };
  ids: readonly string[];
  skip: (scopeId: string) => boolean;
  pages: ForgetMemoryReport['pages'];
  recordDeleted: (ids: readonly string[]) => Promise<void>;
}): Promise<void> {
  const { memory, wiki, ids, skip, pages } = input;
  if (ids.length === 0) return;
  const gone = new Set(ids);
  const retry = new Set<string>();
  let citing: Awaited<ReturnType<Memory['pagesCitingTraces']>> = [];
  try {
    citing = await memory.pagesCitingTraces(ids);
  } catch (error) {
    pages.failed.push({ id: '(all pages)', reason: messageOf(error) });
    for (const id of ids) retry.add(id);
  }
  for (const { scopeId, pageId, sources } of citing) {
    if (skip(scopeId)) continue;
    await deletePagesBuiltFrom({
      memory, scopeId, gone, pages: [{ id: pageId, sources }],
      store: { deletePage: (id, only) => wiki.storeFor(scopeId).deletePage(id, only) },
      onDeleted: () => { pages.deleted += 1; },
      onFailure: (page, error) => {
        pages.failed.push({ id: page.id, reason: messageOf(error) });
        // All of them: a compile may have given the page another of these sources since it was read.
        for (const id of ids) retry.add(id);
      },
    });
  }
  if (retry.size > 0) await input.recordDeleted([...retry]);
}

/** A `user`, `persona` or `thread` scope id, as a store holds it. */
type LearnerScope = { scope: 'user' | 'persona' | 'thread'; scopeId: string };

/**
 * The person or the session each of the store's `user` and `persona` scope ids is filed for (`parseScopeSubject`), and
 * the session each `thread` scope id in a session form is filed for (`parseThreadSubject`), in one of `namespaces`. An
 * agent's own persona memory (the forms of its id under `persona`, an id that may hold `::`) is no one's.
 */
async function learnerScopesOf(
  memory: Memory,
  namespaces: readonly string[],
  agentId: string,
): Promise<{ owned: Array<LearnerScope & { owner: SuppressionSubject }>; unreadable: number }> {
  const { encoded, scopes } = await memory.listLearnerScopeIds();
  const agentOwn = new Set(legacyScopeIds(agentId));
  const owned: Array<LearnerScope & { owner: SuppressionSubject }> = [];
  let unreadable = 0;
  for (const { scope, scopeId } of scopes) {
    if (scope === 'persona' && agentOwn.has(scopeId)) continue;
    const parsed = scope === 'thread' ? parseThreadSubject(scopeId) : parseScopeSubject(scope, scopeId, encoded);
    if (parsed === 'unreadable') unreadable += 1;
    else if (parsed !== undefined && namespaces.includes(parsed.namespace)) {
      owned.push({ scope, scopeId, owner: { kind: parsed.kind, id: parsed.id } });
    }
  }
  return { owned, unreadable };
}

/**
 * The exact `user`, `persona` and `thread` scope ids of the store filed for `subject` in one of `namespaces`, read back
 * from their forms (`parseScopeSubject`, `parseThreadSubject`): for a user, the learner's own `user` and `persona`
 * scopes; for a session, its session's `user` and `persona` scopes (a turn with no learner files there) and its
 * threads in the session form. Exact ids, never a prefix.
 *
 * @internal
 */
export async function scopesFiledFor(
  memory: Memory,
  subject: SuppressionSubject,
  namespaces: readonly string[],
  agentId: string,
): Promise<LearnerScope[]> {
  const { owned } = await learnerScopesOf(memory, namespaces, agentId);
  return owned
    .filter(({ owner }) => owner.kind === subject.kind && owner.id === subject.id)
    .map(({ scope, scopeId }) => ({ scope, scopeId }));
}

/**
 * Every user and session the store's `user`, `persona` and session-form `thread` scope ids are filed for in one of
 * `namespaces`, each once, and how many of the `user` and `persona` ids in a learner's or a session's form do not read
 * back (left out).
 *
 * @internal
 */
export async function subjectsOfLearnerScopes(
  memory: Memory,
  namespaces: readonly string[],
  agentId: string,
): Promise<{ subjects: SuppressionSubject[]; unreadable: number }> {
  const { owned, unreadable } = await learnerScopesOf(memory, namespaces, agentId);
  const subjects = new Map<string, SuppressionSubject>();
  for (const { owner } of owned) subjects.set(`${owner.kind}\u0000${owner.id}`, owner);
  return { subjects: [...subjects.values()], unreadable };
}

/**
 * What the store finds of each trace through its row alone, deleted before a mind deletes the rows: the document chunks
 * the traces were filed from, with their text, and each trace's knowledge-graph copy, with its text, and memory-graph
 * node. Once a row is gone, nothing finds them by the trace again.
 */
async function deleteWhatRowsName(memory: Memory, ids: readonly string[]): Promise<void> {
  await memory.deleteDocumentChunksOf(ids);
  await memory.deleteGraphRecordsOf(ids);
}

/** What a deletion's mind part did: the rows the mind deleted, the first failure of its deletes, and how many failed. */
interface MindTally {
  deleted: number;
  failure?: string;
  failures?: number;
}

/**
 * Deletes named traces for good: with a mind, first what the store finds by each row (the document chunks the rows
 * were filed from, and each trace's knowledge-graph copy and memory-graph node), while the rows still name them; then
 * the mind's delete, which takes the rows with what the mind keeps of each; then the store's own delete, which reaches
 * the trace's vector and any row the mind left. A mind whose delete fails leaves the traces it did not delete, for the
 * deletion made again, and its failure is counted.
 *
 * @returns How many rows the store's own delete took.
 * @throws When the store's graph cannot delete the copies: before the mind is asked, so every row stays.
 */
async function deleteTracesThroughMind(
  memory: Memory,
  mind: ForgetUserMemoryOptions['mind'],
  ids: readonly string[],
  tally: MindTally,
): Promise<number> {
  if (ids.length === 0) return 0;
  if (mind) {
    await deleteWhatRowsName(memory, ids);
    try {
      const { deleted } = await mind.deleteTraces(ids);
      tally.deleted += deleted;
      if (deleted > 0) memory.markErasureOwed();
    } catch (error) {
      tally.failure ??= messageOf(error);
      tally.failures = (tally.failures ?? 0) + 1;
      // A delete that failed part way may have deleted rows: their words leave the indexes with this deletion's rebuild.
      memory.markErasureOwed();
      return 0;
    }
  }
  return (await memory.deleteTraces(ids, { documentChunks: 'delete' })).deleted;
}

/**
 * Deletes for good what a user said under scopes that are not theirs (the traces whose metadata names them as
 * speaker or contributor), with the document chunks those traces were filed from, and each page of another user's or session's
 * conversation compiled from such a trace. With a mind, each batch is deleted through it first
 * ({@link deleteTracesThroughMind}). A trace under a key of the user's that the mind failed to delete (`kept`) is left.
 *
 * Under each such conversation scope the pages go first, each whole, after the scope's registry row names the page's
 * other sources for the next compile to build the page again from. While a page is left, the scope's traces of the
 * user stay too, so the deletion made again finds the page by them. Once the traces are deleted, the call waits for a
 * compile of the scope that is running, which may have read them first, and deletes the page that compile wrote.
 * The user's own conversation keys (`ownKeys`) are left to the caller.
 */
async function deleteWhatTheUserSaidElsewhere(input: {
  memory: Memory;
  wiki: { storeFor(scopeId: string): SubjectPages };
  userId: string;
  ownKeys: readonly string[];
  kept: ReadonlySet<string>;
  pages: ForgetMemoryReport['pages'];
  tally: { deleted: number };
  mind: ForgetUserMemoryOptions['mind'];
  mindTally: MindTally;
  /**
   * Takes the wait for a running compile of another subject's scope, and the delete of the page it wrote, to run once
   * the caller has released the store's write barrier: that compile waits for the barrier before it writes its page.
   * Unset: both run in place.
   */
  later?: (task: () => Promise<void>) => void;
  /**
   * Whether the deletion's report is still being built. A task `later` took that runs once it has been returned counts
   * its pages apart, so the report the caller holds does not change after it was returned. Unset: always.
   */
  reporting?: () => boolean;
  /**
   * Records traces as deleted in the ledger ({@link ForgottenLedger.markTracesDeleted}). Called before a scope's
   * traces are deleted, in the deletion's transaction: a page a compile writes from them afterwards is found by the ids
   * it lists at the next re-application, even when the process ends before the page is deleted.
   */
  recordDeleted: (ids: readonly string[]) => Promise<void>;
}): Promise<void> {
  const { memory, wiki, tally, mind, mindTally } = input;
  const named = (await memory.tracesNamingUser(input.userId)).filter(
    (trace) => !(trace.scope === CONVERSATION_SCOPE && input.kept.has(trace.scopeId)),
  );
  const namedIds = new Set(named.map((trace) => trace.id));
  const byScope = new Map<string, string[]>();
  const elsewhere: string[] = [];
  for (const trace of named) {
    const owner = trace.scope === CONVERSATION_SCOPE ? parseConversationScopeKey(trace.scopeId)?.subject : undefined;
    if (owner && owner.kind !== 'operator' && !input.ownKeys.includes(trace.scopeId)) {
      byScope.set(trace.scopeId, [...(byScope.get(trace.scopeId) ?? []), trace.id]);
    } else {
      elsewhere.push(trace.id);
    }
  }

  /**
   * Deletes the scope's pages compiled from what the user said, counted in `pages` (the report's, unless given); the
   * first failure when one of them is left.
   */
  const removePages = async (
    scopeId: string,
    pages: ForgetMemoryReport['pages'] = input.pages,
  ): Promise<{ error: unknown } | undefined> => {
    let left: { error: unknown } | undefined;
    await deletePagesBuiltFrom({
      memory, store: wiki.storeFor(scopeId), scopeId, gone: namedIds,
      onDeleted: () => { pages.deleted += 1; },
      onFailure: (page, error) => {
        left ??= { error };
        pages.failed.push({ id: page.id, reason: messageOf(error) });
      },
    });
    return left;
  };

  // A page under a third key can list one of these traces too. The scopes' own pages go in the loop below.
  await deletePagesElsewhere({
    memory, wiki, ids: [...namedIds], pages: input.pages,
    skip: (scopeId) => input.ownKeys.includes(scopeId) || byScope.has(scopeId),
    recordDeleted: input.recordDeleted,
  });
  tally.deleted += await deleteTracesThroughMind(memory, mind, elsewhere, mindTally);
  for (const [scopeId, ids] of byScope) {
    // A page left keeps the traces it was compiled from, so a later deletion or re-application still finds them.
    if ((await removePages(scopeId)) !== undefined) continue;
    // Recorded as deleted before they go, in the deletion's transaction: a compile of the scope that read them before
    // they went writes its page when it ends, and a page left then, or one whose delete a process that ended never
    // made, is found by the ids it lists at the next re-application. A record that fails leaves the traces in place,
    // and the deletion says so in its report.
    await input.recordDeleted(ids);
    tally.deleted += await deleteTracesThroughMind(memory, mind, ids, mindTally);
    // That compile's page goes too. A compile that starts after the delete no longer finds the traces.
    const afterItsCompile = async (into?: ForgetMemoryReport['pages']): Promise<{ error: unknown } | undefined> => {
      await memory.waitForScopeChanges(scopeId);
      return removePages(scopeId, into);
    };
    if (input.later) {
      input.later(async () => {
        // Run once the report has been returned, its pages are counted apart: the report the caller holds stays as
        // it was returned, and what is left is said in one line.
        const reporting = input.reporting?.() ?? true;
        const into = reporting ? input.pages : { deleted: 0, failed: [] };
        try {
          const left = await afterItsCompile(into);
          if (left !== undefined && !reporting) memoryLog.warn('memory.erasure_unfinished', errorFields(left.error));
        } catch (error) {
          if (reporting) input.pages.failed.push({ id: '(all pages)', reason: messageOf(error) });
          // The traces are recorded as deleted: the next re-application looks for a page left.
          memoryLog.warn('memory.erasure_unfinished', errorFields(error));
        }
      });
    } else {
      await afterItsCompile();
    }
  }
}

/**
 * Writes the tombstones of a deletion of several subjects (a person and the sessions linked to them) as one write to
 * the ledger, before anything of theirs is deleted: the copy's one transaction holds all of them or none, and then the
 * store's ({@link ForgottenLedger.markForgottenTogether}). The corrections the copy keeps under each subject's keys,
 * this agent's and any other agent's, are found under the copy's lock and deleted in that same transaction. So a deletion cut short after the
 * copy committed leaves every subject of the set forgotten, and the next re-application of the tombstones deletes what
 * each still holds, found by the subject alone, with no link between them kept anywhere; one cut short before it
 * leaves every subject as it was. Each subject's deletion then runs with `writtenTombstone` set to its entry.
 *
 * @returns Each subject's tombstone as its deletion reports it, in order.
 * @throws TypeError when a subject has another kind or no id, or an id no conversation key can be built from.
 * @throws What the ledger throws when the tombstones cannot be written to both of its copies: nothing is deleted.
 * @internal
 */
export async function writeTombstonesTogether(
  ledger: ForgottenLedger,
  agentId: string,
  subjects: readonly SuppressionSubject[],
): Promise<Array<ForgetMemoryReport['tombstone']>> {
  // Each subject's key under this agent; the copy's corrections under any agent's key of theirs are found under the
  // copy's lock, in the tombstones' own transaction.
  const keys = subjects.map((subject) => conversationScopeKey(agentId, subject));
  const { form, written } = await ledger.markForgottenTogether(subjects, { dropCorrectionsOf: keys });
  return written.map((one) => ({ form, written: one }));
}

/**
 * Deletes one subject's memory from a store for good and keeps it deleted.
 *
 * On a PostgreSQL store the tombstone and the deletes that follow it hold the store's write barrier exclusively, in
 * one transaction on one connection: no write of any subject, in any process, runs between them, and a write that
 * was waiting reads the tombstone once they have committed. The deletes then run at once, without the subject's own
 * turn (`onChain`): a write that holds that turn is waiting for the barrier.
 *
 * In order: the subject's pending writes and compiles are waited for (`drain`); the tombstone is written to the
 * ledger's copy and then to the store, and from then on every new write of the subject is refused; the subject's
 * conversation traces are deleted under this agent's key and under every other agent's key of the subject, the
 * soft-deleted rows, the graph copies, the full-text entries and the document chunks with them, through the agent's
 * mind first when the caller passes one (`mind`), which takes what the mind keeps of each; for a user, the
 * traces that name the user under other scopes, after each page of another user or session compiled from one of
 * them, which the next compile builds again from that subject's own traces; each compiled page of the subject with
 * its chunks; the scope's registry row; for the user older memory is attributed to (`legacy`), that memory and the
 * attribution; then the full-text index is rebuilt where a delete's own rebuild failed, the vector index is written
 * again from what is left, and the write-ahead log is emptied. A
 * page left keeps the traces it was found by, so the deletion made again finds it. A store that throws is named as
 * not reached and the next one still runs. No model call is made, and `Memory.forget()` (a soft delete) is never used.
 *
 * @returns The report. One `memory.forget_done` line is logged with its counts; when the report is not complete, one
 *   `memory.forget_incomplete` warn line follows it, with each part reached or missed.
 * @throws TypeError when the subject has another kind or no id, or an id no conversation key can be built from: a
 *   missing id never widens the deletion.
 * @throws Error when the store has no forgotten-user ledger.
 * @throws What the ledger throws when the tombstone cannot be written to both of its copies: nothing is deleted
 *   without it.
 */
export async function forgetUserMemory(options: ForgetUserMemoryOptions): Promise<ForgetMemoryReport> {
  const { memory, agentId } = options;
  const given = options.subject as { kind?: unknown; id?: unknown } | null | undefined;
  const kind = given?.kind;
  const id = given?.id;
  if ((kind !== 'user' && kind !== 'session') || typeof id !== 'string' || id === '') {
    throw new TypeError('forgetUserMemory: name the subject by a non-empty id');
  }
  const subject: SuppressionSubject = { kind, id };
  const ledger = options.ledger ?? memory.forgotten;
  if (!ledger) throw new Error('forgetUserMemory: the store has no forgotten-user ledger');
  const ownKey = conversationScopeKey(agentId, subject);

  const waited = (await options.drain?.()) ?? { drained: 0, pendingAtDeadline: 0 };
  const { drained } = waited;
  /** The writes the wait left running, with those the caller counts as started since, read as the deletes are placed. */
  let pendingAtDeadline = waited.pendingAtDeadline;

  /**
   * The tombstone, with the corrections the ledger's copy keeps under each of the subject's keys deleted in its own
   * write to the copy: a tombstone the copy refuses deletes none of them, and nothing else.
   */
  const writeTombstone = async (): Promise<ForgetMemoryReport['tombstone']> => {
    const keys = new Set([ownKey]);
    let kept: Awaited<ReturnType<ForgottenLedger['keptCorrections']>> = [];
    try {
      kept = await ledger.keptCorrections();
    } catch {
      // A copy that cannot be read refuses the tombstone below with the ledger's own error; the agent's own key is named.
    }
    for (const row of kept) {
      const owner = parseConversationScopeKey(row.scopeId)?.subject;
      if (owner !== undefined && owner.kind !== 'operator' && owner.kind === subject.kind && owner.id === subject.id) keys.add(row.scopeId);
    }
    const { form, written } = await ledger.markForgotten(subject, { dropCorrectionsOf: [...keys] });
    return { form, written };
  };
  /** What waits for work of this process that can itself be waiting for the store's write barrier: run once it is released. */
  const afterRelease: Array<() => Promise<void>> = [];
  /** Whether the report is still being built: false once the tasks that run before it is returned have run. */
  let reporting = true;

  const pages: ForgetMemoryReport['pages'] = { deleted: 0, failed: [] };
  const mind = options.mind;
  /** What the mind deleted, and why its delete failed, when it did. */
  const mindTally: MindTally = { deleted: 0 };
  const deletes = async (): Promise<{ stores: ForgetMemoryReport['stores']; rows: number }> => {
    // On PostgreSQL, before any row is touched: a re-file of the Brain's scope ids, which takes this lock and then moves
    // rows, runs wholly before the deletes or wholly after them, and never waits for a row this transaction holds.
    await memory.lockScopeIdForm();
    const stores: ForgetMemoryReport['stores'] = [];
    let traces = 0;
    /** The traces deleted with a scope's registry row, after the vector index's count was taken. */
    let withRegistryRows = 0;

    // Conversation memory: this agent's key of the subject, and the subject's key under each other agent of the store.
    const keys = [ownKey];
    /** {@link deletePagesElsewhere} for some of the subject's traces; their own pages go in the whole-key pass below. */
    const pagesElsewhere = (ids: readonly string[]): Promise<void> =>
      deletePagesElsewhere({
        memory, wiki: options.wiki, ids, pages,
        skip: (scopeId) => keys.includes(scopeId),
        recordDeleted: (gone) => ledger.markTracesDeleted(gone),
      });
    /** Keys kept for another attempt after a failed ledger write or mind deletion. */
    const kept = new Set<string>();
    let conversation = 0;
    let conversationFailure: string | undefined;
    try {
      // The registry's keys, and the keys the traces and pages hold, so a key whose registry row is missing (a Brain
      // another writer filed in, which no open of this library registered) is found too.
      const named = [
        ...(await memory.listScopes({ scope: CONVERSATION_SCOPE, kind: subject.kind })).map((row) => row.scopeId),
        ...(await memory.listConversationKeys()),
      ];
      for (const scopeId of named) {
        const other = parseConversationScopeKey(scopeId)?.subject;
        if (!other || other.kind === 'operator') continue;
        if (other.kind === subject.kind && other.id === subject.id && !keys.includes(scopeId)) keys.push(scopeId);
      }
      // A page that an earlier deletion could not take is found by the traces it recorded: their rows are gone. A
      // re-application looks for those pages itself, once for all its subjects.
      if (options.writeTombstone !== false) {
        try {
          await pagesElsewhere(await ledger.deletedTraceIds());
        } catch (error) {
          pages.failed.push({ id: '(all pages)', reason: messageOf(error) });
        }
      }
      for (const key of keys) {
        const ids = await memory.tracesStoredBefore(CONVERSATION_SCOPE, key, Number.MAX_SAFE_INTEGER);
        try {
          await pagesElsewhere(ids);
        } catch (error) {
          conversationFailure ??= messageOf(error);
          kept.add(key);
          continue;
        }
        if (mind) {
          await deleteWhatRowsName(memory, ids);
          try {
            const { deleted } = await mind.deleteKey(key);
            mindTally.deleted += deleted;
            if (deleted > 0) memory.markErasureOwed();
          } catch (error) {
            mindTally.failure ??= messageOf(error);
            // A delete that failed part way may have deleted rows. The rebuild takes their words out of the indexes.
            memory.markErasureOwed();
            kept.add(key);
            continue;
          }
        }
        conversation += (await memory.deleteTraces(ids, { documentChunks: 'delete' })).deleted;
        conversation += (await memory.deleteScope(CONVERSATION_SCOPE, key)).deleted;
      }
    } catch (error) {
      conversationFailure = messageOf(error);
    }
    traces += conversation;

    // What the user said on someone else's session, filed under that session's scope, with each page of that scope
    // compiled from it.
    let naming: ForgetMemoryReport['stores'][number] | undefined;
    if (subject.kind === 'user') {
      const store = 'traces that name the user under other scopes';
      // Counted as they go, so the traces deleted before a failure still count for the vector index.
      const tally = { deleted: 0 };
      try {
        await deleteWhatTheUserSaidElsewhere({
          memory,
          wiki: options.wiki,
          userId: subject.id,
          ownKeys: keys,
          kept,
          pages,
          tally,
          mind,
          mindTally,
          recordDeleted: (ids) => ledger.markTracesDeleted(ids),
          reporting: () => reporting,
          ...(ledger.heldBarrier() === 'exclusive'
            ? {
                later: (task: () => Promise<void>): void => {
                  afterRelease.push(task);
                },
              }
            : {}),
        });
        naming = { store, reached: true, deleted: tally.deleted };
      } catch (error) {
        naming = { store, reached: false, reason: messageOf(error) };
      }
      traces += tally.deleted;
    }

    // A learner's own scopes (a user's `user` and `persona` scopes), or a session's own `user` and `persona` scopes, in
    // each namespace the ledger reads, found by reading each such scope id back: a learner's turn files there under no
    // conversation key, and a turn with no learner under its session's. Named in the report when the store holds any.
    // On PostgreSQL the Brain's scope-id form lock is taken first on the deletion's transaction, so a re-file waits for
    // it (or the deletion for one running); a re-file another handle commits during the step elsewhere moves the ids to
    // the encoded form, and the step runs again on the ids it moved.
    let scoped: ForgetMemoryReport['stores'][number] | undefined;
    {
      const store = 'learner and session scopes';
      let deleted = 0;
      let found = 0;
      try {
        // On SQLite in the turn re-files run in, so ids read here name the same rows when they are deleted.
        await memory.withScopeIdsSettled(async () => {
          for (let pass = 0; pass < 2; pass += 1) {
            const encodedBefore = await memory.scopeIdFormEncoded();
            const scopes = await scopesFiledFor(memory, subject, ledger.namespaces, agentId);
            found += scopes.length;
            for (const { scope, scopeId } of scopes) {
              const ids = await memory.tracesStoredBefore(scope, scopeId, Number.MAX_SAFE_INTEGER);
              await pagesElsewhere(ids);
              if (mind) {
                const failuresBefore = mindTally.failures ?? 0;
                deleted += await deleteTracesThroughMind(memory, mind, ids, mindTally);
                // A scope whose traces the mind failed to delete keeps its rows for the deletion made again.
                if ((mindTally.failures ?? 0) > failuresBefore) continue;
              } else {
                // What the rows name (document chunks, graph copies) first, while they still name it.
                await deleteWhatRowsName(memory, ids);
                deleted += (await memory.deleteTraces(ids, { documentChunks: 'delete' })).deleted;
              }
              deleted += (await memory.deleteScope(scope, scopeId)).deleted;
            }
            if (encodedBefore || !(await memory.scopeIdFormEncoded())) break;
          }
        });
        if (found > 0) scoped = { store, reached: true, deleted };
      } catch (error) {
        scoped = { store, reached: false, reason: messageOf(error) };
      }
      traces += deleted;
    }

    // Pages, one by one, so each page that fails is named. A page is deleted whole, with its chunks. A key the mind
    // failed to delete keeps its pages with its traces.
    for (const key of keys) {
      if (kept.has(key)) continue;
      let pageIds: string[];
      try {
        pageIds = (await memory.listPageRows(key)).map((row) => row.pageId);
      } catch (error) {
        pages.failed.push({ id: '(all pages)', reason: messageOf(error) });
        continue;
      }
      const store = pageIds.length > 0 ? options.wiki.storeFor(key) : undefined;
      let left = false;
      for (const pageId of pageIds) {
        try {
          await store?.deletePage(pageId);
          pages.deleted += 1;
        } catch (error) {
          left = true;
          pages.failed.push({ id: pageId, reason: messageOf(error) });
        }
      }
      // The scope's registry row goes once it holds no trace and no page: the delete made again removes it.
      if (!left && conversationFailure === undefined) {
        try {
          const more = (await memory.deleteScope(CONVERSATION_SCOPE, key)).deleted;
          conversation += more;
          withRegistryRows += more;
        } catch (error) {
          conversationFailure = messageOf(error);
        }
      }
    }
    stores.push(
      conversationFailure === undefined
        ? { store: 'conversation memory', reached: true, deleted: conversation }
        : { store: 'conversation memory', reached: false, reason: conversationFailure },
    );
    if (naming) stores.push(naming);
    if (scoped) stores.push(scoped);

    // Native Brain relationship erasure inside ledger.exclusively(), strictly targeting counterparty_kind = 'user'.
    if (subject.kind === 'user') {
      const store = 'relationship store';
      let relDeleted = 0;
      let relFailure: string | undefined;
      try {
        const brain = brainOf(memory);
        for (const table of [
          brain.tables.agentos_relationship_events,
          brain.tables.agentos_relationships,
        ]) {
          if (!(await hasBrainMarker(brain.adapter, table))) continue;
          try {
            const res = await brain.run(
              `DELETE FROM ${table} WHERE brain_id = ? AND counterparty_kind = 'user' AND counterparty_id = ?`,
              [brain.brainId, subject.id],
            );
            if (res.changes > 0) memory.oweLogCheckpoint();
            relDeleted += res.changes;
          } catch (error) {
            if (!isMissingTableError(error)) throw error;
          }
        }
      } catch (error) {
        relFailure = messageOf(error);
      }
      if (relFailure !== undefined) {
        stores.push({ store, reached: false, reason: relFailure });
      } else if (relDeleted > 0 || options.relationshipActive === true) {
        stores.push({ store, reached: true, deleted: relDeleted });
      }
      withRegistryRows += relDeleted;
    }

    // The older memory attributed to this user: its traces, then its compiled pages, then the attribution, which stays
    // while a page is left so a later deletion still finds it. A page whose front matter cannot be read is nobody's.
    const legacy = options.legacy;
    if (legacy && legacy.ownerKey !== undefined && legacy.ownerKey === ownKey) {
      const store = 'legacy memory attributed to the user';
      let legacyTraces = 0;
      let legacyFailure: string | undefined;
      try {
        for (const form of legacy.forms) {
          await pagesElsewhere(await memory.tracesStoredBefore(LEGACY_SCOPE, form, Number.MAX_SAFE_INTEGER));
          legacyTraces += await deleteScopeWithDocuments(memory, LEGACY_SCOPE, form);
        }
        let left = false;
        for (const page of await legacy.pages.list()) {
          if (!page.parsed) continue;
          try {
            await legacy.pages.deletePage(page.id);
            pages.deleted += 1;
          } catch (error) {
            left = true;
            pages.failed.push({ id: page.id, reason: messageOf(error) });
          }
        }
        if (!left) await legacy.clearOwner();
      } catch (error) {
        legacyFailure = messageOf(error);
      }
      traces += legacyTraces;
      // One entry, whatever step failed: the traces deleted before a failure are still counted for the vector index.
      stores.push(
        legacyFailure === undefined ? { store, reached: true, deleted: legacyTraces } : { store, reached: false, reason: legacyFailure },
      );
    }

    // Each delete rebuilt the full-text index; one whose rebuild failed left the deleted words in it, tried again here.
    try {
      await memory.finishFullTextIndex();
    } catch (error) {
      stores.push({ store: 'full-text index', reached: false, reason: messageOf(error) });
    }

    // A delete only marks a vector in the index: the index is written again from the traces that are left.
    // In a holder, with no step of the index queued, the rewrite is queued first in the same step as that check, runs
    // in this transaction, and is waited for.
    const rewrite = ledger.heldBarrier() === undefined ? memory.rebuildVectorIndex() : memory.rebuildVectorIndexIfIdle();
    if (rewrite !== undefined) {
      try {
        await rewrite;
        stores.push({ store: 'vector index', reached: true, deleted: traces });
      } catch (error) {
        stores.push({ store: 'vector index', reached: false, reason: messageOf(error) });
      }
    } else {
      // In a holder of a PostgreSQL store's write barrier, with a step of the index queued before it, the rewrite runs
      // once the holder's transaction has ended, as the deletes' marks in the index do: that step reads on the store's
      // pool, and waiting for it here would keep the connection it waits for. A deletion that opened the holder itself
      // runs the rewrite before its report is built. Under a holder of the caller's, the part stays missed: one that
      // fails after the report was returned says so in one line, and is owed to the next re-application.
      const at = stores.length;
      stores.push({ store: 'vector index', reached: false, reason: "the vector index is written again once the store's write barrier is released" });
      const counted = traces;
      afterRelease.push(async () => {
        try {
          await memory.rebuildVectorIndex();
          if (reporting) stores[at] = { store: 'vector index', reached: true, deleted: counted };
        } catch (error) {
          if (reporting) stores[at] = { store: 'vector index', reached: false, reason: messageOf(error) };
          else memoryLog.warn('memory.erasure_unfinished', errorFields(error));
        }
      });
    }

    // The log still holds the pages written before the deletes until it is moved into the store's file.
    try {
      const { log } = await memory.checkpointLog();
      if (log === 'emptied') stores.push({ store: 'write-ahead log', reached: true, deleted: 0 });
      if (log === 'busy') {
        stores.push({
          store: 'write-ahead log',
          reached: false,
          reason: 'another connection held the log; the deleted bytes stay in it until its next checkpoint',
        });
      }
    } catch (error) {
      stores.push({ store: 'write-ahead log', reached: false, reason: messageOf(error) });
    }
    // On PostgreSQL, under the barrier held alone: each Brain table family of the ledger's schema the store's role may
    // not read is named as not reached. The subject's memory there is neither read nor deleted.
    if (options.otherFamilies !== false) stores.push(...(await unreadableFamilies(ledger, memory)));
    return { stores, rows: traces + withRegistryRows };
  };

  // A write stuck past the deadline holds the subject's turn: the deletes then run at once, and the guard takes that
  // write back when it lands. A holder of a PostgreSQL store's write barrier runs them at once too: a write that holds
  // the subject's turn is waiting for the barrier, and reads the tombstone once this transaction has committed.
  const { tombstone, ran } = await ledger.exclusively(async () => {
    const written: ForgetMemoryReport['tombstone'] =
      options.writtenTombstone !== undefined
        ? { form: options.writtenTombstone.form, written: options.writtenTombstone.written }
        : options.writeTombstone === false
          ? { form: ledger.keyed ? 'keyed' : 'unkeyed', written: false }
          : await writeTombstone();
    const alone = ledger.heldBarrier() === 'exclusive';
    // Counted in the step that places the deletes, nothing awaited between: a write of the subject that started while
    // the deletion waited for the ledger is counted, and it cannot start between the count and the placing. Set, not
    // added to, so a holder that runs this again counts once.
    pendingAtDeadline = waited.pendingAtDeadline + (options.runningSinceDrain?.() ?? 0);
    const done = !alone && options.onChain && pendingAtDeadline === 0 ? await options.onChain(deletes) : await deletes();
    return { tombstone: written, ran: done };
  });
  await runOnceReleased(ledger, afterRelease);
  // From here on the report is the caller's: a task deferred past the end of an outer holder counts its pages apart.
  reporting = false;

  // What open sessions hold of the subject goes once the tombstone is written and the deletes are done.
  let sessions: PartOutcome = { reached: true, deleted: 0 };
  if (options.sessions) {
    try {
      const answer = await options.sessions();
      sessions = answer.reached ? { reached: true, deleted: answer.deleted } : { reached: false, reason: answer.reason };
    } catch (error) {
      sessions = { reached: false, reason: messageOf(error) };
    }
  }
  let extra: ForgetMemoryReport['stores'];
  /** Why the caller's own callback failed, after the deletes ran: the report still comes back. */
  let extraFailure: string | undefined;
  try {
    extra = typeof options.extraStores === 'function' ? await options.extraStores() : (options.extraStores ?? []);
  } catch (error) {
    extraFailure = messageOf(error);
    extra = [{ store: "the caller's own stores", reached: false, reason: extraFailure }];
  }
  const stores: ForgetMemoryReport['stores'] = [...ran.stores, ...NEVER_REACHED.map((entry) => ({ ...entry })), ...extra];
  let legacy = false;
  if (options.legacyUnattributed) {
    try {
      legacy = await options.legacyUnattributed();
    } catch {
      // Unknown whether older memory is left: the report does not say the store holds none.
      legacy = true;
    }
  }
  if (legacy) stores.push({ store: 'legacy memory under the agent scope', reached: false, reason: 'unattributed' });

  // The store's own pass: each store the call deletes from that failed, the pages left, the caller's own stores that
  // failed, and older memory nobody attributed. Any of them leaves the part missed.
  const missed = ran.stores.flatMap((entry) => (entry.reached ? [] : [`${entry.store}: ${entry.reason}`]));
  if (pages.failed.length > 0) missed.push(pages.failed.length === 1 ? '1 page not deleted' : `${pages.failed.length} pages not deleted`);
  if (options.alsoIncomplete === true) missed.push("a store of the caller's own was not reached");
  if (extraFailure !== undefined) missed.push(`the caller's own stores: ${extraFailure}`);
  if (legacy) missed.push('legacy memory under the agent scope: unattributed');
  // Reached by here: a tombstone that cannot be written throws before anything is deleted.
  const tombstonePart: DeletionPart = { part: 'tombstone', reached: true, deleted: 0 };
  // What an agent's mind held: none without one.
  const mindPart: DeletionPart =
    mindTally.failure === undefined
      ? { part: 'mind', reached: true, deleted: mindTally.deleted }
      : { part: 'mind', reached: false, reason: mindTally.failure };
  // The mind is named among the stores first, as its part comes before the store's own.
  if (mind) {
    stores.unshift(
      mindPart.reached
        ? { store: 'cognitive memory', reached: true, deleted: mindPart.deleted }
        : { store: 'cognitive memory', reached: false, reason: mindPart.reason },
    );
  }
  const storePart: DeletionPart =
    missed.length === 0 ? { part: 'store', reached: true, deleted: ran.rows } : { part: 'store', reached: false, reason: missed.join('; ') };
  const sessionsPart: DeletionPart = { part: 'sessions', ...sessions };
  const parts = [tombstonePart, mindPart, storePart, sessionsPart];
  const after = await options.afterParts?.();
  if (after) stores.push(...after.stores);

  const complete = pendingAtDeadline === 0 && parts.every((part) => part.reached) && !after?.incomplete;
  const completedAt = new Date().toISOString();
  memoryLog.info('memory.forget_done', {
    stores: stores.filter((entry) => entry.reached).length,
    unreached: stores.filter((entry) => !entry.reached).length,
    pages: pages.deleted,
    pagesFailed: pages.failed.length,
    drained,
    pendingAtDeadline,
    complete: complete ? 'yes' : 'no',
  });
  if (!complete) {
    const state = (part: DeletionPart) => (part.reached ? 'reached' : 'missed');
    memoryLog.warn('memory.forget_incomplete', {
      tombstone: state(tombstonePart),
      mind: state(mindPart),
      store: state(storePart),
      sessions: state(sessionsPart),
      pendingAtDeadline,
      pagesFailed: pages.failed.length,
    });
  }
  return {
    tombstone,
    stores,
    pages,
    drained,
    pendingAtDeadline,
    complete,
    completedAt,
    agentId,
    libraryVersion: await agentosVersion(),
    parts,
    recipients: [...(options.recipients ?? [])],
  };
}

export interface ReapplyTombstonesOptions
  extends Pick<ForgetUserMemoryOptions, 'memory' | 'ledger' | 'wiki' | 'agentId' | 'legacyUnattributed'> {
  /**
   * The per-subject parts of one deletion: the subject's drain and chain, what the caller reached itself, what open
   * sessions hold of the subject, who receives a person's text, and the mind the deletion runs through.
   */
  forSubject?: (
    subject: SuppressionSubject,
  ) => Promise<
    Pick<ForgetUserMemoryOptions, 'drain' | 'onChain' | 'extraStores' | 'alsoIncomplete' | 'legacy' | 'sessions' | 'recipients' | 'mind' | 'afterParts' | 'relationshipActive'>
  >;
  /** A passed GMI store whose forgotten users and marked traces are reached again. @internal */
  legacyGmiStore?: LegacyGmiStore;
  /** Reads named users in the active learning store. Returns undefined if it cannot enumerate users. @internal */
  listLearningUsers?: () => Promise<readonly string[] | undefined>;
  /** Reads named users in an external custom non-Brain relationship store for tombstone replay. @internal */
  listRelationshipUsers?: () => Promise<readonly string[]>;
  /**
   * The users and sessions the caller holds live state for in this process: the subjects of its open sessions that no
   * deletion has emptied. Each one the ledger holds forgotten is deleted again as a subject the stores hold rows of is,
   * with its `forSubject` parts, even when another process's deletion has already erased every row of theirs: so what
   * those open sessions keep of the subject goes at this re-application. Unset: none.
   */
  live?: () => Iterable<SuppressionSubject>;
  /**
   * Runs the work on one conversation key in that subject's turn, after its writes and compiles: the deleted traces a
   * restore brought back under the key, and the corrections filed again under it. Unset: at once.
   */
  onKey?: <T>(scopeId: string, work: () => Promise<T>) => Promise<T>;
  /**
   * How many days a key's traces are kept (none: until deletion). A kept correction stored longer ago than that is not
   * filed again and goes from the ledger's copy. Unset: no period ends a kept correction.
   */
  retentionDaysOf?: (scopeId: string, kind: 'user' | 'session') => number | undefined;
  /** The clock, in Unix ms. Default `Date.now`. */
  now?: () => number;
  /**
   * The mind or archive of a souled agent. Each trace the ledger records as deleted goes through it before the
   * store's own delete, and leaves the working memory of any sessions open for that key (`sessionsOf`).
   *
   * @internal
   */
  mind?: Pick<SoulMind, 'deleteTraces' | 'evictTraces'>;
  /** The sessions open for one conversation key's subject, whose working memory `mind` drops the traces from. Unset: none. */
  sessionsOf?: (scopeId: string) => Iterable<AgentSession>;
  /**
   * Called with a conversation key just before the traces a restore brought back under it are deleted again, and once
   * more when that has settled, as a correction's own deletion is announced: a running turn of that subject that
   * recalled one of them does not file a reply restating it. Unset: nothing is called.
   */
  changing?: (scopeId: string) => void;
}

/**
 * The entries of a deletion report that name rows of its subject in the store's Brains: one not reached leaves rows of
 * the subject there. The full-text index, the vector index and the write-ahead log, the archive, a store of the
 * caller's own, the learning store, a passed GMI store, older memory nobody attributed and a table family the store's
 * role may not read name no such row.
 */
const SUBJECT_ROW_STORES: ReadonlySet<string> = new Set([
  'conversation memory',
  'traces that name the user under other scopes',
  'learner and session scopes',
  'legacy memory attributed to the user',
  'cognitive memory',
  'relationship store',
]);

/**
 * Whether a deletion report leaves rows of its subject in the store's Brains: an entry naming such rows not reached
 * ({@link SUBJECT_ROW_STORES}), or a page not deleted. A souled agent's open refuses a store whose re-application of
 * the tombstones gives one.
 *
 * @internal
 */
export function leavesSubjectRows(report: Pick<ForgetMemoryReport, 'stores' | 'pages'>): boolean {
  return report.pages.failed.length > 0 || report.stores.some((entry) => !entry.reached && SUBJECT_ROW_STORES.has(entry.store));
}

/** Per-subject replay reports, with optional diagnostics for a learning store scan that could not finish. */
export type TombstoneReplayResult = ForgetMemoryReport[] & {
  /** A scan is unavailable when the store has no enumeration, and failed when the store could not be opened or read. */
  diagnostics?: { learningStoreScan: 'unavailable' | 'failed' };
};

/** What the re-application did with the traces the ledger records as deleted. */
interface DeletedTracesReapplied {
  /** The rows deleted again. */
  traces: number;
  /**
   * The rows still stored because a page built from one, or the delete, failed, and the ids a page left in the store
   * lists of traces already gone: the next re-application tries again.
   */
  missed: number;
  /** The rows of forgotten people, left to their own deletion, which takes the documents the rows name as well. */
  left: number;
}

/**
 * Deletes again each trace the ledger records as deleted ({@link ForgottenLedger.markTracesDeleted}) that the store
 * still holds, live or soft-deleted, as after a restore from a backup taken before a correction or a single deletion,
 * through a souled agent's mind first when there is one (`mind`).
 * Under a conversation key, each page built from one goes first and is named for the next compile to build again from
 * the traces of it that are left, as in a correction; a key whose page cannot be deleted keeps its traces, so the next
 * re-application finds the page by them. A page under any key that lists a recorded trace, as one under another
 * person's key or one a compile wrote from the trace after it was deleted, is found by the ids it lists
 * ({@link Memory.pagesCitingTraces}) and goes the same way, so a page whose delete failed once is found again by the
 * next re-application.
 */
/**
 * Deletes again, in `memory`, the traces the ledger records as deleted that it holds, with each page built from one,
 * under the ledger's barrier held alone: the step a re-application runs on the agent's own store, for another Brain on
 * its adapter. `missed` counts the traces left, a vector index or log step that failed, and a log checkpoint another
 * connection held, and not the rows of a forgotten person, whose erase in that Brain comes after this step. @internal
 */
export async function reapplyDeletedTracesIn(input: {
  memory: Memory;
  ledger: ForgottenLedger;
  wiki: { storeFor(scopeId: string): SubjectPages };
  mind?: ReapplyTombstonesOptions['mind'];
}): Promise<{ traces: number; missed: number }> {
  const later: Array<() => Promise<void>> = [];
  const done = await input.ledger.exclusively(() =>
    reapplyDeletedTraces({ memory: input.memory, wiki: input.wiki, ...(input.mind ? { mind: input.mind } : {}) }, input.ledger, later),
  );
  await runOnceReleased(input.ledger, later);
  let missed = done.missed;
  // The vector index rewrite and the log checkpoint those deletes left owed, once the barrier is released. A log another
  // connection held keeps the erased pages until a later checkpoint: that is not done either.
  try {
    const { log } = await input.memory.finishErasure();
    if (log === 'busy') missed += 1;
  } catch (error) {
    memoryLog.warn('memory.erasure_unfinished', errorFields(error));
    missed += 1;
  }
  return { traces: done.traces, missed };
}

async function reapplyDeletedTraces(
  options: Pick<ReapplyTombstonesOptions, 'memory' | 'wiki' | 'onKey' | 'changing' | 'mind' | 'sessionsOf'>,
  ledger: ForgottenLedger,
  later: Array<() => Promise<void>>,
): Promise<DeletedTracesReapplied> {
  const { memory, mind } = options;
  const done: DeletedTracesReapplied = { traces: 0, missed: 0, left: 0 };
  const marked = await ledger.deletedTraceIds();
  if (marked.length === 0) return done;
  const byKey = new Map<string, string[]>();
  const elsewhere: string[] = [];
  const stored = await memory.storedTracesAmong(marked);
  for (const row of stored) {
    if (row.scope === CONVERSATION_SCOPE && row.scopeId !== '') byKey.set(row.scopeId, [...(byKey.get(row.scopeId) ?? []), row.id]);
    else elsewhere.push(row.id);
  }
  /** Deletes the traces again; whether they went. */
  const remove = async (ids: readonly string[], documentChunks?: 'delete'): Promise<boolean> => {
    try {
      done.traces += await deleteTracesForGood({ memory, mind, ids, documentChunks });
      return true;
    } catch (error) {
      done.traces += (error as { deleted: number }).deleted;
      // The rows it left; all of them when they cannot be read.
      done.missed += await memory.storedTracesAmong(ids).then((left) => left.length, () => ids.length);
      return false;
    }
  };
  // A holder of a PostgreSQL store's write barrier runs each key's work at once: a write or a compile that holds the
  // key's turn is waiting for the barrier. A compile of the key that read a trace before it went writes its page once
  // the barrier is released: that page is deleted then (`later`).
  const alone = ledger.heldBarrier() === 'exclusive';
  /** The pages a key's own pass below reached, deleted or not, by key and id: the pass across keys leaves them. */
  const reached = new Set<string>();
  for (const [key, ids] of byKey) {
    // The rows stay for the person's own deletion to find them.
    const owner = parseConversationScopeKey(key)?.subject;
    if (owner && owner.kind !== 'operator' && (await ledger.isForgotten(owner))) {
      done.left += ids.length;
      continue;
    }
    const gone = new Set(ids);
    /** Deletes each page of the key built from one of the traces, after naming its other sources for the next compile. */
    const removePages = () => deletePagesBuiltFrom({
      memory, store: options.wiki.storeFor(key), scopeId: key, gone,
      onPage: (page) => { reached.add(`${key}\u0000${page.id}`); },
    });
    const work = async (): Promise<void> => {
      options.changing?.(key);
      try {
        try {
          await removePages();
        } catch {
          done.missed += ids.length;
          return;
        }
        // As in a correction: a slot of an open session holds a trace's id and no words, and goes once the trace has.
        if ((await remove(ids)) && mind) await mind.evictTraces(ids, options.sessionsOf?.(key) ?? []);
      } finally {
        options.changing?.(key);
      }
    };
    await (options.onKey && !alone ? options.onKey(key, work) : work());
    if (alone) {
      later.push(async () => {
        try {
          await memory.waitForScopeChanges(key);
          await removePages();
        } catch (error) {
          // A page a compile wrote from the traces may be left: counted with the traces missed, and said in one line.
          done.missed += ids.length;
          memoryLog.warn('memory.erasure_unfinished', errorFields(error));
        }
      });
    }
  }
  // A learner's own scopes: the person's deletion that recorded these takes the documents they were filed from too.
  if (elsewhere.length > 0) await remove(elsewhere, 'delete');

  // Pages under any key that list a recorded trace: one under another key than the trace's, which the key's own pass
  // does not read, and one a compile that read the trace before it went wrote afterwards, whose delete failed or ran
  // in no process that is still alive. Found by the ids they list, whether or not the store held the trace when this
  // began; a page whose delete fails is found by them again at the next re-application, since the ids stay recorded.
  const listed = new Set(marked);
  {
    let citing: Awaited<ReturnType<Memory['pagesCitingTraces']>> = [];
    try {
      citing = (await memory.pagesCitingTraces([...listed])).filter((page) => !reached.has(`${page.scopeId}\u0000${page.pageId}`));
    } catch (error) {
      done.missed += listed.size;
      memoryLog.warn('memory.erasure_unfinished', errorFields(error));
    }
    for (const page of citing) {
      const work = async (): Promise<void> => {
        options.changing?.(page.scopeId);
        try {
          await deletePagesBuiltFrom({
            memory, scopeId: page.scopeId, gone: listed,
            pages: [{ id: page.pageId, sources: page.sources }],
            store: { deletePage: (id, only) => options.wiki.storeFor(page.scopeId).deletePage(id, only) },
            onFailure: ({ sources }, error) => {
              done.missed += sources.filter((id) => listed.has(id)).length;
              memoryLog.warn('memory.erasure_unfinished', errorFields(error));
            },
          });
        } finally {
          options.changing?.(page.scopeId);
        }
      };
      await (options.onKey && !alone ? options.onKey(page.scopeId, work) : work());
    }
  }
  return done;
}

/** The schema of the forgotten-user ledger's table, which the store's write barrier serves. */
const LEDGER_SCHEMA = `SELECT COALESCE(
  (SELECT n.nspname FROM pg_catalog.pg_class AS c JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
    WHERE c.oid = to_regclass('agentos_learning_forgotten')),
  current_schema()) AS schema`;

/**
 * A `stores` entry, not reached, for each Brain table family of the ledger's schema the store's role may not read,
 * other than the store's own: read on the holder of the store's write barrier, which the caller holds alone. None on a
 * store with no barrier (any store but PostgreSQL), and none when the caller holds the barrier shared or not at all. A
 * failed read of the catalog is one entry not reached.
 */
async function unreadableFamilies(ledger: ForgottenLedger, memory: Memory): Promise<ForgetMemoryReport['stores']> {
  const store = ledger.barrierStore;
  if (store === undefined || ledger.heldBarrier() !== 'exclusive') return [];
  try {
    const schema = (await store.get<{ schema: string | null }>(LEDGER_SCHEMA))?.schema;
    if (typeof schema !== 'string' || schema === '') return [];
    return (await findPostgresBrainFamilies(store, schema, memory.tablePrefix.toLowerCase()))
      .filter(({ readable }) => !readable)
      .map(({ prefix }) => ({
        store: prefix === '' ? 'Brain tables with no prefix' : `Brain tables "${prefix}"`,
        reached: false as const,
        reason: "the store's role may not read every table of this family, so what it holds of the subject is neither read nor deleted",
      }));
  } catch (error) {
    return [{ store: 'Brain table families', reached: false, reason: messageOf(error) }];
  }
}

/**
 * Runs what waits for work of this process that can itself be waiting for the store's write barrier: a compile that
 * read a deleted trace before it went, and the page it writes. When the caller's work holds no barrier, the tasks run
 * here, one after another. When it still holds one (it called this inside a holder of its own, which the deletion's
 * holder joined), they run once that holder's transaction has ended, and this returns at once: run here, a task would
 * wait for a compile that waits for the barrier the caller keeps. Each task catches and logs its own failure.
 */
async function runOnceReleased(ledger: ForgottenLedger, tasks: ReadonlyArray<() => Promise<void>>): Promise<void> {
  if (tasks.length === 0) return;
  const run = async (): Promise<void> => {
    for (const task of tasks) await task();
  };
  const store = ledger.barrierStore;
  if (store !== undefined && ledger.heldBarrier() !== undefined) {
    const deferred = onBarrierEnd(store, () => {
      run().catch((error: unknown) => {
        memoryLog.warn('memory.erasure_unfinished', errorFields(error));
      });
    });
    if (deferred) return;
  }
  await run();
}

/** Whether a stored tags column holds a tag. */
function holdsTag(tags: string, tag: string): boolean {
  try {
    const parsed: unknown = JSON.parse(tags);
    return Array.isArray(parsed) && parsed.includes(tag);
  } catch {
    return false;
  }
}

/**
 * The text of each correction the ledger's copy keeps for the agent that {@link refileKeptCorrections} would file again,
 * read before a re-application takes the store's write barrier, so their vectors are worked out outside it: a kept row
 * whose trace the store does not hold, that the ledger does not record as deleted, that is within its key's retention
 * period, and whose subject the ledger answers clear for. A forgotten subject's text, or one past its retention, goes to
 * no model. The re-application checks each row again under the barrier. A read that fails answers none, and a filing
 * then embeds its own text.
 */
async function unfiledCorrectionTexts(
  options: Pick<ReapplyTombstonesOptions, 'memory' | 'agentId' | 'retentionDaysOf' | 'now'>,
  ledger: ForgottenLedger,
): Promise<string[]> {
  try {
    const now = (options.now ?? Date.now)();
    const kept = (await ledger.keptCorrections()).filter((row) => parseConversationScopeKey(row.scopeId)?.agentId === options.agentId);
    if (kept.length === 0) return [];
    const ids = kept.map((row) => row.traceId);
    const held = new Set((await options.memory.storedTracesAmong(ids)).map((row) => row.id));
    const marked = new Set(await ledger.deletedTraceIds(ids));
    /** Whether the ledger answers clear for the subject of a key, read once a key. */
    const clear = new Map<string, boolean>();
    const texts: string[] = [];
    for (const row of kept) {
      if (held.has(row.traceId) || marked.has(row.traceId)) continue;
      const owner = parseConversationScopeKey(row.scopeId)!.subject;
      if (owner.kind === 'operator') continue;
      const days = options.retentionDaysOf?.(row.scopeId, owner.kind);
      if (days !== undefined && row.createdAt < now - days * RETENTION_DAY_MS) continue;
      let ok = clear.get(row.scopeId);
      if (ok === undefined) {
        ok = (await ledger.suppressionOf(owner as SuppressionSubject)) === 'clear';
        clear.set(row.scopeId, ok);
      }
      if (ok) texts.push(row.text);
    }
    return texts;
  } catch {
    return [];
  }
}

/**
 * Files again each correction the ledger's copy keeps ({@link ForgottenLedger.keepCorrection}) that the store lacks,
 * as after a restore from a backup taken before the correction: under its id, key and time, tagged `correction`, as
 * a trace of the soul's own memory, and named for the next compile to read by id. Where the store holds the same
 * words under the key with another id, that trace is the correction and the kept row names it from then on, and the
 * id the correction had is recorded as deleted; where it holds the kept trace without its `correction` tag, the tag
 * is put back and the trace is named for the next compile. A kept row whose subject is forgotten, whose
 * trace the ledger records as deleted, or that is older than its key's retention period goes from the copy instead.
 * Another agent's kept rows are left to that agent. A kept row whose id the store holds under another key is left
 * kept and counted as not filed: the trace under that id is someone else's, and is neither tagged nor named.
 *
 * A kept row the store refuses to file again (a write or an embedding that fails) stays kept, is counted, and is tried
 * again at the next re-application: an open does not fail on it. Each filing is read against the tombstones before and
 * after it lands, as a turn's write is: one that lands after its person was forgotten is taken back, and its kept row
 * goes.
 *
 * @returns How many corrections were filed again, and how many could not be.
 */
async function refileKeptCorrections(
  options: Pick<ReapplyTombstonesOptions, 'memory' | 'agentId' | 'onKey' | 'retentionDaysOf' | 'now'>,
  ledger: ForgottenLedger,
): Promise<{ refiled: number; missed: number }> {
  const { memory, agentId } = options;
  const now = options.now ?? Date.now;
  const kept = await ledger.keptCorrections();
  if (kept.length === 0) return { refiled: 0, missed: 0 };
  const byKey = new Map<string, typeof kept>();
  const drop: string[] = [];
  for (const row of kept) {
    const owner = parseConversationScopeKey(row.scopeId);
    if (owner === undefined || owner.subject.kind === 'operator') {
      drop.push(row.traceId);
      continue;
    }
    if (owner.agentId !== agentId) continue;
    byKey.set(row.scopeId, [...(byKey.get(row.scopeId) ?? []), row]);
  }
  let refiled = 0;
  let missed = 0;
  for (const [key, rows] of byKey) {
    const subject = parseConversationScopeKey(key)!.subject as SuppressionSubject;
    const work = async (): Promise<void> => {
      // Read again in the subject's turn: a correction or a deletion that ran before it changed what is kept.
      const still = new Set((await ledger.correctionsOf(key)).map((row) => row.traceId));
      const live = rows.filter((row) => still.has(row.traceId));
      if (live.length === 0) return;
      if (await ledger.isForgotten(subject)) {
        drop.push(...live.map((row) => row.traceId));
        return;
      }
      const marked = new Set(await ledger.deletedTraceIds(live.map((row) => row.traceId)));
      const days = options.retentionDaysOf?.(key, subject.kind);
      const present = new Map((await memory.storedTracesAmong(live.map((row) => row.traceId))).map((row) => [row.id, row]));
      for (const row of live) {
        if (marked.has(row.traceId) || (days !== undefined && row.createdAt < now() - days * RETENTION_DAY_MS)) {
          drop.push(row.traceId);
          continue;
        }
        const there = present.get(row.traceId);
        try {
          if (there && (there.scope !== CONVERSATION_SCOPE || there.scopeId !== key)) {
            // The id is held under another key: that trace is not this person's correction. It is left as it is, and
            // the kept row stays kept and is counted, since no trace of that id can be filed beside it.
            missed += 1;
            continue;
          }
          if (there) {
            // The store holds it; a restore from before the trace was marked a correction took the tag. As the
            // correction did, it is named for the next compile to read by id: the restored watermark can be past it.
            if (!there.deleted) {
              const snapshot = await memory.readTrace(row.traceId);
              if (snapshot && !holdsTag(snapshot.tags, 'correction')) {
                // Named before the tag goes back: a note that fails leaves the tag off, so the next re-application
                // finds the trace again and tries both.
                await memory.addRebuildSources(key, [row.traceId]);
                await memory.markCorrection(row.traceId, []);
              }
            }
            continue;
          }
          // The next compile reads it by id: its time can be below the compile's watermark. Named before the trace is
          // filed, so a note that fails leaves the correction unfiled and the next re-application tries both again.
          await memory.addRebuildSources(key, [row.traceId]);
          // Checked against the tombstones again once it lands: a deletion of the person that stopped waiting for
          // this filing at its deadline does not find it, so a filing that lands after the tombstone is taken back.
          let landed = false;
          const filed = await guardedWrite(
            ledger,
            subject,
            async () => {
              const stored = await memory.remember(row.text, {
                type: 'episodic',
                scope: CONVERSATION_SCOPE,
                scopeId: key,
                id: row.traceId,
                createdAt: row.createdAt,
                tags: ['correction'],
                metadata: { subject: { kind: subject.kind, id: subject.id }, ...(subject.kind === 'user' ? { turnUserId: subject.id } : {}) },
              });
              landed = true;
              return stored;
            },
            async (trace) => {
              // Only a trace this filing made is taken back: words the key already held under another id stay, so a
              // tombstone read that fails loses none of them.
              if (trace.id === row.traceId) await memory.deleteTraces([trace.id]);
            },
          );
          if (filed.status === 'refused') {
            // The person is forgotten: nothing of the filing stays, nor the registry row it made again after their
            // deletion had run, and the kept row goes.
            if (landed) await memory.deleteScope(CONVERSATION_SCOPE, key).catch(() => undefined);
            drop.push(row.traceId);
            continue;
          }
          const trace = filed.result;
          if (trace.id === row.traceId) {
            refiled += 1;
            continue;
          }
          // The store held the words under another id: that trace is the one the next compile reads.
          await memory.addRebuildSources(key, [trace.id]);
          // The store holds the same words under another id: that trace is the correction, and the kept row names it.
          // The id the correction had is recorded as deleted in the same write to the copy, which drops its kept row: a
          // later restore that brings that trace back deletes it again, so deleting the trace that now holds the words
          // leaves no copy of them behind.
          await memory.markCorrection(trace.id, []);
          await ledger.markTracesDeleted([row.traceId], {
            keep: { traceId: trace.id, scopeId: key, text: row.text, createdAt: Number(trace.createdAt) },
          });
        } catch {
          // Kept for the next re-application, which tries it again.
          missed += 1;
        }
      }
    };
    // A holder of a PostgreSQL store's write barrier runs the key's work at once: see reapplyDeletedTraces.
    await (options.onKey && ledger.heldBarrier() !== 'exclusive' ? options.onKey(key, work) : work());
  }
  if (drop.length > 0) await ledger.dropCorrections(drop);
  return { refiled, missed };
}

/**
 * Brings the store's ledger up to date from its copy, then runs the deletion again, with no second tombstone, for
 * every forgotten subject the soul, passed GMI or learning store still holds. This covers restores from before a
 * deletion, interrupted deletions, and writes from another process after a tombstone. It deletes nothing of a subject
 * the ledger does not hold, and never touches memory from before per-user scope that nobody attributed.
 *
 * Then each trace the ledger records as deleted by a correction or a single deletion, which the store holds again, is
 * deleted again with each page built from it, and each correction the ledger's copy keeps, which the store lacks, is
 * filed again under its id, key and time; a kept correction of a forgotten subject, of a trace recorded as deleted or
 * past its key's retention period goes from the copy instead.
 *
 * Then it runs what earlier deletes left owed in the store's files ({@link Memory.finishErasure}): a vector index
 * rewrite or a log checkpoint a deletion could not finish, which no held subject would lead it back to; a failure
 * there writes one `memory.erasure_unfinished` line and stays owed.
 *
 * One `memory.tombstone_reapplied` line is logged when a subject was re-applied, a tombstone came back from the copy,
 * a recorded trace or kept correction needed a retry, or the learning store scan could not finish.
 *
 * @returns One report per subject re-applied, with replay diagnostics if the learning store could not be scanned.
 * @throws Error when the store has no forgotten-user ledger.
 * @throws What the ledger throws when its copy cannot be read: nothing is deleted.
 */
export async function reapplyTombstones(options: ReapplyTombstonesOptions): Promise<TombstoneReplayResult> {
  const { memory, agentId, forSubject, legacyGmiStore, listLearningUsers } = options;
  const ledger = options.ledger ?? memory.forgotten;
  if (!ledger) throw new Error('reapplyTombstones: the store has no forgotten-user ledger');
  const reports: TombstoneReplayResult = [];
  let legacyFailures = 0;
  // On a PostgreSQL store each part below that reads or changes rows holds the store's write barrier exclusively, in one
  // transaction on one connection: the ledger is brought up to date and the forgotten subjects are listed in one, each
  // subject's deletion runs in its own, and the traces and corrections a restore brought back are handled in a third.
  const { added, again } = await ledger.exclusively(async () => {
    const reconciled = await ledger.reconcile();
    /** The forgotten subjects the stores still hold rows of. */
    const forgotten: SuppressionSubject[] = [];
    // A store that has forgotten nobody holds nothing to delete again, and its rows are not listed.
    if ((await ledger.size()) > 0) {
      const held = await memory.listHeldSubjects();
      // The users and sessions a learner's and a session's own scope ids are filed for, in the namespaces the ledger
      // reads: a learner's turn files under no conversation key, and its learning rows, the other index of them, may
      // be gone or held in another store.
      const filed = await subjectsOfLearnerScopes(memory, ledger.namespaces, agentId);
      const listed = new Set(held.map((subject) => `${subject.kind}\u0000${subject.id}`));
      for (const subject of filed.subjects) {
        const key = `${subject.kind}\u0000${subject.id}`;
        if (listed.has(key)) continue;
        listed.add(key);
        held.push(subject);
      }
      if (filed.unreadable > 0) {
        memoryLog.warn('memory.deletion_step_skipped', { step: 'store', code: 'SCOPE_ID_UNREADABLE', count: filed.unreadable });
      }
      const users = new Set(held.filter(({ kind }) => kind === 'user').map(({ id }) => id));
      const addUsers = (ids: readonly string[]): void => {
        for (const id of ids) {
          if (users.has(id)) continue;
          users.add(id);
          held.push({ kind: 'user', id });
        }
      };
      if (legacyGmiStore) {
        try {
          addUsers(await listNamedMemoryUsers(legacyGmiStore.brain, legacyGmiStore.namespace));
        } catch (error) {
          memoryLog.warn('memory.erasure_unfinished', errorFields(error));
          legacyFailures += 1;
        }
      }
      if (listLearningUsers) {
        try {
          const ids = await listLearningUsers();
          if (ids === undefined) reports.diagnostics = { learningStoreScan: 'unavailable' };
          else addUsers(ids);
        } catch (error) {
          reports.diagnostics = { learningStoreScan: 'failed' };
          memoryLog.warn('memory.erasure_unfinished', errorFields(error));
        }
      }
      if (options.listRelationshipUsers) {
        try {
          addUsers(await options.listRelationshipUsers());
        } catch (error) {
          memoryLog.warn('memory.erasure_unfinished', errorFields(error));
          throw error;
        }
      }
      // The subjects this process holds open sessions of, whether or not the stores still hold rows of theirs.
      for (const subject of options.live?.() ?? []) {
        if (subject.kind !== 'user' && subject.kind !== 'session') continue;
        if (held.some((other) => other.kind === subject.kind && other.id === subject.id)) continue;
        held.push({ kind: subject.kind, id: subject.id });
      }
      for (const subject of held) {
        try {
          conversationScopeKey(agentId, subject);
        } catch {
          // An id no conversation key can be built from was never filed under one.
          continue;
        }
        if (await ledger.isForgotten(subject)) forgotten.push(subject);
      }
    }
    return { added: reconciled.added, again: forgotten };
  });
  for (const subject of again) {
    reports.push(
      await forgetUserMemory({
        memory,
        ledger,
        wiki: options.wiki,
        agentId,
        ...(options.legacyUnattributed ? { legacyUnattributed: options.legacyUnattributed } : {}),
        ...((await forSubject?.(subject)) ?? {}),
        subject,
        writeTombstone: false,
      }),
    );
  }
  // What a correction or a single deletion recorded: its deleted traces, and the correction's text. A kept correction
  // the store lacks is filed again below while the barrier is held exclusively: its vector is worked out first.
  const afterRelease: Array<() => Promise<void>> = [];
  const unfiled = memory.embeds ? await unfiledCorrectionTexts(options, ledger) : [];
  const { traces, corrections } = await memory.withPreparedEmbeddings(unfiled, () =>
    ledger.exclusively(async () => ({
      traces: await reapplyDeletedTraces(options, ledger, afterRelease),
      corrections: await refileKeptCorrections(options, ledger),
    })),
  );
  await runOnceReleased(ledger, afterRelease);
  // Each person's own deletion ran above: what it left of their rows is missed.
  traces.missed += traces.left;
  try {
    // A rewrite of the vector index or a checkpoint of the log that a deletion could not finish runs again, though
    // the store may hold nothing more of the subject to find it by.
    await memory.finishErasure();
  } catch (error) {
    memoryLog.warn('memory.erasure_unfinished', errorFields(error));
  }
  if (legacyGmiStore) {
    legacyFailures += reports.filter(({ stores }) => stores.some((entry) => entry.store === LEGACY_GMI_STORE && !entry.reached)).length;
    let held: string[] = [];
    try {
      const marked = await ledger.deletedTraceIds();
      held = (await readStoredTraceRefs(legacyGmiStore.brain, marked)).map(({ id }) => id);
      if (held.length > 0) traces.traces += (await legacyGmiStore.deleteTraces(held)).deleted;
    } catch (error) {
      memoryLog.warn('memory.erasure_unfinished', errorFields(error));
      traces.missed += held.length;
      legacyFailures += 1;
    }
  }
  if (reports.length > 0 || added.length > 0 || traces.traces > 0 || traces.missed > 0 ||
      corrections.refiled > 0 || corrections.missed > 0 || legacyFailures > 0 || reports.diagnostics) {
    memoryLog.info('memory.tombstone_reapplied', {
      subjects: reports.length,
      reconciled: added.length,
      traces: traces.traces,
      tracesMissed: traces.missed,
      correctionsRefiled: corrections.refiled,
      correctionsMissed: corrections.missed,
      ...(legacyGmiStore ? { legacyFailures } : {}),
      ...reports.diagnostics,
    });
  }
  return reports;
}
