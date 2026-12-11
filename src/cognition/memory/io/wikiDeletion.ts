/**
 * @module memory/io/wikiDeletion
 *
 * A souled agent's deletion of a person, and its re-application of the tombstones, across every Brain the store's
 * adapter holds. The forgotten-user ledger is database-wide: a tombstone refuses the subject in every Brain on the
 * adapter, another agent's and this agent's old ones included. So the deletion erases the subject from each of them,
 * not only from the agent's own Brain, and its report names each Brain by its id.
 *
 * A Brain the agent did not open is erased through an erasure view (`Brain.erasureView`, `Memory.erasureView`): the
 * same deletion the agent's own store runs (`forgetUserMemory`), with the tombstone the call already wrote, and no DDL,
 * migration or seeding of that Brain. A cognitive memory open over that Brain in this process (listed by
 * `liveMemoryManagers`, found by the Brain's coordination token) deletes through itself first, so what it keeps in
 * process memory of the person goes with the rows; with none open, the archived original of each trace goes by its id,
 * as it does for the agent's own Brain.
 *
 * @internal
 */
import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { createSoulMind } from '../../../api/runtime/soulStore.js';
import { UserWikiStore } from '../../substrate/memory/wiki/UserWikiStore.js';
import { messageOf } from '../../../api/runtime/memoryObserveFailures.js';
import { memoryLog } from '../log.js';
import { SqlStorageMemoryArchive } from '../archive/SqlStorageMemoryArchive.js';
import { Brain } from '../retrieval/store/Brain.js';
import { brainTableNames, findBrainOwnershipTables, findPostgresBrainFamilies, hasBrainMarker } from '../retrieval/store/brain-tables.js';
import { isMissingTableError } from '../retrieval/store/missingTable.js';
import { CONVERSATION_SCOPE, conversationScopeKey, parseConversationScopeKey } from '../retrieval/store/conversationScopeKey.js';
import type { ForgottenLedger, SuppressionSubject } from '../suppression/ForgottenLedger.js';
import { brainOf } from './facade/handedBrain.js';
import { Memory } from './facade/Memory.js';
import { forgetUserMemory, reapplyDeletedTracesIn, subjectsOfLearnerScopes, type ForgetMemoryReport } from './forgetUserMemory.js';

export { leavesSubjectRows } from './forgetUserMemory.js';

/**
 * The reports of a re-application in the other Brains on an adapter ({@link reapplyInOtherBrains}), and how many of
 * its steps could not establish that a Brain holds no row of a forgotten subject: the listing of the Brains, a Brain
 * whose view or rows could not be read, and a forgotten subject whose erase there threw.
 */
export type OtherBrainsReplay = ForgetMemoryReport[] & { unsettled?: number };
import { liveMemoryManagersOn } from './liveMemoryManagers.js';

/** One Brain on an adapter: its table family's prefix and its id, and whether its family keeps an archive table. */
export interface AdapterBrain {
  prefix: string;
  brainId: string;
  archive: boolean;
}

/** The schema the ledger's table resolves to on a PostgreSQL store. */
const LEDGER_SCHEMA = "SELECT n.nspname AS schema FROM pg_catalog.pg_class AS c JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace WHERE c.oid = to_regclass('agentos_learning_forgotten')";

/** The schema an unqualified table name resolves to on the connection's search path; none for no such table. */
const RESOLVED_SCHEMA = 'SELECT n.nspname AS schema FROM pg_catalog.pg_class AS c JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace WHERE c.oid = to_regclass(?)';

/** The Brain tables whose rows name their Brain, the full-text table aside. */
const ROW_TABLES = (prefix: string): string[] =>
  Object.entries(brainTableNames(prefix))
    .filter(([table]) => table !== 'memory_traces_fts')
    .map(([, name]) => name);

/**
 * Every Brain id the adapter's Brain tables hold, other than `own`: the distinct `brain_id` of every table of every
 * Brain table family found, so a Brain that holds only orphan pages or scope rows is found too. On SQLite the families
 * are those of the database's `main` schema; on PostgreSQL those of the ledger table's schema whose every table the
 * role may read (one it may not read is named by the deletion's own report). A PostgreSQL family whose tables the
 * connection's search path resolves to another schema is returned in `unresolved`: an erase by its unqualified names
 * would reach that schema's rows. Sorted by prefix, then id.
 *
 * Run it where the deletion runs: on PostgreSQL inside the holder of the store's write barrier, so the catalog and the
 * rows are read on its transaction.
 *
 * @internal
 */
