/**
 * @module memory/suppression/ForgottenLedger
 *
 * The forgotten-user ledger: who a store has been told to forget, kept as hashes in the table the learning store
 * already has, `agentos_learning_forgotten`. A row holds a hash of a subject and the time it was forgotten, never an
 * id, a name or any text. The memory store and the learning layer read and write the same table, so a subject either
 * side forgot is forgotten for both.
 *
 * A ledger can keep a second copy of the table in a database a restore of the store does not replace. A tombstone is
 * written to the copy first and the store second, and `reconcile()` copies back into the store what the copy holds, so
 * a store restored from a backup taken before a deletion still knows the deletion. Once a store has a copy it does not
 * open without it.
 *
 * With a key a tombstone is an HMAC-SHA-256, and the store records which key wrote it as a marker row. A store that
 * holds a key's marker does not open unless that key is given, so a missing key never reads as "nobody was forgotten".
 *
 * Each side also holds two rows that name the ledger: `i1:identity`, 16 random bytes made once when the ledger is
 * created, and `s1:state`, the ledger's state mark. Opening compares the identity of the store with the identity of
 * its copy and refuses a copy that belongs to another store; a side whose identity or state row is missing beside the
 * other, malformed, or in conflict does not open. A ledger made before these rows existed gains them at its next open.
 * The state mark rises with every tombstone written, and `readState()` returns the identity and the mark.
 *
 * Each step that changes rows runs two short transactions, the copy's and then the store's, never one inside the
 * other; each takes the table's write lock with its first statement. A handle's steps run one at a time.
 *
 * On a PostgreSQL store the ledger also holds the store's write barrier, a one-row table `agentos_memory_barrier`
 * beside the ledger's own, locked in the holder's transaction. A step that changes rows holds it exclusively, from
 * before its write to the copy until its write to the store commits, so it runs alone among the writers of every
 * process that opened the store; a write of a subject's memory holds it shared and reads the subject's tombstone after
 * the lock ({@link guardedWrite}). A holder runs all its statements on the store in its one transaction, on one
 * connection, and its write to the copy is a transaction of the copy's own that ends before the store's write.
 *
 * The ledger also records each trace a correction or a single deletion deleted, as a marker row `t1:<trace id>` on
 * both sides, so a store put back from a backup taken before the deletion has that trace deleted again. The copy keeps
 * one more table, `memory_corrections`, made in the copy alone and never copied into the store: the text of each live
 * correction with its key, so a store put back from before the correction has it filed again. A kept row goes when its
 * trace is marked deleted, when its person is forgotten (in the tombstone's own write) and when the trace expires.
 */
import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { listedErrorFields } from '../../../core/logging/events.js';
import { canonicalJson, sha256Hex } from '../../learning/ledger/canonical.js';
import { memoryLog } from '../log.js';
import { physicalAdapterOf } from '../retrieval/store/adapterAlias.js';
import { withAdapterTransactionLock } from '../retrieval/store/adapterTransactionLock.js';
import { heldBarrier, isRoutedAdapter, routedAdapter, withBarrier } from '../retrieval/store/barrierSpan.js';
import { retryLostCreate } from '../retrieval/store/migrations/lost-create.js';
import { parseConversationScopeKey } from '../retrieval/store/conversationScopeKey.js';
import {
  IDENTITY_MARKER,
  STATE_MARKER,
  advanceStateMark,
  compareStateMarks,
  isLedgerIdentity,
  isReservedLedgerKey,
  isStateMark,
  newLedgerIdentity,
} from './ledgerState.js';

/** The table both ledgers use: the learning store's own, unchanged in name and columns. */
export const FORGOTTEN_DDL = `CREATE TABLE IF NOT EXISTS agentos_learning_forgotten (
  hash TEXT PRIMARY KEY,
  namespace TEXT NOT NULL DEFAULT '',
  forgotten_at TEXT NOT NULL
);`;
/** The marker both ledgers hold once a store has a copy. A marker holds a ':', which no 64-character hex hash holds. */
export const COPY_MARKER = 'c1:copy';
/** A key marker: this prefix, then the first 16 hex characters of SHA-256 over the key's bytes. */
export const KEY_MARKER_PREFIX = 'k1:';
/** Prefix of a keyed tombstone's receipt. The row's value names its key marker. @internal */
export const KEYED_RECEIPT_PREFIX = 'h1:keyed:';
/** Prefix of a learned namespace marker, followed by the namespace encoded as lowercase UTF-8 hex. @internal */
export const NAMESPACE_MARKER_PREFIX = 'n1:';
/** A deleted trace's marker: this prefix, then the trace's id. No text and no subject goes in. */
export const DELETED_TRACE_PREFIX = 't1:';
/**
 * The copy's table of kept corrections. It is made in the copy alone, beside the ledger's table, and no step copies it
 * into the store, so a restored store cannot bring a dropped row back. `created_at` is epoch milliseconds.
 */
const CORRECTIONS_DDL = `CREATE TABLE IF NOT EXISTS memory_corrections (
  trace_id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at BIGINT NOT NULL
);`;
/** The kept corrections of one key are read by the key: at an export, a person's deletion and every sweep. */
const CORRECTIONS_BY_KEY_DDL = 'CREATE INDEX IF NOT EXISTS memory_corrections_scope ON memory_corrections (scope_id);';
const KEEP_CORRECTION =
  'INSERT INTO memory_corrections (trace_id, scope_id, text, created_at) VALUES (?, ?, ?, ?) ' +
  'ON CONFLICT (trace_id) DO UPDATE SET scope_id = excluded.scope_id, text = excluded.text, created_at = excluded.created_at';
/** How many values one statement's `IN` list takes. */
const IN_BATCH = 400;

/** Who a tombstone is of: a named user or an anonymous session. */
export type SuppressionSubject = { kind: 'user' | 'session'; id: string };
/**
 * What the ledger says of a subject: `forgotten` when a side holds a tombstone of theirs, `unknown` when a side holds
 * the marker of a key this handle was not given (a tombstone written with that key cannot be matched, so the subject
 * may be forgotten), and `clear` otherwise. A managed write or read treats `unknown` as `forgotten`.
 */
export type Suppression = 'forgotten' | 'unknown' | 'clear';
/** A correction whose text the copy keeps: its trace's id, the key it is filed under, its words and its time (ms). */
export interface KeptCorrection {
  traceId: string;
  scopeId: string;
  text: string;
  createdAt: number;
}
/** A secret that keys the tombstones (HMAC-SHA-256). A string is read as its UTF-8 bytes. */
export type TombstoneKey = string | Uint8Array;

export interface ForgottenLedgerOptions {
  /** The store's own adapter: the table lives beside `memory_traces`, database-wide rather than per brain. */
  primary: StorageAdapter;
  /** The copy a restore of the store does not replace. */
  copy?: StorageAdapter;
  /** `current` writes; `previous` are read after it. Every key must contain at least one byte. */
  key?: { current: TombstoneKey; previous?: ReadonlyArray<TombstoneKey> };
  /** Learning namespaces to record. Each open reads these and the namespaces recorded in either side, with `''` first. */
  namespaces?: readonly string[];
}

/** Why a ledger did not open, or refused a call. The message never holds an id, a key, a hash, an identity or a mark. */
export class ForgottenLedgerError extends Error {
  override readonly name = 'ForgottenLedgerError';
  constructor(
    readonly code: 'COPY_UNAVAILABLE' | 'KEY_REQUIRED' | 'LEDGER_IDENTITY_MISMATCH' | 'LEDGER_STATE_INVALID' | 'LEDGER_UNAVAILABLE',
    message: string,
  ) {
    super(message);
  }
}

/** A row of the table. */
interface LedgerRow {
  hash: string;
  namespace: string;
  forgotten_at: string;
}

const INSERT_ROW =
  'INSERT INTO agentos_learning_forgotten (hash, namespace, forgotten_at) VALUES (?, ?, ?) ON CONFLICT (hash) DO NOTHING';

/**
 * The first statement of a side's transaction on PostgreSQL. The mode conflicts with itself and with the row writes
 * of other writers, and lets plain reads go on; it is held until the transaction ends.
 */
const LOCK_POSTGRES = 'LOCK TABLE agentos_learning_forgotten IN SHARE ROW EXCLUSIVE MODE';
/** The first statement of a side's transaction on SQLite: a write, which takes the database's write lock. */
const LOCK_SQLITE = `UPDATE agentos_learning_forgotten SET forgotten_at = forgotten_at WHERE hash = '${STATE_MARKER}'`;

const isNode = typeof process !== 'undefined' && !!process.versions?.node;

const hexOf = (buffer: ArrayBuffer): string =>
  Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');

/** A key's bytes: a string's UTF-8 bytes, or a copy of the bytes given. */
const bytesOf = (key: TombstoneKey) => (typeof key === 'string' ? new TextEncoder().encode(key) : new Uint8Array(key));

