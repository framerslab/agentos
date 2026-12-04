import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createStorageFeatures, type StorageAdapter } from '@framers/sql-storage-adapter';
import { memoryLog } from '../../cognition/memory/log.js';
import { attachMemoryWiki } from '../../cognition/memory/io/attachMemoryWiki.js';
import { Memory } from '../../cognition/memory/io/facade/Memory.js';
import { serializeTransactionsOn } from '../../cognition/memory/retrieval/store/adapterTransactionLock.js';
import { brainTableNames, hasBrainMarker, resolveBrainTablePrefix, type BrainTableNames } from '../../cognition/memory/retrieval/store/brain-tables.js';
import { copyUnavailableError, type ForgottenLedgerOptions } from '../../cognition/memory/suppression/ForgottenLedger.js';
import { openForgottenCopy } from '../../cognition/memory/suppression/forgottenCopy.js';
import { errorFields } from '../../core/logging/events.js';
import { createFileOutsideLinksSync } from '../../core/utils/linkFreeWrite.js';
import type { SouledAgentOptions } from '../souledAgent.js';
import { assertBigintReadsAsNumbers } from './agentCognitiveMemory.js';
import type { WikiMemoryStore } from './wikiMemory.js';

/** What an open on a database that holds another agent's memory is refused with. */
const SOUL_STORE_HOLDS_ANOTHER_AGENT =
  "souledAgent: soulStore's database already holds another agent's memory (rows under another brain id in brain_meta, memory_traces or memory_scopes); give each agent a database or PostgreSQL schema of its own: the tombstone ledger is database-wide, so two agents on one database would share each other's deletions";

/** The tables a Brain keeps its rows in under its own `brain_id`; a row under another id is another agent's. */
const BRAIN_TABLES = ['brain_meta', 'memory_traces', 'memory_scopes'] as const;

/**
 * Whether the database behind `adapter` has `table` in the place a Brain opened on the adapter makes its own: on
 * PostgreSQL the connection's current schema. Before the Brain has made its tables there, the bare name of a table can
 * resolve to a same-named table of a later schema on the search path (a schema of the agent's own ahead of a `public`
 * another brain uses), which is not this database's. False when the catalog cannot be read.
 */
async function hasTableOfItsOwn(adapter: StorageAdapter, table: string): Promise<boolean> {
  return hasBrainMarker(adapter, table).catch(() => false);
}

/**
 * Whether the database behind `adapter` holds a row of another brain than `brainId`, in a table every open makes.
 *
 * @param beforeOpen - The read before this agent's Brain has opened: a table the database does not have yet in the
 *   Brain's own place ({@link hasTableOfItsOwn}), or has in an older shape that cannot be read, counts as holding no
 *   such row. The read after the open decides, and its errors are thrown.
 */
async function holdsAnotherBrain(adapter: StorageAdapter, tables: BrainTableNames, brainId: string, beforeOpen = false): Promise<boolean> {
  for (const name of BRAIN_TABLES) {
    const table = tables[name];
    if (beforeOpen && !(await hasTableOfItsOwn(adapter, table))) continue;
    const row = adapter.get(`SELECT 1 AS n FROM ${table} WHERE brain_id <> ? LIMIT 1`, [brainId]);
    if ((await (beforeOpen ? row.catch(() => null) : row)) != null) return true;
  }
  return false;
}

/**
 * Whether `brain_meta` holds a row of `brainId`, read before the Brain opens; false while the database has no such
 * table of its own ({@link hasTableOfItsOwn}) or it cannot be read.
 */
async function brainIsSeeded(adapter: StorageAdapter, table: string, brainId: string): Promise<boolean> {
  if (!(await hasTableOfItsOwn(adapter, table))) return false;
  return adapter.get(`SELECT 1 AS n FROM ${table} WHERE brain_id = ? LIMIT 1`, [brainId]).then(
    (row) => row != null,
    () => false,
  );
}

/**
 * After an open refused because another agent seeded the database at the same moment, deletes the `brain_meta` rows
 * this open seeded for `brainId`, so the agent that stays opens again. The caller calls it only for a brain the
 * database did not hold before the open. Only rows seeded at or after `since` (a brain that was there before keeps its
 * own time) of a brain that holds no trace and no scope are deleted.
 */