export async function listAdapterBrainIds(
  adapter: StorageAdapter,
  own: { prefix: string; brainId: string },
): Promise<{ brains: AdapterBrain[]; unresolved: string[] }> {
  const postgres = String(adapter.kind).includes('postgres');
  let schema: string | undefined;
  let prefixes: string[];
  if (postgres) {
    const found = (await adapter.get<{ schema: string | null }>(LEDGER_SCHEMA))?.schema;
    if (typeof found !== 'string' || found === '') return { brains: [], unresolved: [] };
    schema = found;
    prefixes = (await findPostgresBrainFamilies(adapter, schema)).filter(({ readable }) => readable).map(({ prefix }) => prefix);
  } else {
    prefixes = [...new Set((await findBrainOwnershipTables(adapter, ['brain_meta', 'memory_traces', 'memory_scopes'])).map(({ prefix }) => prefix))];
  }
  // The tables that exist and have a brain_id column, by their lower-case names: a family may lack a newer table.
  const withBrainId = new Set(
    (
      await adapter.all<{ name: string }>(
        postgres
          ? `SELECT c.relname AS name
               FROM pg_catalog.pg_class AS c
               JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
               JOIN pg_catalog.pg_attribute AS a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
              WHERE n.nspname = ? AND c.relkind IN ('r', 'p') AND a.attname = 'brain_id'`
          : `SELECT lower(m.name) AS name FROM main.sqlite_master AS m JOIN pragma_table_info(m.name, 'main') AS c
              WHERE m.type = 'table' AND lower(c.name) = 'brain_id'`,
        postgres ? [schema!] : [],
      )
    ).map(({ name }) => name),
  );
  const brains: AdapterBrain[] = [];
  const unresolved: string[] = [];
  const ownPrefix = own.prefix.toLowerCase();
  for (const prefix of [...prefixes].sort()) {
    const tables = ROW_TABLES(prefix).filter((table) => withBrainId.has(table));
    if (postgres) {
      let elsewhere = false;
      for (const table of tables) {
        if ((await adapter.get<{ schema: string | null }>(RESOLVED_SCHEMA, [table]))?.schema !== schema) elsewhere = true;
      }
      if (elsewhere) {
        unresolved.push(prefix);
        continue;
      }
    }
    const ids = new Set<string>();
    for (const table of tables) {
      const name = postgres ? `"${schema!.replaceAll('"', '""')}"."${table}"` : table;
      for (const row of await adapter.all<{ brain_id: unknown }>(`SELECT DISTINCT brain_id FROM ${name}`)) {
        if (typeof row.brain_id === 'string' && row.brain_id !== '') ids.add(row.brain_id);
      }
    }
    const names = brainTableNames(prefix);
    const archive = withBrainId.has(names.archived_traces) && withBrainId.has(names.archive_access_log);
    for (const brainId of [...ids].sort()) {
      if (prefix === ownPrefix && brainId === own.brainId) continue;
      brains.push({ prefix, brainId, archive });
    }
  }
  return { brains, unresolved };
}

/** A Brain's name in a report: its id, with its table family when that is not the agent's own. */
function brainEntryName(brain: AdapterBrain, ownPrefix: string): string {
  if (brain.prefix === ownPrefix.toLowerCase()) return `Brain ${brain.brainId}`;
  return brain.prefix === '' ? `Brain ${brain.brainId} in the tables with no prefix` : `Brain ${brain.brainId} in tables "${brain.prefix}"`;
}

/** A family whose tables the search path resolves to another schema, as a report entry not reached. */
function unresolvedEntry(prefix: string): ForgetMemoryReport['stores'][number] {
  return {
    store: prefix === '' ? 'Brain tables with no prefix' : `Brain tables "${prefix}"`,
    reached: false,
    reason: "the connection's search path resolves its tables to another schema, so the deletion reads none of its rows",
  };
}

/**
 * What one Brain's erase needs: its view; a mind over the cognitive memory open over it in this process, which with
 * none open drops each trace's archived original by its id; and each subject's pages, as rows of that Brain.
 */