/** HMAC-SHA-256 of a text under a key, as lowercase hexadecimal. */
async function hmacSha256Hex(key: TombstoneKey, text: string): Promise<string> {
  if (isNode) {
    const { createHmac } = await import('node:crypto');
    return createHmac('sha256', key).update(text, 'utf8').digest('hex');
  }
  const subtle = globalThis.crypto.subtle;
  const cryptoKey = await subtle.importKey('raw', bytesOf(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hexOf(await subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(text)));
}

/** SHA-256 of a key's bytes, as lowercase hexadecimal. */
async function sha256OfKey(key: TombstoneKey): Promise<string> {
  if (isNode) {
    const { createHash } = await import('node:crypto');
    return createHash('sha256').update(key).digest('hex');
  }
  return hexOf(await globalThis.crypto.subtle.digest('SHA-256', bytesOf(key)));
}

/** The subject, checked: a rejected call names the rule and never the value. */
function checked(subject: SuppressionSubject): SuppressionSubject {
  const given = subject as { kind?: unknown; id?: unknown } | null | undefined;
  const kind: unknown = given?.kind;
  const id: unknown = given?.id;
  if ((kind === 'user' || kind === 'session') && typeof id === 'string' && id.length > 0) return { kind, id };
  throw new TypeError('ForgottenLedger: a subject needs the kind user or session and a non-empty id');
}

/** Whether a row is a marker and not a tombstone. */
const isMarker = (hash: string): boolean => hash.includes(':');

/** Trace ids, checked and each once: a rejected call names the rule and never a value. */
function checkedTraceIds(traceIds: readonly string[], call: string): string[] {
  if (!Array.isArray(traceIds) || traceIds.some((id) => typeof id !== 'string' || id === '')) {
    throw new TypeError(`ForgottenLedger.${call}: each trace id must be a non-empty string`);
  }
  return [...new Set(traceIds)];
}

/** A kept correction, checked: a rejected call names the rule and never a value. */
function checkedKept(row: KeptCorrection): KeptCorrection {
  const { traceId, scopeId, text, createdAt } = (row ?? {}) as Partial<Record<keyof KeptCorrection, unknown>>;
  if (
    typeof traceId !== 'string' ||
    traceId === '' ||
    typeof scopeId !== 'string' ||
    scopeId === '' ||
    typeof text !== 'string' ||
    text === '' ||
    typeof createdAt !== 'number' ||
    !Number.isFinite(createdAt)
  ) {
    throw new TypeError('ForgottenLedger: a kept correction needs a trace id, a key, a text and a time');
  }
  return { traceId, scopeId, text, createdAt };
}

/** Deletes the copy's kept rows whose `column` holds one of `values`, a batch a statement; how many went. */
async function deleteKept(trx: StorageAdapter, column: 'trace_id' | 'scope_id', values: readonly string[]): Promise<number> {
  let dropped = 0;
  for (let at = 0; at < values.length; at += IN_BATCH) {
    const slice = values.slice(at, at + IN_BATCH);
    const result = await trx.run(`DELETE FROM memory_corrections WHERE ${column} IN (${slice.map(() => '?').join(', ')})`, slice);
    dropped += result.changes;
  }
  return dropped;
}

/** The refusal of a store whose tombstone copy is missing or unreadable. @internal */
export const copyUnavailableError = (): ForgottenLedgerError =>
  new ForgottenLedgerError(
    'COPY_UNAVAILABLE',
    "ForgottenLedger: this store's tombstone copy is missing or unreadable; put the copy back (never from an older backup) or pass tombstoneCopy. No memory is served without it.",
  );

const keyRequired = (): ForgottenLedgerError =>
  new ForgottenLedgerError(
    'KEY_REQUIRED',
    "ForgottenLedger: this store's tombstones are keyed; pass tombstoneKey (the current key, or the current and previous keys after a rotation)",
  );

const identityMismatch = (): ForgottenLedgerError =>
  new ForgottenLedgerError(
    'LEDGER_IDENTITY_MISMATCH',
    'ForgottenLedger: the store and copy do not have a checked common identity; restore the current matching copy. No memory is served.',
  );

const stateInvalid = (
  reason = "the ledger's identity or state rows are missing beside each other, malformed, or in conflict between the store and its copy",
): ForgottenLedgerError => new ForgottenLedgerError('LEDGER_STATE_INVALID', `ForgottenLedger: ${reason}; no row was changed.`);

/** Decode every code point, including a leading BOM that is part of the namespace. */
function decodeNamespace(bytes: ArrayBuffer): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

function namespaceMarkerOf(namespace: string): string {
  const { buffer } = new TextEncoder().encode(namespace);
  if (decodeNamespace(buffer) !== namespace) throw stateInvalid('a learning namespace contains invalid Unicode');
  return `${NAMESPACE_MARKER_PREFIX}${hexOf(buffer)}`;
}

function namespaceFromMarker(hash: string): string {
  const hex = hash.slice(NAMESPACE_MARKER_PREFIX.length);
  const invalid = () => stateInvalid('a learning namespace marker must contain lowercase hexadecimal UTF-8 bytes');
  if (hex.length % 2 !== 0 || /[^0-9a-f]/.test(hex)) throw invalid();
  const bytes = Uint8Array.from({ length: hex.length / 2 }, (_, index) => Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16));
  try {
    return decodeNamespace(bytes.buffer);
  } catch {
    throw invalid();
  }
}

const unavailable = (): ForgottenLedgerError =>
  new ForgottenLedgerError(
    'LEDGER_UNAVAILABLE',
    'ForgottenLedger: the ledger needs a storage adapter with transactions and a secure random source (globalThis.crypto.getRandomValues); no row was changed.',
  );

/** The side of a ledger a transaction runs on: the store's database, or its copy. */
type SideName = 'store' | 'copy';

/**
 * A side's write lock that another connection held. The message says what that side's transaction did and nothing of
 * the other side: a step writes the copy before the store, so a store that refuses can follow a copy that committed.
 */
const lockNotTaken = (side: SideName): ForgottenLedgerError =>
  new ForgottenLedgerError(
    'LEDGER_UNAVAILABLE',
    `ForgottenLedger: the ${side}'s write lock on the ledger table was not taken; another connection held it. The ${side}'s transaction wrote nothing; the call can be made again.`,
  );

/** Writes the one line of a refusal, where the refusal is thrown; callers pass the error on without another line. */
function logRefusal(error: unknown): void {
  if (error instanceof ForgottenLedgerError) memoryLog.warn('memory.ledger_refused', listedErrorFields(error));
}

/** One side of a ledger, read and checked. */
interface LedgerSide {
  /** Every row but the identity and the state: tombstones and the copy and key markers, by hash. */
  rows: Map<string, LedgerRow>;
  /** The side's identity; undefined on a side made before the identity existed. */
  identity?: string;
  /** The side's state mark, present exactly when the identity is. */
  mark?: string;
}

/**
 * A side's rows, checked: the identity and the state are both there or both missing, each in its form and with an
 * empty namespace, and no other key is reserved for them.
 *
 * @throws {ForgottenLedgerError} `LEDGER_STATE_INVALID` otherwise.
 */
function sideOf(rows: readonly LedgerRow[]): LedgerSide {
  const side: LedgerSide = { rows: new Map() };
  for (const row of rows) {
    if (row.hash === IDENTITY_MARKER) {
      if (row.namespace !== '' || !isLedgerIdentity(row.forgotten_at)) throw stateInvalid();
      side.identity = row.forgotten_at;
    } else if (row.hash === STATE_MARKER) {
      if (row.namespace !== '' || !isStateMark(row.forgotten_at)) throw stateInvalid();
      side.mark = row.forgotten_at;
    } else if (isReservedLedgerKey(row.hash)) {
      throw stateInvalid();
    } else {
      side.rows.set(row.hash, row);
    }
  }
  if ((side.identity === undefined) !== (side.mark === undefined)) throw stateInvalid();
  return side;
}

/**
 * Refuses a tombstone the two sides hold with another namespace or another time: one of them is damaged, and the
 * ledger does not choose between them. Markers may differ in time.
 */
function checkAgreement(store: LedgerSide, copy: LedgerSide): void {
  for (const [hash, row] of store.rows) {
    const other = copy.rows.get(hash);
    if (other !== undefined && !isMarker(hash) && (other.namespace !== row.namespace || other.forgotten_at !== row.forgotten_at)) {
      throw stateInvalid();
    }
  }
}

/** The higher of two valid marks of one ledger. */
const higherMark = (a: string, b: string): string => (compareStateMarks(a, b) >= 0 ? a : b);

/**
 * Whether a side holds a tombstone the other lacks without holding the strictly higher mark. A side's rows and mark
 * commit together, so such a row was written outside the ledger: a learning layer's own insert, an older version, or
 * SQL by hand.
 */
function foundOutside(store: LedgerSide, copy: LedgerSide): boolean {
  const order = compareStateMarks(store.mark!, copy.mark!);
  const holdsMore = (side: LedgerSide, other: LedgerSide): boolean =>
    [...side.rows.keys()].some((hash) => !isMarker(hash) && !other.rows.has(hash));
  return (order <= 0 && holdsMore(store, copy)) || (order >= 0 && holdsMore(copy, store));
}

/** Whether `whole` holds every tombstone and key marker `part` holds; the copy marker aside. */
const holdsAllOf = (whole: LedgerSide, part: LedgerSide): boolean =>
  [...part.rows.keys()].every((hash) => hash === COPY_MARKER || whole.rows.has(hash));

/** Rows in the order they are written: markers first, so no keyed tombstone is ever without its key's marker. */
const markersFirst = (rows: Iterable<LedgerRow>): LedgerRow[] =>
  [...rows].sort((a, b) => Number(isMarker(b.hash)) - Number(isMarker(a.hash)));

/** A new identity; a runtime without a secure random source refuses. */
function freshIdentity(): string {
  try {
    return newLedgerIdentity();
  } catch {
    throw unavailable();
  }
}

