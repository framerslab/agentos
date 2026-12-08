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
 * process memory of the person goes with the rows.
 *
 * @internal
 */
import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { createSoulMind } from '../../../api/runtime/soulStore.js';
import { UserWikiStore } from '../../substrate/memory/wiki/UserWikiStore.js';
import { messageOf } from '../../../api/runtime/memoryObserveFailures.js';
import { memoryLog } from '../log.js';
import { Brain } from '../retrieval/store/Brain.js';
import { brainTableNames, findBrainOwnershipTables, findPostgresBrainFamilies } from '../retrieval/store/brain-tables.js';
import { conversationScopeKey } from '../retrieval/store/conversationScopeKey.js';
import type { ForgottenLedger, SuppressionSubject } from '../suppression/ForgottenLedger.js';
import { brainOf } from './facade/handedBrain.js';
import { Memory } from './facade/Memory.js';
import { forgetUserMemory, subjectsOfLearnerScopes, type ForgetMemoryReport } from './forgetUserMemory.js';
import { liveMemoryManagersOn } from './liveMemoryManagers.js';

/** One Brain on an adapter: its table family's prefix and its id. */
export interface AdapterBrain {
  prefix: string;
  brainId: string;
}

/** The schema the ledger's table resolves to on a PostgreSQL store. */
const LEDGER_SCHEMA = "SELECT n.nspname AS schema FROM pg_catalog.pg_class AS c JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace WHERE c.oid = to_regclass('agentos_learning_forgotten')";

/** The Brain tables whose rows name their Brain, the full-text table aside. */
const ROW_TABLES = (prefix: string): string[] =>
  Object.entries(brainTableNames(prefix))
    .filter(([table]) => table !== 'memory_traces_fts')
    .map(([, name]) => name);

/**
 * Every Brain id the adapter's Brain tables hold, other than `own`: the distinct `brain_id` of every table of every
 * Brain table family found, so a Brain that holds only orphan pages or scope rows is found too. On SQLite the families
 * are those of the database's `main` schema; on PostgreSQL those of the ledger table's schema whose every table the
 * role may read (one it may not read is named by the deletion's own report, and is not listed here). Sorted by prefix,
 * then id.
 *
 * Run it where the deletion runs: on PostgreSQL inside the holder of the store's write barrier, so the catalog and the
 * rows are read on its transaction.
 *
 * @internal
 */
export async function listAdapterBrainIds(adapter: StorageAdapter, own: AdapterBrain): Promise<AdapterBrain[]> {
  const postgres = String(adapter.kind).includes('postgres');
  let schema: string | undefined;
  let prefixes: string[];
  if (postgres) {
    const found = (await adapter.get<{ schema: string | null }>(LEDGER_SCHEMA))?.schema;
    if (typeof found !== 'string' || found === '') return [];
    schema = found;
    prefixes = (await findPostgresBrainFamilies(adapter, schema)).filter(({ readable }) => readable).map(({ prefix }) => prefix);
  } else {
    prefixes = [...new Set((await findBrainOwnershipTables(adapter, ['brain_meta', 'memory_traces', 'memory_scopes'])).map(({ prefix }) => prefix))];
  }
  // The tables that exist and have a brain_id column: a family may lack a newer table.
  const withBrainId = new Set(
    (
      await adapter.all<{ name: string }>(
        postgres
          ? `SELECT c.relname AS name
               FROM pg_catalog.pg_class AS c
               JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
               JOIN pg_catalog.pg_attribute AS a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
              WHERE n.nspname = ? AND c.relkind IN ('r', 'p') AND a.attname = 'brain_id'`
          : `SELECT m.name AS name FROM main.sqlite_master AS m JOIN pragma_table_info(m.name, 'main') AS c
              WHERE m.type = 'table' AND lower(c.name) = 'brain_id'`,
        postgres ? [schema!] : [],
      )
    ).map(({ name }) => name),
  );
  const brains: AdapterBrain[] = [];
  const ownPrefix = own.prefix.toLowerCase();
  for (const prefix of [...prefixes].sort()) {
    const ids = new Set<string>();
    for (const table of ROW_TABLES(prefix)) {
      if (!withBrainId.has(table)) continue;
      const name = postgres ? `"${schema!.replaceAll('"', '""')}"."${table}"` : table;
      for (const row of await adapter.all<{ brain_id: unknown }>(`SELECT DISTINCT brain_id FROM ${name}`)) {
        if (typeof row.brain_id === 'string' && row.brain_id !== '') ids.add(row.brain_id);
      }
    }
    for (const brainId of [...ids].sort()) {
      if (prefix === ownPrefix && brainId === own.brainId) continue;
      brains.push({ prefix, brainId });
    }
  }
  return brains;
}