async function participantOf(own: Memory, brain: AdapterBrain) {
  const ownBrain = brainOf(own);
  const token = await Brain.siblingCoordinationToken(ownBrain, brain.brainId, brain.prefix);
  const viewBrain = Brain.erasureView(ownBrain.adapter, { brainId: brain.brainId, tablePrefix: brain.prefix, coordinationToken: token });
  const view = await Memory.erasureView(viewBrain);
  const archive = brain.archive
    ? {
        originals: new SqlStorageMemoryArchive(viewBrain.adapter, viewBrain.features, brain.brainId, { tablePrefix: brain.prefix }),
        traceIdsOf: (scopeId: string) => view.tracesStoredBefore(CONVERSATION_SCOPE, scopeId, Number.MAX_SAFE_INTEGER),
      }
    : undefined;
  const mind = createSoulMind({ managers: () => liveMemoryManagersOn(token), ...(archive ? { archive } : {}), deadlineMs: 0 });
  const storeFor = (scopeId: string) => new UserWikiStore({ scopeId, pages: view, chunk: () => [] });
  return { view, mind, storeFor };
}

/** The subjects a Brain holds rows of, by every index a re-application reads, in the namespaces the ledger reads. */
async function heldBy(view: Memory, ledger: ForgottenLedger, agentId: string): Promise<SuppressionSubject[]> {
  const held = await view.listHeldSubjects();
  const listed = new Set(held.map((subject) => `${subject.kind}\u0000${subject.id}`));
  for (const subject of (await subjectsOfLearnerScopes(view, ledger.namespaces, agentId)).subjects) {
    const key = `${subject.kind}\u0000${subject.id}`;
    if (listed.has(key)) continue;
    listed.add(key);
    held.push(subject);
  }
  return held;
}

/** Whether a Brain attributes an agent's memory from before per-user scope to `subject`. */
async function attributesLegacyMemoryTo(view: Memory, subject: SuppressionSubject): Promise<boolean> {
  for (const { ownerKey } of await view.legacyOwnerKeys()) {
    const owner = parseConversationScopeKey(ownerKey)?.subject;
    if (owner && owner.kind === subject.kind && owner.id === subject.id) return true;
  }
  return false;
}

/** The SQLite file the store keeps its `main` database in; undefined for PostgreSQL and a database with no file. */
async function databaseFile(own: Memory): Promise<string | undefined> {
  const brain = brainOf(own);
  if (String(brain.adapter.kind).includes('postgres')) return undefined;
  const opened = Brain.filePathOf(brain);
  if (opened !== undefined && opened !== ':memory:') return opened;
  const rows = await brain.adapter.all<{ name: string; file: string | null }>('PRAGMA database_list');
  const file = rows.find((row) => row.name === 'main')?.file;
  return typeof file === 'string' && file !== '' ? file : undefined;
}

/**
 * Removes the vector index files a Brain keeps beside a SQLite store's file, once a deletion erased rows of a person
 * from it: they hold the vectors and ids of the deleted traces, and the Brain's next open builds its index again from
 * the rows. A Brain that keeps its index in the adapter had that copy cleared by the deletion's own rewrite.
 *
 * @throws What the removal threw: the caller reports the Brain as not reached.
 */
async function removeIndexFiles(own: Memory, brain: AdapterBrain): Promise<void> {
  const sqlitePath = await databaseFile(own);
  if (!sqlitePath) return;
  const { removeHnswFiles } = await import('../retrieval/store/HnswSidecar.js');
  removeHnswFiles({ sqlitePath, brainId: brain.brainId, tablePrefix: brain.prefix });
}

/**
 * Whether `memory`'s Brain still names one of `subjects` once their erase is done: by a conversation key its rows or
 * pages are filed under, under any agent's id (a page's chunks and soft-deleted rows included), or by a learner or
 * session scope id read back to it. A delete the database answered without deleting (a trigger that skips the row)
 * leaves the erase's report saying reached; this reads the rows themselves.
 *
 * @internal
 */