/** The mark after `previous`, at the current time; a mark that would leave its range is damaged state. */
function nextMark(previous: string | undefined): string {
  try {
    return advanceStateMark(previous, Date.now());
  } catch (error) {
    throw error instanceof RangeError ? stateInvalid() : unavailable();
  }
}

/**
 * Runs one side's step in a transaction of its own whose first statement takes the table's write lock, so no other
 * writer changes the side between the step's reads and its commit. Every statement of the step runs on `trx`. A
 * step never opens the other side's transaction. A lock that is not taken (another connection holds it past the
 * wait the driver allows) is a `LEDGER_UNAVAILABLE` refusal whose message names `side`, and that side's transaction
 * ends with nothing written; a transaction of the other side that committed before it keeps what it wrote. A driver
 * that takes the write lock at its BEGIN (the better-sqlite3 adapter begins with BEGIN IMMEDIATE) refuses there,
 * before the step's first statement; that refusal is the same `LEDGER_UNAVAILABLE`, and an error the step throws
 * passes on unchanged. On a PostgreSQL adapter a souled agent keeps its store on, the transaction goes through the
 * adapter's lock (`withAdapterTransactionLock`), as the store's own transactions do.
 */
function locked<T>(side: SideName, adapter: StorageAdapter, step: (trx: StorageAdapter) => Promise<T>): Promise<T> {
  // On a souled agent's PostgreSQL store adapter, the transaction waits for the ones opened earlier on the same object.
  return withAdapterTransactionLock(adapter, async () => {
    let begun = false;
    try {
      return await adapter.transaction(async (trx) => {
        begun = true;
        try {
          await trx.run(adapter.kind.includes('postgres') ? LOCK_POSTGRES : LOCK_SQLITE);
        } catch {
          throw lockNotTaken(side);
        }
        return step(trx);
      });
    } catch (error) {
      if (!begun && isSqliteLockRefusal(error)) throw lockNotTaken(side);
      throw error;
    }
  });
}

/** Whether a driver's error is SQLite refusing the write lock another connection holds (`SQLITE_BUSY`, `SQLITE_LOCKED`). */
function isSqliteLockRefusal(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED'));
}

/** The main database's filename, read without executing a statement on sql.js. */
async function sqliteFileOf(adapter: StorageAdapter): Promise<string | undefined> {
  if (adapter.kind === 'sqljs') {
    const file = Object.getOwnPropertyDescriptor(adapter, 'filePath');
    if (!file || !('value' in file) || (file.value !== undefined && typeof file.value !== 'string')) {
      throw copyUnavailableError();
    }
    return file.value;
  }
  const main = (await adapter.all<{ name: string; file: string }>('PRAGMA database_list')).find((row) => row.name === 'main');
  if (typeof main?.file !== 'string') throw copyUnavailableError();
  return main.file;
}

