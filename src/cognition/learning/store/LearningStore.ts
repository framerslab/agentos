/**
 * @module learning/store/LearningStore
 *
 * Where learned state lives: the ledger and each chain's head, the trait rows, outcomes, lessons and skills, freezes
 * and suspensions, the sessions a layer served, and the tombstones of forgotten users. Every learner-keyed row carries
 * its learner's namespace. The store holds rows and decides nothing: the ledger (`ledger/Ledger.ts`) is the only
 * writer of ledger and head rows, and every state change runs in {@link LearningStore.transaction} with its ledger
 * row, so the two commit together or not at all.
 */
import type { LearningKind, LedgerVerdict } from '../types.js';
import { asOwnTransaction } from './ownTransaction.js';

/** A ledger row as stored: the entry's canonical JSON, the columns it is read by, and its place in its chain. */
export interface StoredLedgerRow {
  /** A ULID, so ids sort by time. */
  id: string;
  /** The chain the row belongs to (`ledger/Ledger.ts`, `chainKeyOf`). */
  chainKey: string;
  /** The row's place in its chain, from 1. Unique within the chain. */
  seq: number;
  rowType: 'candidate' | 'verdict';
  /** A candidate's own id; a verdict's candidate. */
  candidateId: string;
  namespace: string;
  agentKey: string;
  /** The learner's user id; `null` on a row with no learner. */
  userId: string | null;
  /** On a `userId: null` row, the explicit id of a second user whose turn it records. */
  turnUserId: string | null;
  sessionId: string | null;
  kind: LearningKind;
  subject: string;
  verdict: LedgerVerdict;
  /** The canonical JSON of the whole entry but its hash, which the hash is taken over. */
  body: string;
  prevHash: string;
  hash: string;
  /** On a row that changes its subject's stored state, the digest of that state after the change. */
  stateDigest: string | null;
  createdAt: string;
}

/** One chain's head: the newest row and its hash, and the forgotten mark `forgetUser` sets. */
export interface ChainHead {
  chainKey: string;
  namespace: string;
  agentKey: string;
  /** The user the chain belongs to: its learner's, or a visitor's `turnUserId`; `null` for the agent's chain. */
  userId: string | null;
  lastId: string;
  lastHash: string;
  seq: number;
  forgotten: boolean;
}

/** A learner's trait state; `state` is the JSON `learning/traitState.ts` reads and writes. */
export interface StoredTraitRow {
  namespace: string;
  agentKey: string;
  userId: string;
  personaId: string;
  state: string;
  /** Advanced by every update; an update names the version it read. */
  version: number;
  updatedAt: string;
}

/** A run-time freeze or suspension: its scope, and `frozen` or `off`. */
export interface FreezeRow {
  /** `all`, `agent|<agentKey>` or `learner|<namespace>|<agentKey>|<userId>` (`hostCalls.ts`, `freezeScopeKey`). */
  scopeKey: string;
  mode: 'frozen' | 'off';
  namespace: string;
  agentKey: string | null;
  userId: string | null;
  setBy: string;
  createdAt: string;
}

/**
 * A session a layer served: the learner's own (`learner`), or one in which a user other than its first spoke with an
 * explicit id (`visitor`, written at that user's first write there, or at a write that names them among its
 * contributors). `forgetUser` reads both kinds.
 */
export interface SessionRow {
  namespace: string;
  agentKey: string;
  sessionId: string;
  userId: string;
  kind: 'learner' | 'visitor';
  personaId: string;
  /** The conversation ids the session's turns named. */
  conversationIds: string[];
  /** The brains that hold the session's memory: the GMI's, and the memory tools' facade once it filed for the user. */
  brainIds: string[];
  /** When the row was first written; writing the row again keeps it. */
  startedAt: string;
  version: number;
}