export async function stillNames(
  memory: Memory,
  subjects: readonly SuppressionSubject[],
  namespaces: readonly string[],
  agentId: string,
): Promise<boolean> {
  if (subjects.length === 0) return false;
  // The operator's key names no subject: it has no id.
  const named = (subject: { kind: string; id?: string } | undefined): boolean => {
    const kind = subject?.kind;
    const id = subject?.id;
    return id !== undefined && subjects.some((one) => one.kind === kind && one.id === id);
  };
  for (const key of await memory.listConversationKeys()) if (named(parseConversationScopeKey(key)?.subject)) return true;
  for (const subject of (await subjectsOfLearnerScopes(memory, namespaces, agentId)).subjects) if (named(subject)) return true;
  const userIds = subjects.filter((one) => one.kind === 'user').map((one) => one.id);
  if (userIds.length > 0) {
    const brain = brainOf(memory);
    for (const table of [
      brain.tables.agentos_relationships,
      brain.tables.agentos_relationship_events,
    ]) {
      if (!(await hasBrainMarker(brain.adapter, table))) continue;
      for (let i = 0; i < userIds.length; i += 500) {
        const chunk = userIds.slice(i, i + 500);
        const placeholders = chunk.map(() => '?').join(', ');
        try {
          const hit = await brain.get(
            `SELECT 1 FROM ${table} WHERE brain_id = ? AND counterparty_kind = 'user' AND counterparty_id IN (${placeholders}) LIMIT 1`,
            [brain.brainId, ...chunk],
          );
          if (hit) return true;
        } catch (error) {
          if (!isMissingTableError(error)) throw error;
        }
      }
    }
  }
  return false;
}

/**
 * The Brains whose vector index files a removal failed to take after a re-application deleted traces there, by file,
 * table family and id: the next re-application in this process tries again though no deleted trace is left to find
 * them by. A Brain's own next open builds its index again from its rows.
 */
const indexFilesOwed = new Set<string>();

/**
 * Hands a log checkpoint an erasure view still owes to the agent's own facade on the same store: the view is discarded
 * once its Brain is done, and the facade's next {@link Memory.finishErasure} (a re-application, a retention sweep, a
 * correction) makes the checkpoint, so the log does not keep the erased pages.
 */
function keepOwedCheckpoint(own: Memory, view: Memory): void {
  if (view.logCheckpointOwed) own.oweLogCheckpoint();
}

/** One Brain's deletion of a subject, as one entry of the agent's report: reached with the rows it deleted, or why not. */
function entryOf(name: string, report: ForgetMemoryReport): ForgetMemoryReport['stores'][number] {
  const missed = report.parts.find((part) => !part.reached);
  if (missed && !missed.reached) return { store: name, reached: false, reason: missed.reason };
  if (report.pages.failed.length > 0) {
    return { store: name, reached: false, reason: report.pages.failed.length === 1 ? '1 page not deleted' : `${report.pages.failed.length} pages not deleted` };
  }
  const deleted = report.parts.reduce((sum, part) => sum + (part.reached ? part.deleted : 0), 0);
  return { store: name, reached: true, deleted };
}

/** What a Brain's deletion of one subject leaves of the entry: the index files, and older memory it attributes. */
async function finish(
  own: Memory,
  brain: AdapterBrain,
  view: Memory,
  subject: SuppressionSubject,
  entry: ForgetMemoryReport['stores'][number],
): Promise<ForgetMemoryReport['stores'][number]> {
  if (!entry.reached) return entry;
  if (entry.deleted > 0) {
    try {
      await removeIndexFiles(own, brain);
    } catch (error) {
      return { store: entry.store, reached: false, reason: `its vector index files were not removed (${messageOf(error)})` };
    }
  }
  if (await attributesLegacyMemoryTo(view, subject)) {
    return {
      store: entry.store,
      reached: false,
      reason: "it attributes another agent's memory from before per-user scope to the subject, which that agent's own deletion deletes",
    };
  }
  return entry;
}

/**
 * Erases subjects whose tombstones the ledger already holds from every Brain on the adapter of `memory` but its own,
 * each Brain through one erasure view, each subject the Brain holds rows of after another. Writes no tombstone.
 *
 * @returns One `stores` entry for each Brain and subject it holds, named `Brain <id>` (with its table family when it is
 *   not the agent's, and ` (linked session)` for a session), reached with the rows deleted or not reached with why, and
 *   one not reached for each table family the search path resolves elsewhere; the pages the erases deleted and could
 *   not; `incomplete` when any entry was not reached. A listing that failed is one entry, `Brains on the store's
 *   adapter`, not reached.
 * @internal
 */