/** Whether two SQLite connections name the same file, including links to it. */
async function sameSqliteFile(primary: StorageAdapter, copy: StorageAdapter, newCopy = false): Promise<boolean> {
  const [primaryFile, copyFile] = await Promise.all([sqliteFileOf(primary), sqliteFileOf(copy)]);
  // An in-memory database has no filename; separate adapters then hold separate databases.
  if (!primaryFile || !copyFile) return false;
  if (primaryFile === copyFile) return true;
  const { stat } = await import('node:fs/promises');
  const primaryStat = await stat(primaryFile, { bigint: true });
  const copyStat = await stat(copyFile, { bigint: true }).catch((error: unknown) => {
    // A file-backed primary must exist before an unwritten sql.js copy can be proved separate.
    if (newCopy && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (!copyStat) return false;
  return primaryStat.ino !== 0n && primaryStat.dev === copyStat.dev && primaryStat.ino === copyStat.ino;
}

/** Checks a borrowed sql.js copy against its primary before a statement can save the copy's image. @internal */
export async function assertSeparateSqlJsCopy(primary: StorageAdapter | undefined, copy: StorageAdapter): Promise<void> {
  if (!primary) {
    throw new ForgottenLedgerError('COPY_UNAVAILABLE', 'openForgottenCopy: pass the primary adapter with a borrowed sql.js copy');
  }
  if (primary !== copy && primary.kind.includes('postgres')) return;
  if (primary !== copy && (primary.kind === 'sqljs' || primary.kind === 'better-sqlite3')) {
    let same: boolean;
    try {
      same = await sameSqliteFile(primary, copy, true);
    } catch {
      throw copyUnavailableError();
    }
    if (!same) return;
  }
  throw new ForgottenLedgerError('COPY_UNAVAILABLE', 'openForgottenCopy: the tombstone copy must use a separate database from the primary');
}

/** Where an unqualified ledger table resolves on a Postgres connection: its database, its schema and its oid there. */
const TABLE_PLACE_POSTGRES = `SELECT current_database() AS db, n.nspname AS schema, c.oid::text AS oid
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.oid = to_regclass('agentos_learning_forgotten')`;

/** The one-row table the pair check writes its nonce to, in the primary ledger's schema. No barrier holder locks it. */
const PAIR_PROBE_TABLE = 'agentos_memory_pair_probe';

/** An identifier, quoted for PostgreSQL. */
const quotedName = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** Whether a failed read says the relation or its schema is not there, as against a read that was denied or failed. */
function isAbsentRelation(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === '42P01' || code === '3F000';
}

/** A fresh nonce: 16 random bytes as hex, from the runtime's secure source. */
function freshNonce(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return hexOf(bytes.buffer);
}

/**
 * Whether two Postgres adapters reach one ledger table. Each side's place (its database's name, and the schema and oid
 * its ledger table resolves to) is read in a statement of its own; places that differ are two tables. Places that
 * match can still be two clusters that number alike, so a fresh nonce is written to a one-row table in the primary
 * ledger's schema and read back through the copy: the copy reads the nonce exactly when both reach one table. Every
 * statement runs on its own, and no connection of one side is held while the other is asked, so the check never waits
 * on a connection its own caller holds.
 *
 * @throws {ForgottenLedgerError} `COPY_UNAVAILABLE` when a place or the nonce cannot be read, or other openers
 *   overwrote the nonce on every attempt: the pair cannot be told apart, and is not opened.
 */
async function samePostgresTable(primary: StorageAdapter, copy: StorageAdapter): Promise<boolean> {
  if (!primary.kind.includes('postgres') || !copy.kind.includes('postgres')) return false;
  type Place = { db: string; schema: string; oid: string };
  const primaryPlace = await primary.get<Place>(TABLE_PLACE_POSTGRES);
  const copyPlace = await copy.get<Place>(TABLE_PLACE_POSTGRES);
  if (!primaryPlace || !copyPlace) throw copyUnavailableError();
  if (primaryPlace.db !== copyPlace.db || String(primaryPlace.oid) !== String(copyPlace.oid)) return false;
  const written = `${quotedName(primaryPlace.schema)}.${PAIR_PROBE_TABLE}`;
  const read = `${quotedName(copyPlace.schema)}.${PAIR_PROBE_TABLE}`;
  await retryLostCreate(() =>
    primary.exec(`CREATE TABLE IF NOT EXISTS ${written} (id INTEGER PRIMARY KEY, nonce TEXT NOT NULL, written_at TEXT NOT NULL)`),
  );
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const nonce = freshNonce();
    await primary.run(
      `INSERT INTO ${written} (id, nonce, written_at) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET nonce = excluded.nonce, written_at = excluded.written_at`,
      [nonce, new Date().toISOString()],
    );
    let seen: string | undefined;
    try {
      seen = (await copy.get<{ nonce: string }>(`SELECT nonce FROM ${read} WHERE id = 1`))?.nonce;
    } catch (error) {
      // A table that is not there on the copy's side is another database; a read that was denied proves nothing.
      if (!isAbsentRelation(error)) throw copyUnavailableError();
    }
    const still = (await primary.get<{ nonce: string }>(`SELECT nonce FROM ${written} WHERE id = 1`))?.nonce;
    // Another open wrote its own nonce meanwhile: what the copy read proves nothing, and the check runs again.
    if (still !== nonce) continue;
    return seen === nonce;
  }
  throw copyUnavailableError();
}

/**
 * The forgotten subjects of one store.
 *
 * @example
 * const ledger = await ForgottenLedger.open({ primary: storeAdapter, copy: copyAdapter, key: { current: secret } });
 * await ledger.markForgotten({ kind: 'user', id: userId });
 * await ledger.isForgotten({ kind: 'user', id: userId }); // true
 */
export class ForgottenLedger {
  /** The namespaces a check reads, `''` first, each once. */
  readonly namespaces: readonly string[];
  /** Whether writes are keyed. */
  readonly keyed: boolean;
  /** The tombstones an open or a step brought from the copy into the store, for the next `reconcile()` to report. */
  private readonly broughtBack = new Set<string>();
  /** The identity the open found or made; every later step checks both sides still hold it. */
  private identity = '';
  /** The end of the handle's last step: the handle's work on rows runs one step at a time. */
  private queue: Promise<void> = Promise.resolve();
  /** The key markers of the keys this handle was given, made once. */
  private givenMarkers: Promise<Set<string>> | undefined;
  /**
   * The routing view of a PostgreSQL store, which its write barrier is held on; undefined on any other store, whose
   * writes are ordered by the one handle that makes them.
   */
  private readonly barrier: StorageAdapter | undefined;

  private constructor(
    private readonly primary: StorageAdapter,
    private readonly copy: StorageAdapter | undefined,
    /** The keys a check reads, the one that writes first. */
    private readonly keys: readonly TombstoneKey[],
    namespaces: readonly string[],
  ) {
    this.namespaces = namespaces;
    this.keyed = keys.length > 0;
    this.barrier = isRoutedAdapter(primary) ? primary : undefined;
  }

  /**
   * The routing view of the PostgreSQL store this ledger's write barrier is held on; undefined on any other store.
   *
   * @internal
   */
  get barrierStore(): StorageAdapter | undefined {
    return this.barrier;
  }

  /**
   * How the caller's work holds the store's write barrier: `shared`, `exclusive`, or undefined when it holds none or
   * the store has no barrier (any store but PostgreSQL).
   *
   * @internal
   */
  heldBarrier(): 'shared' | 'exclusive' | undefined {
    return this.barrier === undefined ? undefined : heldBarrier(this.barrier);
  }

  /**
   * Runs `work` alone among the writers of a PostgreSQL store, in every process that opened it: holding the store's
   * write barrier exclusively and the ledger table's write lock, in one transaction on one connection that `work`'s
   * statements on the store run in. Work that already holds the barrier exclusively runs at once, inside it. On any
   * other store `work` runs as it is.
   *
   * @throws Error when the caller's work holds the barrier shared: an exclusive holder starts outside shared work.
   * @internal
   */
  exclusively<T>(work: () => Promise<T>): Promise<T> {
    return this.barrier === undefined ? work() : withBarrier(this.barrier, 'exclusive', work, { ledger: true });
  }

  /**
   * Creates the table where missing on each adapter, then checks the copy marker, the key markers and the two rows
   * that name the ledger: `i1:identity` and `s1:state`.
   *
   * A store that never had a copy and is given one has both marked as a pair. An existing copy is repaired from
   * the primary too, after marker validation, so replacing the copy with an older backup cannot lose tombstones.
   * The tombstones stay where they are on the store until `reconcile()`.
   *
   * A new ledger gets one identity, 16 random bytes, and one state mark, the same on both sides. A ledger made before
   * these rows existed gains them and keeps every row it held. A store without them beside a copy that has them takes
   * the copy's identity, state and tombstones, and a copy without them is repaired from its store, when the side
   * without them holds no tombstone or key marker the other lacks.
   *
   * @throws {TypeError} When any current or previous key is empty.
   *
   * @throws {ForgottenLedgerError} `COPY_UNAVAILABLE` when the copy is the primary database (the same adapter, the same
   *   native SQLite file, or on Postgres the same table: one database and schema, through any pool; two adapters of
   *   another kind on one file, sql.js among them, are not told apart), cannot be read, or when
   *   the store had a copy and the copy given does not know it (or none is given); `KEY_REQUIRED` when either ledger holds the marker of a key
   *   that was not passed; `LEDGER_IDENTITY_MISMATCH` when the store and the copy hold different identities, or the
   *   side without an identity holds a tombstone or key marker the other lacks; `LEDGER_STATE_INVALID` when a side
   *   holds one of the two rows without the other, a malformed one, or a tombstone the other side holds with another
   *   namespace or time; `LEDGER_UNAVAILABLE` when an adapter has no transactions, the runtime has no secure random
   *   source, or a side's write lock is held by another connection past the driver's wait (the message names that
   *   side). Nothing is copied or marked by an open refused before the copy's transaction commits; one refused at the
   *   store's write lock keeps what the copy's transaction wrote. Each refusal writes one `memory.ledger_refused` line.
   */
  static async open(options: ForgottenLedgerOptions): Promise<ForgottenLedger> {
    try {
      return await ForgottenLedger.opened(options);
    } catch (error) {
      logRefusal(error);
      throw error;
    }
  }

  /** The open, whose refusals {@link ForgottenLedger.open} logs. */
  private static async opened(options: ForgottenLedgerOptions): Promise<ForgottenLedger> {
    // A PostgreSQL store is reached through its routing view: a holder of the store's write barrier then runs the
    // ledger's statements on the store in its own transaction.
    const primary = routedAdapter(options.primary);
    const { copy } = options;
    const keys = options.key ? [options.key.current, ...(options.key.previous ?? [])] : [];
    if (keys.some((key) => bytesOf(key).byteLength === 0)) {
      throw new TypeError('ForgottenLedger: each current or previous key must contain at least one byte');
    }
    if (copy) {
      let same: boolean;
      try {
        same = physicalAdapterOf(copy) === physicalAdapterOf(primary) ||
          (primary.kind === 'better-sqlite3' && copy.kind === 'better-sqlite3' && await sameSqliteFile(primary, copy));
      } catch {
        throw copyUnavailableError();
      }
      if (same) {
        throw new ForgottenLedgerError('COPY_UNAVAILABLE', 'ForgottenLedger: the tombstone copy must use a separate database from the primary');
      }
    }
    // Two processes that open a new PostgreSQL store at once can both find the table missing: the one that loses the
    // race for it runs the statement again and finds it.
    await retryLostCreate(() => primary.exec(FORGOTTEN_DDL));
    let copyRows: LedgerRow[] = [];
    if (copy) {
      let sameTable: boolean;
      try {
        await retryLostCreate(() => copy.exec(FORGOTTEN_DDL));
        // Two pools on one Postgres database and schema are one table: a restore of the store would replace both.
        sameTable = await samePostgresTable(primary, copy);
        if (!sameTable) copyRows = await ForgottenLedger.rowsOf(copy);
      } catch {
        throw copyUnavailableError();
      }
      if (sameTable) {
        throw new ForgottenLedgerError('COPY_UNAVAILABLE', 'ForgottenLedger: the tombstone copy must use a separate database from the primary');
      }
    }
    const fenced = isRoutedAdapter(primary);
    /**
     * Reads both sides and checks the pair's marker, the key markers and what the writes below need. On PostgreSQL the
     * copy is read after the store: a step writes the copy first, so a store that holds the pair's marker is never
     * read beside a copy from before it was paired.
     */
    const plan = async (): Promise<{ primaryRows: LedgerRow[]; namespaces: Set<string>; missingMarkers: LedgerRow[] }> => {
      const primaryRows = await ForgottenLedger.rowsOf(primary);
      if (fenced && copy) {
        try {
          copyRows = await ForgottenLedger.rowsOf(copy);
        } catch {
          throw copyUnavailableError();
        }
      }

      const configuredNamespaces = new Set(options.namespaces);
      const namespaces = new Set(['', ...configuredNamespaces]);
      const primaryMarkers = primaryRows.filter(({ hash }) => hash.startsWith(NAMESPACE_MARKER_PREFIX));
      const copyMarkers = copyRows.filter(({ hash }) => hash.startsWith(NAMESPACE_MARKER_PREFIX));
      const markers = new Map<string, LedgerRow>();
      for (const row of [...primaryMarkers, ...copyMarkers]) {
        namespaces.add(namespaceFromMarker(row.hash));
        markers.set(row.hash, row);
      }
      const markedAt = new Date().toISOString();
      for (const namespace of configuredNamespaces) {
        if (namespace === '') continue;
        const hash = namespaceMarkerOf(namespace);
        if (!markers.has(hash)) markers.set(hash, { hash, namespace: '', forgotten_at: markedAt });
      }
      const storeHas = new Set(primaryMarkers.map(({ hash }) => hash));
      const copyHas = new Set(copyMarkers.map(({ hash }) => hash));
      const missingMarkers = [...markers.values()].filter(({ hash }) => !storeHas.has(hash) || (copy !== undefined && !copyHas.has(hash)));

      const primaryPaired = primaryRows.some((row) => row.hash === COPY_MARKER);
      const copyPaired = copyRows.some((row) => row.hash === COPY_MARKER);
      // The store had a copy, and the copy given was lost, replaced by an empty database, or left out.
      if (primaryPaired && !copyPaired) throw copyUnavailableError();

      const held = [...primaryRows, ...copyRows].map((row) => row.hash).filter((hash) => hash.startsWith(KEY_MARKER_PREFIX));
      if (held.length > 0) {
        const given = new Set(await Promise.all(keys.map((key) => ForgottenLedger.keyMarker(key))));
        if (held.some((marker) => !given.has(marker))) throw keyRequired();
      }

      // Every write below runs in a transaction, and a new ledger needs random bytes: without either, nothing is written.
      for (const adapter of copy ? [primary, copy] : [primary]) {
        if (!adapter.capabilities.has('transactions')) throw unavailable();
      }
      try {
        newLedgerIdentity();
      } catch {
        throw unavailable();
      }
      return { primaryRows, namespaces, missingMarkers };
    };
    /** Makes the handle and writes what the open owes: the identity and state, the pair's marker, the namespace markers. */
    const settle = async (read: Awaited<ReturnType<typeof plan>>): Promise<ForgottenLedger> => {
      // Repair an older copy too: primary tombstones must survive a later restore of the primary. Do this only
      // after both ledgers' markers have been checked, so a refused open still copies nothing.
      const ledger = new ForgottenLedger(primary, copy, keys, [...read.namespaces]);
      await ledger.settleAtOpen(sideOf(read.primaryRows));
      if (copy) {
        // The kept corrections' table, in the copy alone, once the open has checked the pair.
        try {
          await retryLostCreate(() => copy.exec(CORRECTIONS_DDL));
          await retryLostCreate(() => copy.exec(CORRECTIONS_BY_KEY_DDL));
        } catch {
          throw copyUnavailableError();
        }
      }
      await ledger.writeNamespaceMarkers(read.missingMarkers);
      return ledger;
    };
    // An open that is refused is refused here, before the barrier's table is made or anything is written.
    const first = await plan();
    if (!fenced) return settle(first);
    // On PostgreSQL the open's writes hold the store's barrier alone, and both sides are read again once they hold it:
    // a second process opening the same new store finds the identity and the pair's marker the first one wrote.
    return withBarrier(primary, 'exclusive', async () => settle(await plan()), { ledger: true });
  }

  /**
   * The open's rows, after its copy and key checks: the identity and the state of both sides are read, checked and
   * written where a side lacks them; the copy gains the store's rows it lacks, and is paired. The store's rows read
   * here (`store`) are a plain read; the copy is read again under its lock, and the store under its own.
   */
  private async settleAtOpen(store: LedgerSide): Promise<void> {
    const copy = this.copy;
    if (!copy) {
      // A store with no copy keeps its rows, or gains its identity and state alone.
      this.identity = store.identity ?? (await this.writeStore({ rows: [] })).identity;
      return;
    }
    const plan = await locked('copy', copy, async (trx) => {
      const held = sideOf(await ForgottenLedger.rowsOf(trx));
      checkAgreement(store, held);
      const storePaired = store.rows.has(COPY_MARKER);
      let identity: string;
      let mark: string;
      if (store.identity !== undefined && held.identity !== undefined) {
        // Both sides are named: the same ledger, or not one to open.
        if (store.identity !== held.identity) throw identityMismatch();
        identity = store.identity;
        // The copy takes the higher mark, and one more advance for a tombstone a side holds without the higher mark.
        mark = higherMark(store.mark!, held.mark!);
        if (foundOutside(store, held)) mark = nextMark(mark);
      } else if (store.identity !== undefined) {
        // A copy without the two rows: an empty new copy of an unpaired store, or an older copy of this store.
        if (held.rows.size > 0 && (!storePaired || !holdsAllOf(store, held))) throw identityMismatch();
        identity = store.identity;
        mark = store.mark!;
      } else if (held.identity !== undefined) {
        // A store without the two rows beside a copy that has them: the store takes the copy's.
        if (!holdsAllOf(held, store)) throw identityMismatch();
        identity = held.identity;
        mark = held.mark!;
      } else {
        // Neither side has them: a new ledger, or one made before them. Both get one identity and one mark.
        identity = freshIdentity();
        mark = nextMark(undefined);
      }
      // The copy gains every row of the store it lacks, the pair's marker and the two rows; its tombstones go to the
      // store only where the store gets its first state row here, and otherwise at `reconcile()`.
      const pairing: LedgerRow = { hash: COPY_MARKER, namespace: '', forgotten_at: new Date().toISOString() };
      const union = new Map<string, LedgerRow>([[COPY_MARKER, pairing], ...held.rows, ...store.rows]);
      for (const row of markersFirst(union.values())) if (!held.rows.has(row.hash)) await ForgottenLedger.insert(trx, row);
      if (held.identity === undefined) await ForgottenLedger.writeNames(trx, identity, mark);
      else if (mark !== held.mark) await ForgottenLedger.setMark(trx, held.mark!, mark);
      return { identity, mark, union: [...union.values()] };
    });
    this.identity = plan.identity;
    if (store.identity === undefined) {
      // The store's first state row comes with every row under it.
      await this.writeStore({ identity: plan.identity, mark: plan.mark, rows: plan.union });
    } else if (!store.rows.has(COPY_MARKER)) {
      // The store is not filled at an open; it is paired.
      await this.writeStore({ identity: plan.identity, rows: [plan.union.find((row) => row.hash === COPY_MARKER)!] });
    }
  }

  /** Fill missing namespace markers during open, copy first, without moving the tombstone state mark. */
  private async writeNamespaceMarkers(rows: readonly LedgerRow[]): Promise<void> {
    if (rows.length === 0) return;
    if (this.copy) {
      await locked('copy', this.copy, async (trx) => {
        const held = sideOf(await ForgottenLedger.rowsOf(trx));
        await this.checkHeld(held);
        for (const row of rows) if (!held.rows.has(row.hash)) await ForgottenLedger.insert(trx, row);
      });
    }
    await this.writeStore({ identity: this.identity, rows, named: true });
  }

  /**
   * The store's part of a step, in a transaction of its own after the copy's has committed: under the store's lock its
   * rows are read again, the `rows` it lacks are written, and its state is set to the higher of its own and `mark`. A
   * store without the two rows gets `identity` and `mark` (a new ledger's when they are not given), unless `named`
   * says it must hold the handle's identity already. The tombstones it gains, `own` aside, are kept for the next
   * `reconcile()`.
   *
   * @returns The identity and the mark the store holds once the step commits.
   * @throws {ForgottenLedgerError} `LEDGER_IDENTITY_MISMATCH` when the store holds another identity, or none where it
   *   must hold one; `KEY_REQUIRED` for a key marker of a key the handle was not given.
   */
  private async writeStore(step: {
    identity?: string;
    mark?: string;
    rows: readonly LedgerRow[];
    /** The tombstones the step writes itself: not counted as brought back from the copy. */
    own?: ReadonlySet<string>;
    named?: boolean;
  }): Promise<{ identity: string; mark: string }> {
    const done = await locked('store', this.primary, async (trx) => {
      const held = sideOf(await ForgottenLedger.rowsOf(trx));
      if (step.named) await this.checkHeld(held);
      if (held.identity !== undefined && step.identity !== undefined && held.identity !== step.identity) throw identityMismatch();
      const gained: string[] = [];
      for (const row of markersFirst(step.rows)) {
        if (held.rows.has(row.hash) || !(await ForgottenLedger.insert(trx, row))) continue;
        if (!isMarker(row.hash) && !step.own?.has(row.hash)) gained.push(row.hash);
      }
      if (held.identity === undefined) {
        const named = { identity: step.identity ?? freshIdentity(), mark: step.mark ?? nextMark(undefined) };
        await ForgottenLedger.writeNames(trx, named.identity, named.mark);
        return { gained, identity: named.identity, mark: named.mark };
      }
      // A late store commit never lowers the store's mark.
      const mark = step.mark === undefined ? held.mark! : higherMark(held.mark!, step.mark);
      if (mark !== held.mark) await ForgottenLedger.setMark(trx, held.mark!, mark);
      return { gained, identity: held.identity, mark };
    });
    for (const hash of done.gained) this.broughtBack.add(hash);
    return { identity: done.identity, mark: done.mark };
  }

  /**
   * Sets a side's state mark from the value read under the lock to a new one: an update by equality, never a
   * comparison in SQL.
   *
   * @throws {ForgottenLedgerError} `LEDGER_UNAVAILABLE` when it does not change exactly one row: the lock was not held.
   */
  private static async setMark(trx: StorageAdapter, from: string, to: string): Promise<void> {
    const result = await trx.run(`UPDATE agentos_learning_forgotten SET forgotten_at = ? WHERE hash = '${STATE_MARKER}' AND forgotten_at = ?`, [to, from]);
    if (result.changes !== 1) throw unavailable();
  }

  /**
   * Refuses a side, read under its lock, that no longer holds this handle's identity (the database was replaced
   * under the open handle), or that holds the marker of a key the handle was not given.
   */
  private async checkHeld(side: LedgerSide): Promise<void> {
    if (side.identity !== this.identity) throw identityMismatch();
    this.givenMarkers ??= Promise.all(this.keys.map((key) => ForgottenLedger.keyMarker(key))).then((markers) => new Set(markers));
    const given = await this.givenMarkers;
    for (const hash of side.rows.keys()) if (hash.startsWith(KEY_MARKER_PREFIX) && !given.has(hash)) throw keyRequired();
  }

  /**
   * Runs one step of this handle's work on rows after the steps before it, and writes the line of a refusal it throws.
   * On a PostgreSQL store the step holds the store's write barrier exclusively ({@link exclusively}), taken once the
   * step's turn in the handle's queue has come. A step started by work that already holds the barrier runs at once, on
   * that holder's transaction, without waiting for the queue: a queued step is waiting for the barrier the holder has.
   *
   * @param alone - Whether the step must hold the barrier exclusively: a tombstone's write. Such a step started by
   *   work that holds the barrier shared is refused before it writes anything.
   */
  private step<T>(work: () => Promise<T>, alone = false): Promise<T> {
    const held = this.heldBarrier();
    let run: Promise<T>;
    if (held !== undefined) {
      run = alone ? this.exclusively(work) : work();
    } else {
      run = this.queue.then(() => this.exclusively(work));
      this.queue = run.then(
        () => undefined,
        () => undefined,
      );
    }
    return run.catch((error: unknown) => {
      logRefusal(error);
      throw error;
    });
  }

  /**
   * Unites the two sides, and writes a tombstone when one is given: the copy's transaction, then the store's, never one
   * inside the other. The deleted-trace markers are left to {@link markTracesDeleted} and {@link reconcile}.
   *
   * 1. The store's rows and state are read with plain reads.
   * 2. In the copy's transaction, under its lock, the copy is read; both sides must hold this handle's identity and no
   *    key marker it was not given. The rows of either side go to the copy, and the mark is decided: the higher of the
   *    two, advanced once when a side holds a tombstone the other lacks without holding the strictly higher mark (a
   *    row written outside the ledger), and once more for the tombstone written. `inCopy` then runs in the same
   *    transaction, so what it changes in the copy commits with the rows or not at all.
   * 3. In the store's transaction, under its lock, the store is read again and gains the rows it lacks; its state is
   *    set to the higher of its own and the decided mark.
   *
   * With no copy the store's transaction does it all, and `inCopy` does not run.
   */
  private async unite(write?: {
    /** The tombstones of one logical write: the state mark advances once for them. */
    tombstones: readonly LedgerRow[];
    markers: readonly LedgerRow[];
    /** A change to the copy's own tables, in the copy's transaction. */
    inCopy?: (trx: StorageAdapter) => Promise<void>;
  }): Promise<{ written: ReadonlySet<string>; identity: string; mark: string }> {
    const copy = this.copy;
    const tombstones = write?.tombstones ?? [];
    const added = write ? [...write.markers, ...tombstones] : [];
    const own = new Set(tombstones.map((row) => row.hash));
    if (!copy) {
      return locked('store', this.primary, async (trx) => {
        const held = sideOf(await ForgottenLedger.rowsOf(trx));
        await this.checkHeld(held);
        const written = new Set<string>();
        let mark = held.mark!;
        for (const row of added) {
          if (held.rows.has(row.hash)) continue;
          const inserted = await ForgottenLedger.insert(trx, row);
          if (own.has(row.hash) && inserted) written.add(row.hash);
        }
        if (tombstones.length > 0) {
          mark = nextMark(mark);
          await ForgottenLedger.setMark(trx, held.mark!, mark);
        }
        return { written, identity: held.identity!, mark };
      });
    }
    const store = sideOf(await ForgottenLedger.rowsOf(this.primary));
    await this.checkHeld(store);
    const plan = await locked('copy', copy, async (trx) => {
      const held = sideOf(await ForgottenLedger.rowsOf(trx));
      await this.checkHeld(held);
      checkAgreement(store, held);
      const union = new Map<string, LedgerRow>([...held.rows, ...store.rows]);
      let mark = higherMark(store.mark!, held.mark!);
      if (foundOutside(store, held)) mark = nextMark(mark);
      const written = new Set<string>();
      for (const row of tombstones) if (!store.rows.has(row.hash) || !held.rows.has(row.hash)) written.add(row.hash);
      // A row either side already holds keeps its row and its time.
      for (const row of added) if (!union.has(row.hash)) union.set(row.hash, row);
      if (tombstones.length > 0) mark = nextMark(mark);
      for (const row of markersFirst(union.values())) if (!held.rows.has(row.hash)) await ForgottenLedger.insert(trx, row);
      if (mark !== held.mark) await ForgottenLedger.setMark(trx, held.mark!, mark);
      await write?.inCopy?.(trx);
      return { written, mark, rows: [...union.values()] };
    });
    const done = await this.writeStore({ identity: this.identity, mark: plan.mark, rows: plan.rows, own, named: true });
    return { written: plan.written, ...done };
  }

  /** Writes a side's identity row and state row. */
  private static async writeNames(trx: StorageAdapter, identity: string, mark: string): Promise<void> {
    await ForgottenLedger.insert(trx, { hash: IDENTITY_MARKER, namespace: '', forgotten_at: identity });
    await ForgottenLedger.insert(trx, { hash: STATE_MARKER, namespace: '', forgotten_at: mark });
  }

  /** SHA-256, or HMAC-SHA-256 with a key, over the canonical JSON `[namespace, kind, id]`, as lowercase hex. */
  static hash(namespace: string, subject: SuppressionSubject, key?: TombstoneKey): Promise<string> {
    const text = canonicalJson([namespace, subject.kind, subject.id]);
    return key === undefined ? sha256Hex(text) : hmacSha256Hex(key, text);
  }

  /** `k1:` and the first 16 hex characters of SHA-256 over the key's bytes. */
  static async keyMarker(key: TombstoneKey): Promise<string> {
    return `${KEY_MARKER_PREFIX}${(await sha256OfKey(key)).slice(0, 16)}`;
  }

  /**
   * Writes the tombstone and state mark in one transaction per side, copy first. A keyed write includes both the
   * key marker and a receipt linking the tombstone hash to that marker. `written` is false when both sides already
   * held the tombstone. The state mark advances for every write.
   * Rejects when either side's transaction fails: a caller deletes nothing without the tombstone in both.
   *
   * With `dropCorrectionsOf`, the copy's kept corrections filed under those keys are deleted in the tombstone's own
   * write to the copy, before any row of the store: a tombstone the copy refuses deletes none of them. The result
   * then says how many went (`correctionsDropped`, 0 with no copy).
   *
   * @throws {TypeError} For a subject with another kind or no id, or a key that is not a non-empty string.
   * @throws {ForgottenLedgerError} `LEDGER_IDENTITY_MISMATCH` when a side no longer holds the ledger's identity,
   *   `LEDGER_STATE_INVALID` when a side's identity or state row is damaged, `KEY_REQUIRED` for a key marker of a key
   *   the handle was not given; nothing is written. `LEDGER_UNAVAILABLE` when a side's write lock is held by another
   *   connection past the driver's wait: the message names that side, whose transaction wrote nothing. A refusal of the
   *   store comes after the copy's transaction committed, so the copy holds the tombstone (and `isForgotten` reads
   *   it) while the store does not; the call can be made again, and `reconcile()` copies it to the store.
   */
  async markForgotten(
    subject: SuppressionSubject,
    options: { dropCorrectionsOf?: readonly string[] } = {},
  ): Promise<{ form: 'keyed' | 'unkeyed'; written: boolean; correctionsDropped?: number }> {
    const who = checked(subject);
    const keys: unknown = options?.dropCorrectionsOf;
    if (keys !== undefined && (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string' || key === ''))) {
      throw new TypeError('ForgottenLedger.markForgotten: each key of dropCorrectionsOf must be a non-empty string');
    }
    const dropOf = keys === undefined ? undefined : [...new Set(keys as string[])];
    const { form, written, correctionsDropped } = await this.markTogether([who], dropOf ?? []);
    return dropOf === undefined ? { form, written: written[0]! } : { form, written: written[0]!, correctionsDropped };
  }

  /**
   * Writes the tombstones of several subjects as one write: one transaction on the copy, which holds all of them or
   * none, and then one on the store, as {@link markForgotten} writes one. The state mark advances once. The copy's kept
   * corrections filed under `dropCorrectionsOf`, and those filed under any conversation key of one of the subjects
   * (whichever agent's), read under the copy's lock, go in the copy's same transaction. A deletion of a person with the
   * sessions linked to them writes their tombstones so before it deletes anything: once the copy has committed, every
   * subject of the set is forgotten (`reconcile()` brings a store that missed its write up to date), and a copy that
   * refuses the write leaves every subject as it was.
   *
   * @returns The form, and for each subject, in order, whether either side lacked its tombstone before.
   * @throws {TypeError} For a subject with another kind or no id, or a key that is not a non-empty string.
   * @throws {ForgottenLedgerError} As {@link markForgotten}.
   * @internal
   */
  async markForgottenTogether(
    subjects: readonly SuppressionSubject[],
    options: { dropCorrectionsOf?: readonly string[] } = {},
  ): Promise<{ form: 'keyed' | 'unkeyed'; written: boolean[]; correctionsDropped: number }> {
    const who = subjects.map(checked);
    const keys: unknown = options?.dropCorrectionsOf ?? [];
    if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string' || key === '')) {
      throw new TypeError('ForgottenLedger.markForgottenTogether: each key of dropCorrectionsOf must be a non-empty string');
    }
    return this.markTogether(who, [...new Set(keys as string[])], true);
  }

  /** The write of {@link markForgotten} and {@link markForgottenTogether}, for subjects already checked. */
  private async markTogether(
    who: readonly SuppressionSubject[],
    dropOf: readonly string[],
    ofSubjects = false,
  ): Promise<{ form: 'keyed' | 'unkeyed'; written: boolean[]; correctionsDropped: number }> {
    const current = this.keys[0];
    const forgottenAt = new Date().toISOString();
    const marker: LedgerRow | undefined =
      current === undefined ? undefined : { hash: await ForgottenLedger.keyMarker(current), namespace: '', forgotten_at: forgottenAt };
    const tombstones: LedgerRow[] = [];
    for (const subject of who) {
      const hash = await ForgottenLedger.hash('', subject, current);
      if (!tombstones.some((row) => row.hash === hash)) tombstones.push({ hash, namespace: '', forgotten_at: forgottenAt });
    }
    const markers: LedgerRow[] = marker
      ? [marker, ...tombstones.map((row) => ({ hash: `${KEYED_RECEIPT_PREFIX}${row.hash}`, namespace: '', forgotten_at: marker.hash }))]
      : [];
    let dropped = 0;
    const inCopy =
      dropOf.length > 0 || ofSubjects
        ? async (trx: StorageAdapter) => {
            const keys = new Set(dropOf);
            if (ofSubjects) {
              // Read under the copy's lock, so a correction filed before the tombstones' write goes with them.
              for (const row of await trx.all<{ scope_id: string }>('SELECT DISTINCT scope_id FROM memory_corrections')) {
                const owner = parseConversationScopeKey(row.scope_id)?.subject;
                if (owner === undefined || owner.kind === 'operator') continue;
                if (who.some((subject) => subject.kind === owner.kind && subject.id === owner.id)) keys.add(row.scope_id);
              }
            }
            if (keys.size > 0) dropped = await deleteKept(trx, 'scope_id', [...keys]);
          }
        : undefined;
    const { written } = await this.step(() => this.unite({ tombstones, markers, inCopy }), true);
    const hashes = await Promise.all(who.map((subject) => ForgottenLedger.hash('', subject, current)));
    return { form: current === undefined ? 'unkeyed' : 'keyed', written: hashes.map((hash) => written.has(hash)), correctionsDropped: dropped };
  }

  /**
   * Records traces as deleted for good: one marker row `t1:<trace id>` each, with an empty namespace, written to the
   * copy first and then to the store, each side in a transaction of its own under its lock. A marker is no tombstone:
   * `size()`, `countNotOf()` and the checks of a subject leave it out, and the state mark does not rise. The copy's
   * kept corrections of those traces are deleted in the same write to the copy, so a correction deleted later is never
   * filed again. With `keep`, the correction that replaces them is kept in that same write ({@link keepCorrection}):
   * the copy holds both or neither. A trace already marked keeps its row.
   *
   * @throws {TypeError} When a trace id is not a non-empty string, `keep` is not a kept correction, or `keep` names a
   *   trace the same call marks deleted: nothing is written.
   * @throws {ForgottenLedgerError} When a side no longer holds the ledger's identity, or holds the marker of a key the
   *   handle was not given; or what a side's write threw. Nothing is marked in the store unless the copy holds the
   *   marker.
   * @throws Error when `keep` is filed under the key of a person the copy holds a tombstone of, read under the copy's
   *   lock: a deletion of the person that wrote its tombstone first leaves none of their words in the copy, and
   *   nothing is written.
   */
  async markTracesDeleted(traceIds: readonly string[], options: { keep?: KeptCorrection } = {}): Promise<void> {
    const ids = checkedTraceIds(traceIds, 'markTracesDeleted');
    const keep = options?.keep === undefined ? undefined : checkedKept(options.keep);
    if (keep && ids.includes(keep.traceId)) {
      throw new TypeError('ForgottenLedger.markTracesDeleted: the correction kept cannot be one of the traces marked deleted');
    }
    if (ids.length === 0) {
      if (keep) await this.keepCorrection(keep);
      return;
    }
    const at = new Date().toISOString();
    const markers = ids.map((id): LedgerRow => ({ hash: `${DELETED_TRACE_PREFIX}${id}`, namespace: '', forgotten_at: at }));
    /** Writes the markers a side lacks, under its lock, once the side is checked. */
    const write = async (trx: StorageAdapter): Promise<void> => {
      await this.checkHeld(sideOf(await ForgottenLedger.rowsOf(trx)));
      const held = await ForgottenLedger.deletedTraceIdsIn(trx, ids);
      for (const row of markers) if (!held.has(row.hash)) await ForgottenLedger.insert(trx, row);
    };
    const copy = this.copy;
    await this.step(async () => {
      if (copy) {
        await locked('copy', copy, async (trx) => {
          if (keep) await this.refuseKeptOfForgotten(trx, keep);
          await write(trx);
          await deleteKept(trx, 'trace_id', ids);
          if (keep) await trx.run(KEEP_CORRECTION, [keep.traceId, keep.scopeId, keep.text, Math.trunc(keep.createdAt)]);
        });
      }
      await locked('store', this.primary, write);
    });
  }

  /**
   * The ids of the traces either side records as deleted ({@link markTracesDeleted}), each once and in no set order;
   * with `among`, only those of the ids given. Read from both sides, so a store put back from an older backup still
   * knows them before `reconcile()` copies them back.
   */
  async deletedTraceIds(among?: readonly string[]): Promise<string[]> {
    const found = new Set<string>();
    const sides = this.copy ? [this.primary, this.copy] : [this.primary];
    const keep = (rows: ReadonlyArray<{ hash: string }>) => {
      for (const row of rows) if (row.hash.startsWith(DELETED_TRACE_PREFIX)) found.add(row.hash.slice(DELETED_TRACE_PREFIX.length));
    };
    if (among === undefined) {
      for (const side of sides) {
        keep(await side.all<{ hash: string }>(`SELECT hash FROM agentos_learning_forgotten WHERE hash LIKE '${DELETED_TRACE_PREFIX}%'`));
      }
      return [...found];
    }
    const ids = checkedTraceIds(among, 'deletedTraceIds');
    for (const side of sides) keep([...(await ForgottenLedger.deletedTraceIdsIn(side, ids))].map((hash) => ({ hash })));
    return [...found];
  }

  /**
   * Keeps a correction's text in the copy, in its own table, under the id of the trace it was filed as: a row kept
   * again under the same id holds what the later call gave. A ledger with no copy keeps nothing, as nothing it holds
   * outlives a restore of the store.
   *
   * @throws {TypeError} When a field is missing or of another type.
   * @throws {ForgottenLedgerError} When the copy no longer holds the ledger's identity; or what the copy's write threw.
   * @throws Error when the row is filed under the key of a person the copy holds a tombstone of; nothing is kept.
   */
  async keepCorrection(row: KeptCorrection): Promise<void> {
    const { traceId, scopeId, text, createdAt } = checkedKept(row);
    const copy = this.copy;
    if (!copy) return;
    await this.step(() =>
      locked('copy', copy, async (trx) => {
        await this.checkHeld(sideOf(await ForgottenLedger.rowsOf(trx)));
        await this.refuseKeptOfForgotten(trx, { traceId, scopeId, text, createdAt });
        await trx.run(KEEP_CORRECTION, [traceId, scopeId, text, Math.trunc(createdAt)]);
      }),
    );
  }

  /** The traces of one key whose correction's text the copy keeps, by id; none with no copy. */
  async correctionsOf(scopeId: string): Promise<Array<{ traceId: string }>> {
    if (!this.copy) return [];
    const rows = await this.copy.all<{ trace_id: string }>('SELECT trace_id FROM memory_corrections WHERE scope_id = ? ORDER BY trace_id', [scopeId]);
    return rows.map((row) => ({ traceId: row.trace_id }));
  }

  /** Every correction whose text the copy keeps, or with `scopeId` those of one key; none with no copy. */
  async keptCorrections(scopeId?: string): Promise<KeptCorrection[]> {
    if (!this.copy) return [];
    const rows = await this.copy.all<{ trace_id: string; scope_id: string; text: string; created_at: number | string }>(
      scopeId === undefined
        ? 'SELECT trace_id, scope_id, text, created_at FROM memory_corrections ORDER BY trace_id'
        : 'SELECT trace_id, scope_id, text, created_at FROM memory_corrections WHERE scope_id = ? ORDER BY trace_id',
      scopeId === undefined ? [] : [scopeId],
    );
    return rows.map((row) => ({ traceId: row.trace_id, scopeId: row.scope_id, text: row.text, createdAt: Number(row.created_at) }));
  }

  /**
   * Deletes the copy's kept corrections of the given traces.
   *
   * @returns How many went; 0 with no copy.
   * @throws {TypeError} When a trace id is not a non-empty string.
   */
  async dropCorrections(traceIds: readonly string[]): Promise<number> {
    const ids = checkedTraceIds(traceIds, 'dropCorrections');
    const copy = this.copy;
    if (!copy || ids.length === 0) return 0;
    return this.step(() =>
      locked('copy', copy, async (trx) => {
        await this.checkHeld(sideOf(await ForgottenLedger.rowsOf(trx)));
        return deleteKept(trx, 'trace_id', ids);
      }),
    );
  }

  /**
   * Whether either ledger holds a tombstone of the subject: every form, every namespace.
   *
   * @throws {TypeError} For a subject with another kind or no id.
   */
  async isForgotten(subject: SuppressionSubject): Promise<boolean> {
    const forms = await this.forms(checked(subject));
    const statement = `SELECT hash FROM agentos_learning_forgotten WHERE hash IN (${forms.map(() => '?').join(', ')})`;
    if ((await this.primary.get<{ hash: string }>(statement, forms)) != null) return true;
    return this.copy !== undefined && (await this.copy.get<{ hash: string }>(statement, forms)) != null;
  }

  /**
   * What the ledger says of a subject, for a write or a read of their memory: `forgotten` when either side holds a
   * tombstone of theirs in any form ({@link isForgotten}); `unknown` when neither does and a side holds the marker of a
   * key this handle was not given ({@link holdsUnknownKey}); `clear` otherwise. Read fresh from both sides on every
   * call; inside a holder of the store's write barrier the store's side is read in the holder's transaction.
   *
   * @throws {TypeError} For a subject with another kind or no id.
   * @internal
   */
  async suppressionOf(subject: SuppressionSubject): Promise<Suppression> {
    if (await this.isForgotten(subject)) return 'forgotten';
    return (await this.holdsUnknownKey()) ? 'unknown' : 'clear';
  }

  /**
   * Whether either side holds the marker of a tombstone key this handle was not given, as after another process wrote
   * a tombstone with a new key. A tombstone written with that key cannot be matched here, so no subject can be told
   * from a forgotten one until the handle is opened again with the key.
   *
   * @internal
   */
  async holdsUnknownKey(): Promise<boolean> {
    this.givenMarkers ??= Promise.all(this.keys.map((key) => ForgottenLedger.keyMarker(key))).then((markers) => new Set(markers));
    const given = await this.givenMarkers;
    const statement = `SELECT hash FROM agentos_learning_forgotten WHERE hash LIKE '${KEY_MARKER_PREFIX}%'`;
    for (const side of this.copy ? [this.primary, this.copy] : [this.primary]) {
      for (const { hash } of await side.all<{ hash: string }>(statement)) {
        if (hash.startsWith(KEY_MARKER_PREFIX) && !given.has(hash)) return true;
      }
    }
    return false;
  }

  /**
   * Fills missing rows in both directions, the deleted-trace markers included, and leaves both sides at the higher state
   * mark; it never lowers one. A
   * tombstone one side holds without holding the higher mark was written outside the ledger, and raises the mark
   * once. `added` lists the tombstones brought back into the primary since the last `reconcile()` on this handle, its
   * own and those of an open, a deletion or a state read on the way, markers and a deletion's own tombstone left out.
   * With no copy there is nothing to bring back.
   *
   * @throws {ForgottenLedgerError} `KEY_REQUIRED` when a side holds the marker of a key this handle was not given, as
   *   after another process wrote a tombstone with a new key, with a copy or without one: a tombstone written with that
   *   key cannot be matched here, so nothing that relies on this step (a re-application, an export's replay) goes on.
   */
  async reconcile(): Promise<{ added: string[] }> {
    return this.step(async () => {
      if (this.copy) {
        await this.unite();
        await this.uniteDeletedTraces(this.copy);
      } else if (await this.holdsUnknownKey()) {
        // A side read under the lock is checked for such a marker by the copy's step; with no copy, here.
        throw keyRequired();
      }
      const added = [...this.broughtBack];
      this.broughtBack.clear();
      return { added };
    });
  }

  /**
   * Brings both sides up to date, as `reconcile()` does, and returns the ledger's identity and the state mark the
   * store holds after it: two strings, and nothing else. Read fresh from storage on every call.
   *
   * @throws {ForgottenLedgerError} `LEDGER_IDENTITY_MISMATCH` when a side no longer holds the identity the open found
   *   (its database was replaced under the open handle), `LEDGER_STATE_INVALID` when a side's rows are damaged.
   *
   * @example
   * const { identity, mark } = await ledger.readState();
   * // Two marks of one identity: equal means no tombstone was written between the two reads.
   */
  async readState(): Promise<Readonly<{ identity: string; mark: string }>> {
    return this.step(async () => {
      const { identity, mark } = await this.unite();
      return Object.freeze({ identity, mark });
    });
  }

  /** How many tombstones either ledger holds, markers aside: 0 for a store that has forgotten nobody. */
  async size(): Promise<number> {
    const hashes = new Set<string>();
    for (const adapter of this.copy ? [this.primary, this.copy] : [this.primary]) {
      for (const row of await ForgottenLedger.rowsOf(adapter)) if (!isMarker(row.hash)) hashes.add(row.hash);
    }
    return hashes.size;
  }

  /**
   * A digest of everything a replay of this ledger reads: every row of each side (tombstones, key, namespace and
   * deleted-trace markers, the identity and the state mark) and every correction the copy keeps. While the digest is
   * the one a replay of the store left, the store holds nothing more for a replay to delete or file again, so an export
   * that finds it reads the store as it is. Reads only: on a PostgreSQL store inside a holder of its write barrier,
   * the store's side is read in the holder's transaction.
   *
   * @internal
   */
  async replayInputs(): Promise<string> {
    const byHash = (a: LedgerRow, b: LedgerRow): number => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0);
    const sides: string[][][] = [];
    for (const adapter of this.copy ? [this.primary, this.copy] : [this.primary]) {
      const rows = await adapter.all<LedgerRow>('SELECT hash, namespace, forgotten_at FROM agentos_learning_forgotten');
      sides.push(rows.sort(byHash).map((row) => [row.hash, row.namespace, String(row.forgotten_at)]));
    }
    const kept = (await this.keptCorrections()).map((row) => [row.traceId, row.scopeId, row.text, String(row.createdAt)]);
    return sha256Hex(JSON.stringify({ sides, kept }));
  }

  /**
   * How many tombstones of either ledger, markers aside, are none of this subject's forms.
   *
   * @throws {TypeError} For a subject with another kind or no id.
   */
  async countNotOf(subject: SuppressionSubject): Promise<number> {
    const own = new Set(await this.forms(checked(subject)));
    const others = new Set<string>();
    for (const adapter of this.copy ? [this.primary, this.copy] : [this.primary]) {
      for (const row of await ForgottenLedger.rowsOf(adapter)) {
        if (!isMarker(row.hash) && !own.has(row.hash)) others.add(row.hash);
      }
    }
    return others.size;
  }

  /**
   * Every hash a tombstone of the subject can have. Per namespace: the keyed form under each key, the unkeyed form,
   * and for a user the learning layer's form, SHA-256 over the canonical JSON `[namespace, id]`. A session has no
   * two-element form, so a session's id never matches a user's tombstone.
   */
  private async forms(subject: SuppressionSubject): Promise<string[]> {
    const forms = new Set<string>();
    for (const namespace of this.namespaces) {
      for (const key of this.keys) forms.add(await ForgottenLedger.hash(namespace, subject, key));
      forms.add(await ForgottenLedger.hash(namespace, subject));
      if (subject.kind === 'user') forms.add(await sha256Hex(canonicalJson([namespace, subject.id])));
    }
    return [...forms];
  }

  /**
   * Refuses a kept correction filed under the key of a person whose tombstone the copy holds, read in the copy's own
   * transaction: a deletion writes its tombstone there first, with the person's kept rows deleted in the same write, so
   * a correction that reaches the copy after it writes nothing of theirs back.
   */
  private async refuseKeptOfForgotten(trx: StorageAdapter, row: KeptCorrection): Promise<void> {
    const owner = parseConversationScopeKey(row.scopeId)?.subject;
    if (owner === undefined || owner.kind === 'operator' || typeof owner.id !== 'string' || owner.id === '') return;
    const forms = await this.forms({ kind: owner.kind, id: owner.id });
    const held = await trx.get<{ hash: string }>(
      `SELECT hash FROM agentos_learning_forgotten WHERE hash IN (${forms.map(() => '?').join(', ')})`,
      forms,
    );
    if (held != null) throw new Error("ForgottenLedger: the correction's person is forgotten; nothing of theirs is kept");
  }

  /** The hashes of the deleted-trace markers a side holds of the given ids. */
  private static async deletedTraceIdsIn(adapter: StorageAdapter, ids: readonly string[]): Promise<Set<string>> {
    const hashes = ids.map((id) => `${DELETED_TRACE_PREFIX}${id}`);
    const held = new Set<string>();
    for (let at = 0; at < hashes.length; at += IN_BATCH) {
      const slice = hashes.slice(at, at + IN_BATCH);
      const rows = await adapter.all<{ hash: string }>(
        `SELECT hash FROM agentos_learning_forgotten WHERE hash IN (${slice.map(() => '?').join(', ')})`,
        slice,
      );
      for (const row of rows) held.add(row.hash);
    }
    return held;
  }

  /** A side's deleted-trace markers, by hash. */
  private static async deletedTraceRowsOf(adapter: StorageAdapter): Promise<Map<string, LedgerRow>> {
    const rows = await adapter.all<LedgerRow>(
      `SELECT hash, namespace, forgotten_at FROM agentos_learning_forgotten WHERE hash LIKE '${DELETED_TRACE_PREFIX}%'`,
    );
    return new Map(rows.filter((row) => row.hash.startsWith(DELETED_TRACE_PREFIX)).map((row) => [row.hash, row]));
  }

  /**
   * Copies the deleted-trace markers each side lacks from the other: the copy's transaction first, then the store's,
   * each under its lock and holding the handle's identity.
   */
  private async uniteDeletedTraces(copy: StorageAdapter): Promise<void> {
    const ofStore = await ForgottenLedger.deletedTraceRowsOf(this.primary);
    const ofCopy = await locked('copy', copy, async (trx) => {
      await this.checkHeld(sideOf(await ForgottenLedger.rowsOf(trx)));
      const held = await ForgottenLedger.deletedTraceRowsOf(trx);
      for (const [hash, row] of ofStore) if (!held.has(hash)) await ForgottenLedger.insert(trx, row);
      return held;
    });
    await locked('store', this.primary, async (trx) => {
      await this.checkHeld(sideOf(await ForgottenLedger.rowsOf(trx)));
      const held = await ForgottenLedger.deletedTraceRowsOf(trx);
      for (const [hash, row] of ofCopy) if (!held.has(hash)) await ForgottenLedger.insert(trx, row);
    });
  }

  /** Writes one row; false when the table already held its hash. */
  private static async insert(adapter: StorageAdapter, row: LedgerRow): Promise<boolean> {
    const result = await adapter.run(INSERT_ROW, [row.hash, row.namespace, row.forgotten_at]);
    return result.changes > 0;
  }

  /**
   * Every row of a ledger, markers included, the deleted-trace markers aside: they grow with every correction, and no
   * step but the ones that write or copy them ({@link markTracesDeleted}, {@link reconcile}) reads them.
   */
  private static async rowsOf(adapter: StorageAdapter): Promise<LedgerRow[]> {
    const rows = await adapter.all<LedgerRow>(
      `SELECT hash, namespace, forgotten_at FROM agentos_learning_forgotten WHERE hash NOT LIKE '${DELETED_TRACE_PREFIX}%'`,
    );
    // A copied keyed tombstone must never precede the marker that requires its key on the next open.
    return rows.sort((a, b) => Number(isMarker(b.hash)) - Number(isMarker(a.hash)));
  }
}