async function dropSeededBrain(adapter: StorageAdapter, tables: BrainTableNames, brainId: string, since: number): Promise<void> {
  const seeded = await adapter.get<{ value: string }>(`SELECT value FROM ${tables.brain_meta} WHERE brain_id = ? AND key = 'created_at'`, [brainId]);
  if (!seeded || !(Number(seeded.value) >= since)) return;
  for (const table of [tables.memory_traces, tables.memory_scopes]) {
    if ((await adapter.get(`SELECT 1 AS n FROM ${table} WHERE brain_id = ? LIMIT 1`, [brainId])) != null) return;
  }
  await adapter.run(`DELETE FROM ${tables.brain_meta} WHERE brain_id = ?`, [brainId]);
}

/** Whether a file, a folder or a link is at `target`. */
async function somethingAt(target: string): Promise<boolean> {
  return fs.lstat(target).then(
    () => true,
    () => false,
  );
}

/** Whether a tombstone copy's ledger table holds no row; false when the table cannot be read. */
async function holdsNoLedgerRow(copy: StorageAdapter): Promise<boolean> {
  try {
    return (await copy.get('SELECT hash FROM agentos_learning_forgotten LIMIT 1')) == null;
  } catch {
    return false;
  }
}

/** The store and copy selected by the folder preset. */
interface FolderWikiOptions {
  memoryDir: string;
  agentId: string;
  hostAdapter?: StorageAdapter;
  tombstoneCopy?: SouledAgentOptions['tombstoneCopy'];
  key?: ForgottenLedgerOptions['key'];
  namespaces: readonly string[];
}