export async function eraseFromOtherBrains(input: {
  memory: Memory;
  ledger: ForgottenLedger;
  agentId: string;
  subjects: ReadonlyArray<{ subject: SuppressionSubject; tombstone: ForgetMemoryReport['tombstone'] }>;
}): Promise<{ stores: ForgetMemoryReport['stores']; pages: ForgetMemoryReport['pages']; incomplete: boolean }> {
  const { memory, ledger, agentId } = input;
  const own = { prefix: memory.tablePrefix.toLowerCase(), brainId: brainOf(memory).brainId };
  const pages: ForgetMemoryReport['pages'] = { deleted: 0, failed: [] };
  let listing: Awaited<ReturnType<typeof listAdapterBrainIds>>;
  try {
    listing = await ledger.exclusively(() => listAdapterBrainIds(brainOf(memory).adapter, own));
  } catch (error) {
    return { stores: [{ store: "Brains on the store's adapter", reached: false, reason: messageOf(error) }], pages, incomplete: true };
  }
  const stores: ForgetMemoryReport['stores'] = listing.unresolved.map(unresolvedEntry);
  for (const brain of listing.brains) {
    const name = brainEntryName(brain, own.prefix);
    let participant: Awaited<ReturnType<typeof participantOf>>;
    let held: SuppressionSubject[];
    try {
      participant = await participantOf(memory, brain);
      held = await heldBy(participant.view, ledger, agentId);
    } catch (error) {
      stores.push({ store: name, reached: false, reason: messageOf(error) });
      continue;
    }
    for (const { subject, tombstone } of input.subjects) {
      // A Brain that holds nothing of the subject is left as it is: its vector index snapshot is not cleared.
      if (!held.some((other) => other.kind === subject.kind && other.id === subject.id)) continue;
      const label = subject.kind === 'session' ? `${name} (linked session)` : name;
      try {
        const report = await forgetUserMemory({
          memory: participant.view,
          ledger,
          wiki: { storeFor: participant.storeFor },
          subject,
          agentId,
          writtenTombstone: tombstone,
          mind: participant.mind,
          otherFamilies: false,
        });
        pages.deleted += report.pages.deleted;
        pages.failed.push(...report.pages.failed);
        stores.push(await finish(memory, brain, participant.view, subject, entryOf(label, report)));
      } catch (error) {
        stores.push({ store: label, reached: false, reason: messageOf(error) });
      }
    }
    keepOwedCheckpoint(memory, participant.view);
  }
  return { stores, pages, incomplete: stores.some((entry) => !entry.reached) };
}

/**
 * Applies the tombstones again in every Brain on the adapter of `memory` but its own: in each, the traces the ledger
 * records as deleted that the Brain holds go again, with each page built from one; then each subject its rows name
 * (conversation keys, legacy owners, a trace's `turnUserId`, the learner tables, and the learner and session scope ids
 * read back) that the ledger holds forgotten is erased through an erasure view, as {@link eraseFromOtherBrains} erases
 * it. Writes no tombstone, and never throws for one Brain: a Brain or a subject whose erase failed, and a listing that
 * failed, are counted in one `memory.deletion_step_skipped` line and found again by the next re-application.
 *
 * @returns One report per Brain and subject erased again, each naming the Brain as one `stores` entry in front of its
 *   own entries; `unsettled` counts the steps that could not establish that a Brain holds no row of a forgotten
 *   subject (the listing, a Brain whose view or rows could not be read, a subject whose erase threw), unset for none.
 *   A family the search path resolves to another schema is not one, and with no forgotten subject in the ledger (its
 *   deleted-trace markers alone) none is.
 * @internal
 */