/** A Brain's name in a report: its id, with its table family when that is not the agent's own. */
function brainEntryName(brain: AdapterBrain, ownPrefix: string): string {
  if (brain.prefix === ownPrefix.toLowerCase()) return `Brain ${brain.brainId}`;
  return brain.prefix === '' ? `Brain ${brain.brainId} in the tables with no prefix` : `Brain ${brain.brainId} in tables "${brain.prefix}"`;
}

/** What one Brain's erase needs: its view, and a mind over the cognitive memory open over it in this process. */
async function participantOf(own: Memory, brain: AdapterBrain) {
  const ownBrain = brainOf(own);
  const token = await Brain.siblingCoordinationToken(ownBrain, brain.brainId, brain.prefix);
  const view = Memory.erasureView(Brain.erasureView(ownBrain.adapter, { brainId: brain.brainId, tablePrefix: brain.prefix, coordinationToken: token }));
  const mind = createSoulMind({ managers: () => liveMemoryManagersOn(token), deadlineMs: 0 });
  // Each subject's pages, as rows of that Brain: the deletion lists and deletes them, and writes none.
  const storeFor = (scopeId: string) => new UserWikiStore({ scopeId, pages: view, chunk: () => [] });
  return { view, mind, storeFor };
}

/** The file a SQLite adapter keeps its `main` database in; undefined for PostgreSQL and a database with no file. */
async function databaseFile(adapter: StorageAdapter): Promise<string | undefined> {
  if (String(adapter.kind).includes('postgres')) return undefined;
  const rows = await adapter.all<{ name: string; file: string | null }>('PRAGMA database_list');
  const file = rows.find((row) => row.name === 'main')?.file;
  return typeof file === 'string' && file !== '' ? file : undefined;
}

/**
 * Removes the vector index files a Brain keeps beside a SQLite store's file, once a deletion erased rows of a person
 * from it: they hold the vectors and ids of the deleted traces, and the Brain's next open builds its index again from
 * the rows. A Brain that keeps its index in the adapter had that copy cleared by the deletion's own rewrite.
 */