/** Opens the folder preset's store in place, or attaches the host's adapter. */
export async function openFolderWiki(options: FolderWikiOptions): Promise<WikiMemoryStore> {
  const { memoryDir, agentId, hostAdapter, tombstoneCopy, key, namespaces } = options;
  // The operator's pages under memory/ are markdown files; what people said to the agent lives in the store.
  const storeDir = path.join(memoryDir, '.store');
  /** Whether the host's database held rows of this agent's brain before this open; such rows are never taken back. */
  let seededBefore = false;
  let tablePrefix: string | undefined;
  let hostTables: BrainTableNames | undefined;
  /** Why the open was refused: `anotherAgent` when another agent seeded the database while this one opened. */
  const refusal = { anotherAgent: false };
  if (hostAdapter) {
    // Checked before anything opens. A store file left beside the soul holds people the new store's calls never reach.
    const leftover = path.join(storeDir, 'memory.sqlite');
    if (await somethingAt(leftover)) {
      throw new Error(
        `souledAgent: soulStore is set and a store file is still at ${leftover}: the memory it holds would be out of reach of forgetUser, exportUserMemory, correctUserMemory and retention on the new store; move it into the host's database, or delete it, first`,
      );
    }
    await assertBigintReadsAsNumbers(hostAdapter, "souledAgent: soulStore's PostgreSQL adapter");
    // One agent a database: the tombstone ledger is database-wide. Another agent's database is refused here, before
    // this agent's Brain makes or migrates a table in it.
    tablePrefix = await resolveBrainTablePrefix(hostAdapter);
    hostTables = brainTableNames(tablePrefix);
    if (await holdsAnotherBrain(hostAdapter, hostTables, agentId, true)) throw new Error(SOUL_STORE_HOLDS_ANOTHER_AGENT);
    seededBefore = await brainIsSeeded(hostAdapter, hostTables.brain_meta, agentId);
    // The agent's transactions on a PostgreSQL adapter run one at a time from here on, the open's migrations included.
    serializeTransactionsOn(hostAdapter);
  } else {
    await fs.mkdir(storeDir, { recursive: true });
    // The store holds what people said: it stays out of version control. A .gitignore already there is left as it is.
    createFileOutsideLinksSync(path.join(storeDir, '.gitignore'), '*\n');
  }
  // The tombstones' second copy, outside the store's database, so a restore of the store does not replace it. A copy
  // the host passes as an adapter is the host's to close.
  const copyPath =
    tombstoneCopy && 'adapter' in tombstoneCopy
      ? undefined
      : (tombstoneCopy?.path ?? path.join(storeDir, 'forgotten.sqlite'));
  let ownCopy: { adapter: StorageAdapter; existed: boolean } | undefined;
  if (copyPath !== undefined) {
    try {
      ownCopy = await openForgottenCopy(copyPath);
    } catch {
      // The ledger is not reached: the refusal's one line is written here.
      const refused = copyUnavailableError();
      memoryLog.warn('memory.ledger_refused', errorFields(refused));
      throw refused;
    }
  }
  const copy = ownCopy?.adapter ?? (tombstoneCopy as { adapter: StorageAdapter }).adapter;
  /** Closes the copy this function opened; an adapter the host passed is left open. */
  const closeCopy = async (): Promise<void> => {
    await ownCopy?.adapter.close().catch(() => undefined);
  };
  /** When this open began: the rows it seeds in the host's database are dated from here on. */
  const openedAt = Date.now();
  let memory: Memory;
  try {
    const forgottenOptions = { copy, ...(key ? { key } : {}), namespaces };
    memory = hostAdapter
      ? await Memory.createWithAdapter(hostAdapter, {
          brainId: agentId,
          tablePrefix,
          graph: true,
          selfImprove: true,
          forgotten: forgottenOptions,
          leaveAdapterOpen: true,
          // The one-agent check again, for two agents opened at once on an empty database: each passed the check
          // before the open. The Brain's open has seeded this agent's own brain_meta rows before this reads, so the
          // one that reads second finds the other's. It runs before the ledger opens, so a refused agent never
          // touches the other agent's tombstones.
          beforeLedger: async (brain) => {
            if (await holdsAnotherBrain(hostAdapter, brain.tables, agentId)) {
              refusal.anotherAgent = true;
              throw new Error(SOUL_STORE_HOLDS_ANOTHER_AGENT);
            }
          },
        })
      : await Memory.createSqlite(path.join(storeDir, 'memory.sqlite'), {
          graph: true,
          selfImprove: true,
          forgotten: forgottenOptions,
        });
  } catch (err) {
    // A store whose copy is missing or unreadable, or whose tombstones need a key not given, serves nothing. A copy
    // file this open made is removed with it while its ledger table holds no row, so the next open still finds the
    // copy missing; a copy that already received the ledger, or that cannot be read, is kept for the next open.
    const emptyNewCopy = ownCopy !== undefined && !ownCopy.existed && (await holdsNoLedgerRow(ownCopy.adapter));
    await closeCopy();
    if (emptyNewCopy && copyPath !== undefined) await fs.rm(copyPath, { force: true }).catch(() => undefined);
    // The host's adapter is left open. An agent refused because another one seeded the database at the same moment
    // takes back the brain_meta rows its own open seeded, so the agent that stays opens again. No other refusal takes
    // rows back: they are this agent's own, in the database its host gave it, and an open of the same agent that is
    // live there at this moment relies on them.
    if (hostAdapter && hostTables && refusal.anotherAgent && !seededBefore) {
      await dropSeededBrain(hostAdapter, hostTables, agentId, openedAt).catch(() => undefined);
    }
    throw err;
  }
  let closeTask: Promise<void> | undefined;
  const close = (closeRelated?: () => Promise<void>): Promise<void> => {
    closeTask ??= (async () => {
      try {
        await memory.close();
      } finally {
        try {
          await closeRelated?.();
        } finally {
          await closeCopy();
        }
      }
    })();
    return closeTask;
  };

  if (hostAdapter) {
    try {
      // The pragma builder returns no statement for PostgreSQL.
      const secure = createStorageFeatures(hostAdapter).dialect.pragma('secure_delete', 'ON');
      if (secure) await hostAdapter.exec(secure);
    } catch (error) {
      await close().catch(() => undefined);
      throw error;
    }
  }

  return {
    memory,
    attach: (settings) => attachMemoryWiki({ ...settings, memory, memoryDir }),
    close,
  };
}