export async function reapplyInOtherBrains(input: {
  memory: Memory;
  ledger: ForgottenLedger;
  agentId: string;
}): Promise<OtherBrainsReplay> {
  const { memory, ledger, agentId } = input;
  // Nothing to apply again: no tombstone, and no trace a correction or a single deletion recorded as deleted.
  /** Whether the ledger holds a forgotten subject: with deleted-trace markers alone, no step is unsettled. */
  const holdsSubjects = (await ledger.size()) > 0;
  if (!holdsSubjects && (await ledger.deletedTraceIds()).length === 0) return [];
  const own = { prefix: memory.tablePrefix.toLowerCase(), brainId: brainOf(memory).brainId };
  const reports: OtherBrainsReplay = [];
  let skipped = 0;
  /** The steps that could not establish that a Brain holds no row of a forgotten subject. */
  let unsettled = 0;
  let listing: Awaited<ReturnType<typeof listAdapterBrainIds>>;
  try {
    listing = await ledger.exclusively(() => listAdapterBrainIds(brainOf(memory).adapter, own));
  } catch {
    // The agent's own Brain was cleaned already; the other Brains are found again at the next re-application.
    memoryLog.warn('memory.deletion_step_skipped', { step: 'store', code: 'BRAINS_UNLISTED', count: 0 });
    const unlisted: OtherBrainsReplay = [];
    if (holdsSubjects) unlisted.unsettled = 1;
    return unlisted;
  }
  skipped += listing.unresolved.length;
  for (const brain of listing.brains) {
    const name = brainEntryName(brain, own.prefix);
    let participant: Awaited<ReturnType<typeof participantOf>>;
    let forgotten: SuppressionSubject[];
    /** The Brain's view once it is made: a checkpoint it owes is kept though the rest of its step failed. */
    let opened: Memory | undefined;
    try {
      participant = await participantOf(memory, brain);
      const { view } = participant;
      opened = view;
      const again = await reapplyDeletedTracesIn({ memory: view, ledger, wiki: { storeFor: participant.storeFor }, mind: participant.mind });
      if (again.missed > 0) skipped += 1;
      // The Brain's vector index files beside a SQLite store's file hold the deleted traces' vectors and ids: they go
      // as a deletion's do, and the Brain builds its index again at its next open. One left is counted, and tried again
      // at the next re-application in this process.
      const owedKey = JSON.stringify([await databaseFile(memory), brain.prefix, brain.brainId]);
      if (again.traces > 0 || indexFilesOwed.has(owedKey)) {
        try {
          await removeIndexFiles(memory, brain);
          indexFilesOwed.delete(owedKey);
        } catch {
          indexFilesOwed.add(owedKey);
          skipped += 1;
        }
      }
      forgotten = await ledger.exclusively(async () => {
        const found: SuppressionSubject[] = [];
        for (const subject of await heldBy(view, ledger, agentId)) {
          try {
            conversationScopeKey(agentId, subject);
          } catch {
            continue;
          }
          if (await ledger.isForgotten(subject)) found.push(subject);
        }
        return found;
      });
    } catch {
      skipped += 1;
      if (holdsSubjects) unsettled += 1;
      if (opened) keepOwedCheckpoint(memory, opened);
      continue;
    }
    for (const subject of forgotten) {
      try {
        const report = await forgetUserMemory({
          memory: participant.view,
          ledger,
          wiki: { storeFor: participant.storeFor },
          subject,
          agentId,
          writeTombstone: false,
          mind: participant.mind,
          otherFamilies: false,
        });
        const reached = entryOf(name, report);
        const entry = await finish(memory, brain, participant.view, subject, reached);
        if (reached.reached && !entry.reached) {
          // The Brain's own deletion ran; what is left of it (its index files, another agent's older memory) is not.
          skipped += 1;
          report.complete = false;
          report.parts = report.parts.map((part): ForgetMemoryReport['parts'][number] =>
            part.part === 'store' && part.reached ? { part: 'store', reached: false, reason: entry.reason } : part,
          );
        }
        reports.push({ ...report, stores: [entry, ...report.stores] });
      } catch {
        skipped += 1;
        unsettled += 1;
      }
    }
    // A delete the database answered without deleting leaves a report that says reached: each subject erased here is
    // read back by what the Brain's rows still name of it ({@link stillNames}).
    if (forgotten.length > 0) {
      try {
        if (await stillNames(participant.view, forgotten, ledger.namespaces, agentId)) {
          skipped += 1;
          unsettled += 1;
        }
      } catch {
        skipped += 1;
        unsettled += 1;
      }
    }
    keepOwedCheckpoint(memory, participant.view);
  }
  if (skipped > 0) memoryLog.warn('memory.deletion_step_skipped', { step: 'store', code: 'BRAIN_UNREACHED', count: skipped });
  if (unsettled > 0) reports.unsettled = unsettled;
  return reports;
}