async function removeIndexFiles(adapter: StorageAdapter, brain: AdapterBrain): Promise<void> {
  const sqlitePath = await databaseFile(adapter);
  if (!sqlitePath) return;
  const { removeHnswFiles } = await import('../retrieval/store/HnswSidecar.js');
  removeHnswFiles({ sqlitePath, brainId: brain.brainId, tablePrefix: brain.prefix });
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

/**
 * Erases subjects whose tombstones the ledger already holds from every Brain on the adapter of `memory` but its own:
 * each Brain through an erasure view, one subject after another, with what a cognitive memory open over that Brain in
 * this process keeps of each going through it first. Writes no tombstone.
 *
 * @returns One `stores` entry for each Brain of each subject, named `Brain <id>` (with its table family when it is
 *   not the agent's), reached with the rows deleted or not reached with why; `incomplete` when any was not reached.
 *   A Brain that could not be listed is one entry, `Brains on the store's adapter`, not reached.
 * @internal
 */
export async function eraseFromOtherBrains(input: {
  memory: Memory;
  ledger: ForgottenLedger;
  agentId: string;
  subjects: ReadonlyArray<{ subject: SuppressionSubject; tombstone: ForgetMemoryReport['tombstone'] }>;
}): Promise<{ stores: ForgetMemoryReport['stores']; incomplete: boolean }> {
  const { memory, ledger, agentId } = input;
  const own = { prefix: memory.tablePrefix.toLowerCase(), brainId: brainOf(memory).brainId };
  let brains: AdapterBrain[];
  try {
    brains = await ledger.exclusively(() => listAdapterBrainIds(brainOf(memory).adapter, own));
  } catch (error) {
    return { stores: [{ store: "Brains on the store's adapter", reached: false, reason: messageOf(error) }], incomplete: true };
  }
  const stores: ForgetMemoryReport['stores'] = [];
  for (const brain of brains) {
    const name = brainEntryName(brain, own.prefix);
    for (const { subject, tombstone } of input.subjects) {
      const label = subject.kind === 'session' ? `${name} (linked session)` : name;
      try {
        const { view, mind, storeFor } = await participantOf(memory, brain);
        const report = await forgetUserMemory({
          memory: view,
          ledger,
          wiki: { storeFor },
          subject,
          agentId,
          writtenTombstone: tombstone,
          mind,
          otherFamilies: false,
        });
        const entry = entryOf(label, report);
        if (entry.reached && entry.deleted > 0) await removeIndexFiles(brainOf(memory).adapter, brain);
        stores.push(entry);
      } catch (error) {
        stores.push({ store: label, reached: false, reason: messageOf(error) });
      }
    }
  }
  return { stores, incomplete: stores.some((entry) => !entry.reached) };
}

/**
 * Applies the tombstones again in every Brain on the adapter of `memory` but its own: in each, the subjects its rows
 * name (conversation keys, legacy owners, a trace's `turnUserId`, the learner tables, and the learner and session scope
 * ids read back) that the ledger holds forgotten are erased through an erasure view, as {@link eraseFromOtherBrains}
 * erases them. Writes no tombstone.
 *
 * @returns One report per Brain and subject erased again, each naming the Brain as one `stores` entry in front of its
 *   own entries. A Brain whose listing failed is skipped and logged once (`memory.deletion_step_skipped`).
 * @internal
 */
export async function reapplyInOtherBrains(input: {
  memory: Memory;
  ledger: ForgottenLedger;
  agentId: string;
}): Promise<ForgetMemoryReport[]> {
  const { memory, ledger, agentId } = input;
  if ((await ledger.size()) === 0) return [];
  const own = { prefix: memory.tablePrefix.toLowerCase(), brainId: brainOf(memory).brainId };
  const reports: ForgetMemoryReport[] = [];
  let skipped = 0;
  let brains: AdapterBrain[];
  try {
    brains = await ledger.exclusively(() => listAdapterBrainIds(brainOf(memory).adapter, own));
  } catch {
    // The agent's own Brain was cleaned above; the other Brains are found again at the next re-application.
    memoryLog.warn('memory.deletion_step_skipped', { step: 'store', code: 'BRAINS_UNLISTED', count: 0 });
    return [];
  }
  for (const brain of brains) {
    const name = brainEntryName(brain, own.prefix);
    let participant: Awaited<ReturnType<typeof participantOf>>;
    let forgotten: SuppressionSubject[];
    try {
      participant = await participantOf(memory, brain);
      const { view } = participant;
      forgotten = await ledger.exclusively(async () => {
        const held = await view.listHeldSubjects();
        for (const subject of (await subjectsOfLearnerScopes(view, ledger.namespaces, agentId)).subjects) {
          if (!held.some((other) => other.kind === subject.kind && other.id === subject.id)) held.push(subject);
        }
        const found: SuppressionSubject[] = [];
        for (const subject of held) {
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
      continue;
    }
    for (const subject of forgotten) {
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
      const entry = entryOf(name, report);
      if (entry.reached && entry.deleted > 0) await removeIndexFiles(brainOf(memory).adapter, brain).catch(() => undefined);
      reports.push({ ...report, stores: [entry, ...report.stores] });
    }
  }
  if (skipped > 0) memoryLog.warn('memory.deletion_step_skipped', { step: 'store', code: 'BRAIN_UNLISTED', count: skipped });
  return reports;
}