/** A row of the outcomes, lessons or skills table: its learner and its JSON body. The store reads these rows by learner and deletes them with a user. */
export interface LearnerDocRow {
  id: string;
  namespace: string;
  agentKey: string;
  userId: string;
  body: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** The tables that hold learner documents. */
export type LearnerDocTable = 'outcomes' | 'lessons' | 'skills';

/**
 * What one transaction, or the store outside one, reads and writes. Every row the store is given is copied, and every
 * row it hands out is a copy: changing either changes nothing stored. A write whose text holds a lone surrogate, which
 * a SQL text column cannot hold, throws and writes nothing, and a read, change or deletion by a key that holds one
 * finds no row (`storableText.ts`).
 */
export interface LearningStoreTx {
  /** Appends a row; throws when a row has its id, or its chain has a row at its seq. */
  insertLedgerRow(row: StoredLedgerRow): Promise<void>;
  ledgerRow(id: string): Promise<StoredLedgerRow | undefined>;
  /** A chain's rows in sequence order. */
  chainRows(chainKey: string): Promise<StoredLedgerRow[]>;
  /**
   * A chain's rows in sequence order and its head, read at one moment: an append that commits meanwhile is in both or
   * in neither, also on a database that gives each statement of a transaction its own snapshot (Postgres at Read
   * Committed), where the SQL store reads both in one statement.
   */
  chainWithHead(chainKey: string): Promise<{ rows: StoredLedgerRow[]; head: ChainHead | undefined }>;
  /** A candidate and its verdicts, in sequence order. */
  candidateRows(candidateId: string): Promise<StoredLedgerRow[]>;
  /** The rows keyed to one learner (by namespace, agent and `userId`), ordered by chain key and sequence. */
  learnerLedgerRows(namespace: string, agentKey: string, userId: string): Promise<StoredLedgerRow[]>;
  /**
   * The candidates that have no verdict row on one agent's chains with no learner in one namespace (the agent's own
   * chain and each second user's), created at or before `createdBefore` (an ISO time), ordered by chain key and
   * sequence: what a crash left pending there.
   */
  agentPendingRows(namespace: string, agentKey: string, createdBefore: string): Promise<StoredLedgerRow[]>;

  head(chainKey: string): Promise<ChainHead | undefined>;
  /** Starts a chain's head; `false` when the chain has one. */
  insertHead(head: ChainHead): Promise<boolean>;
  /**
   * Moves a head from `expectedSeq` to `next`, whose `lastId`, `lastHash` and `seq` alone it writes; `false` when the
   * chain has no head, the head moved on, or it is marked forgotten.
   */
  advanceHead(chainKey: string, expectedSeq: number, next: { lastId: string; lastHash: string; seq: number }): Promise<boolean>;
  /** Marks every head of one user in one namespace forgotten; returns how many. */
  markHeadsForgotten(namespace: string, userId: string): Promise<number>;

  traitRow(namespace: string, agentKey: string, userId: string): Promise<StoredTraitRow | undefined>;
  /** `false` when the learner has a row. */
  insertTraitRow(row: StoredTraitRow): Promise<boolean>;
  /** Writes `row` over the row at `expectedVersion`; `false` when another write moved it on, or there is none. */
  updateTraitRow(row: StoredTraitRow, expectedVersion: number): Promise<boolean>;

  /** Every freeze and suspension, ordered by scope key and mode. */
  freezeRows(): Promise<FreezeRow[]>;
  /** Idempotent: a scope frozen twice holds one row, the first. */
  insertFreeze(row: FreezeRow): Promise<void>;
  deleteFreeze(scopeKey: string, mode: FreezeRow['mode']): Promise<boolean>;

  sessionRow(namespace: string, agentKey: string, sessionId: string, userId: string, kind: SessionRow['kind']): Promise<SessionRow | undefined>;
  /**
   * Inserts the row, or writes it over the row of the same learner, session and kind, keeping that row's `startedAt`.
   * With `expectedVersion`, the version its writer read, it writes over the row only at that version, and inserts it
   * only where there is none for `0`: a row another writer moved on since is left as it is, which a read of the row
   * shows, so two writers that read one row never drop each other's ids.
   */
  putSessionRow(row: SessionRow, expectedVersion?: number): Promise<void>;
  /** One user's session rows of both kinds in one namespace, every agent's, ordered by session id and kind. */
  sessionRowsOf(namespace: string, userId: string): Promise<SessionRow[]>;
  /**
   * One session's rows of every user and both kinds, ordered by user id and kind: `forgetUser` reads the learner of a
   * session the user spoke on as a second user, whose own scopes can hold a summary of the user's words. Optional, so a
   * host's own store written against an earlier release still opens; `forgetUser` names those scopes unreached on it.
   */
  sessionRowsIn?(namespace: string, agentKey: string, sessionId: string): Promise<SessionRow[]>;
  /**
   * Whether the store holds a learner row for an agent key in a namespace: a session row, or the ledger head of a
   * learner's chain. Optional: `gmi()` asks it to keep learners under the key they were first filed under, and a
   * store without it is taken to hold none.
   */
  agentHasLearners?(namespace: string, agentKey: string): Promise<boolean>;

  isForgotten(hash: string): Promise<boolean>;
  /** Idempotent. */
  insertForgotten(hash: string, forgottenAt: string): Promise<void>;

  /** One learner's rows of a learner document table, ordered by `createdAt` and id. */
  learnerDocs(table: LearnerDocTable, namespace: string, agentKey: string, userId: string): Promise<LearnerDocRow[]>;

  /**
   * Deletes every row of one user in one namespace: ledger rows whose `userId` or `turnUserId` is the user, the
   * user's heads, trait rows, outcomes, lessons, skills, session rows of both kinds, and freezes keyed to the user's
   * learners. Never the tombstone, which every later write for the user checks.
   *
   * @returns The rows deleted, per table: `ledger`, `heads`, `traits`, `outcomes`, `lessons`, `skills`, `sessions`
   *   and `freezes`.
   */
  deleteUserRows(namespace: string, userId: string): Promise<Record<string, number>>;
}

/** A learning store: the operations above, a transaction, and its end. */
export interface LearningStore extends LearningStoreTx {
  /** `sql` for a store over a storage adapter; `memory` for one that ends with the process. */
  readonly kind: 'sql' | 'memory';
  /**
   * Reads the distinct user ids named by learning rows in one namespace, including the user of a ledger turn.
   * Optional for custom stores. Tombstone replay reports when this scan is unavailable.
   */
  listUserIds?(namespace: string): Promise<readonly string[]>;
  /**
   * Runs `fn` in one transaction: every write it makes through `tx` commits together, or none does when it throws.
   * `fn` makes every call through `tx`, never through the store: a call on the store runs outside the transaction,
   * and a store that runs one call at a time holds it until the transaction ends, so a transaction that waits for it
   * never ends.
   *
   * The SQL store on a PostgreSQL database a memory store's write barrier guards holds that barrier alone while `fn`
   * runs, so a deletion in any process runs wholly before the transaction or wholly after it: every memory write on
   * the database waits until the transaction ends. Called from work that holds the barrier shared (a guarded memory
   * write), it throws {@link LearningTransactionError} `TRANSACTION_IN_SHARED_WORK` before `fn` runs.
   */
  transaction<T>(fn: (tx: LearningStoreTx) => Promise<T>): Promise<T>;
  /**
   * Runs `fn` in one transaction, as {@link transaction} does, for the library's own writes of learning rows. On a
   * PostgreSQL database a memory store's write barrier guards, it holds that barrier shared or joins the holder the
   * caller runs inside, so a deletion in any process runs wholly before it or wholly after it. `run` opens each
   * transaction it runs: the store's `transaction` as the caller reaches it, a wrapper of the store included. Unset:
   * {@link transaction}.
   *
   * @internal
   */
  contentTransaction?<T>(fn: (tx: LearningStoreTx) => Promise<T>, run?: LearningTransactionRunner): Promise<T>;
  /** Releases what the store opened. A store over a host's adapter leaves the adapter open. */
  close(): Promise<void>;
}

/** Opens one transaction of a learning store and runs `fn` in it, as {@link LearningStore.transaction} does. @internal */
export type LearningTransactionRunner = <R>(fn: (tx: LearningStoreTx) => Promise<R>) => Promise<R>;

/**
 * Why a learning store refused a transaction. `TRANSACTION_IN_SHARED_WORK`: `transaction(fn)` was called from work
 * that holds a memory store's write barrier shared (a guarded memory write, or the library's own write of learning
 * rows), where holding the barrier alone would wait on that work itself. Call it from outside that work. The message
 * holds no id and nothing `fn` would have written.
 */
export class LearningTransactionError extends Error {
  override readonly name = 'LearningTransactionError';
  readonly code = 'TRANSACTION_IN_SHARED_WORK' as const;
  constructor() {
    super(
      "LearningStore.transaction: called from work that holds the memory store's write barrier shared, such as a guarded memory write; a transaction that holds the barrier alone starts outside that work",
    );
  }
}

/**
 * Runs the library's own read in one transaction of `store`, opened through `store.transaction` as the caller reaches
 * it. A store whose transactions a memory store's write barrier orders runs it as an ordinary transaction, which
 * takes no barrier lock, or on the transaction of the holder the caller runs inside.
 *
 * @internal
 */
export function inOwnTransaction<T>(store: LearningStore, fn: (tx: LearningStoreTx) => Promise<T>): Promise<T> {
  return asOwnTransaction(() => store.transaction(fn));
}

/**
 * Runs the library's own write of learning rows in `store`'s content transaction ({@link LearningStore.contentTransaction}),
 * or its transaction when it has none. Each transaction is opened through `store.transaction` as the caller reaches
 * it, so a wrapper of the store that changes its transactions changes these too.
 *
 * @internal
 */
export function inContentTransaction<T>(store: LearningStore, fn: (tx: LearningStoreTx) => Promise<T>): Promise<T> {
  if (!store.contentTransaction) return inOwnTransaction(store, fn);
  return store.contentTransaction(fn, <R>(inner: (tx: LearningStoreTx) => Promise<R>) => inOwnTransaction(store, inner));
}

/**
 * Runs each operation of a store outside a transaction as a transaction of its own: a write of learning rows in the
 * store's content transaction ({@link LearningStore.contentTransaction}), a read as the library's own
 * ({@link inOwnTransaction}), and a tombstone's write in its transaction ({@link LearningStore.transaction}), which
 * on a database a memory store's write barrier guards holds the barrier alone.
 */
export abstract class TransactionalLearningStore implements LearningStore {
  abstract readonly kind: LearningStore['kind'];
  abstract transaction<T>(fn: (tx: LearningStoreTx) => Promise<T>): Promise<T>;
  abstract close(): Promise<void>;
  contentTransaction?<T>(fn: (tx: LearningStoreTx) => Promise<T>, run?: LearningTransactionRunner): Promise<T>;

  private writing<T>(fn: (tx: LearningStoreTx) => Promise<T>): Promise<T> {
    return inContentTransaction(this, fn);
  }

  private reading<T>(fn: (tx: LearningStoreTx) => Promise<T>): Promise<T> {
    return inOwnTransaction(this, fn);
  }

  insertLedgerRow(row: StoredLedgerRow) { return this.writing((tx) => tx.insertLedgerRow(row)); }
  ledgerRow(id: string) { return this.reading((tx) => tx.ledgerRow(id)); }
  chainRows(chainKey: string) { return this.reading((tx) => tx.chainRows(chainKey)); }
  chainWithHead(chainKey: string) { return this.reading((tx) => tx.chainWithHead(chainKey)); }
  candidateRows(candidateId: string) { return this.reading((tx) => tx.candidateRows(candidateId)); }
  learnerLedgerRows(namespace: string, agentKey: string, userId: string) { return this.reading((tx) => tx.learnerLedgerRows(namespace, agentKey, userId)); }
  agentPendingRows(namespace: string, agentKey: string, createdBefore: string) { return this.reading((tx) => tx.agentPendingRows(namespace, agentKey, createdBefore)); }
  head(chainKey: string) { return this.reading((tx) => tx.head(chainKey)); }
  insertHead(head: ChainHead) { return this.writing((tx) => tx.insertHead(head)); }
  advanceHead(chainKey: string, expectedSeq: number, next: { lastId: string; lastHash: string; seq: number }) { return this.writing((tx) => tx.advanceHead(chainKey, expectedSeq, next)); }
  markHeadsForgotten(namespace: string, userId: string) { return this.transaction((tx) => tx.markHeadsForgotten(namespace, userId)); }
  traitRow(namespace: string, agentKey: string, userId: string) { return this.reading((tx) => tx.traitRow(namespace, agentKey, userId)); }
  insertTraitRow(row: StoredTraitRow) { return this.writing((tx) => tx.insertTraitRow(row)); }
  updateTraitRow(row: StoredTraitRow, expectedVersion: number) { return this.writing((tx) => tx.updateTraitRow(row, expectedVersion)); }
  freezeRows() { return this.reading((tx) => tx.freezeRows()); }
  insertFreeze(row: FreezeRow) { return this.writing((tx) => tx.insertFreeze(row)); }
  deleteFreeze(scopeKey: string, mode: FreezeRow['mode']) { return this.writing((tx) => tx.deleteFreeze(scopeKey, mode)); }
  sessionRow(namespace: string, agentKey: string, sessionId: string, userId: string, kind: SessionRow['kind']) { return this.reading((tx) => tx.sessionRow(namespace, agentKey, sessionId, userId, kind)); }
  putSessionRow(row: SessionRow, expectedVersion?: number) { return this.writing((tx) => tx.putSessionRow(row, expectedVersion)); }
  sessionRowsOf(namespace: string, userId: string) { return this.reading((tx) => tx.sessionRowsOf(namespace, userId)); }
  isForgotten(hash: string) { return this.reading((tx) => tx.isForgotten(hash)); }
  insertForgotten(hash: string, forgottenAt: string) { return this.transaction((tx) => tx.insertForgotten(hash, forgottenAt)); }
  learnerDocs(table: LearnerDocTable, namespace: string, agentKey: string, userId: string) { return this.reading((tx) => tx.learnerDocs(table, namespace, agentKey, userId)); }
  deleteUserRows(namespace: string, userId: string) { return this.writing((tx) => tx.deleteUserRows(namespace, userId)); }
}
