import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { WriteChains } from '../../cognition/learning/writeChains.js';
import { memoryLog } from '../../cognition/memory/log.js';
import { Brain, sqliteResourceIdentity } from '../../cognition/memory/retrieval/store/Brain.js';
import { serializeTransactionsOn } from '../../cognition/memory/retrieval/store/adapterTransactionLock.js';
import {
  CONVERSATION_SCOPE,
  parseConversationScopeKey,
} from '../../cognition/memory/retrieval/store/conversationScopeKey.js';
import { ensureSecureDelete } from '../../cognition/memory/suppression/backendAdmission.js';
import { valid } from '../../core/logging/events.js';
import { WikiMemoryError, type WikiMemoryErrorCode } from './wikiMemoryError.js';

export const WIKI_BRAIN_PREFIX = 'wiki:v1:';

export function encodeWikiBrainId(cognitiveBrainId: string): string {
  let encoded = WIKI_BRAIN_PREFIX;
  for (let at = 0; at < cognitiveBrainId.length; at += 1) {
    encoded += cognitiveBrainId.charCodeAt(at).toString(16).padStart(4, '0');
  }
  return encoded;
}

function refuse(code: WikiMemoryErrorCode, message: string): never {
  memoryLog.warn('memory.wiki_refused', { code });
  throw new WikiMemoryError(code, message);
}

export function resolveWikiBrainId(input: {
  explicit?: string;
  cognitiveBrainId?: string;
  solo?: { kind: 'path'; derivedId: string } | { kind: 'adapter' };
}): string {
  if (input.explicit !== undefined) {
    const id = input.explicit;
    if (typeof id !== 'string' || id.trim() === '' || id.includes('\0') || Buffer.from(id).toString('utf8') !== id) {
      refuse('WIKI_STORE_INVALID', 'wiki.store.brainId must be a non-blank string that can be stored as text');
    }
    return id;
  }
  if (input.cognitiveBrainId !== undefined) return encodeWikiBrainId(input.cognitiveBrainId);
  if (input.solo?.kind === 'path') return input.solo.derivedId;
  return refuse('WIKI_BRAIN_ID_REQUIRED', 'wiki.store.brainId is required for an adapter without a cognitive Brain');
}

export function assertNoBrainCollision(input: {
  wikiBrainId: string;
  others: ReadonlyArray<{ id: string; cognition: boolean }>;
}): void {
  const { wikiBrainId, others } = input;
  const collision = others.find(({ id }) => id === wikiBrainId);
  if (!collision) return;
  const word = (id: string): string => valid('word', id) ? id : 'unrepresentable';
  memoryLog.warn('memory.wiki_refused', {
    code: 'WIKI_BRAIN_COLLISION',
    wikiBrainId: word(wikiBrainId),
    otherBrainId: word(collision.id),
  });
  const remedy = 'choose a distinct wiki.store.brainId' + (collision.cognition
    ? ', or give cognitive memory a distinct Brain with learning.agentKey (or memory.store.brainId on an adapter store)'
    : '');
  throw new WikiMemoryError(
    'WIKI_BRAIN_COLLISION',
    'wiki.store.brainId ' + JSON.stringify(wikiBrainId) + ' equals ' + JSON.stringify(collision.id) +
      ' opened by this agent on the same adapter; ' + remedy + '.',
  );
}

export interface WikiStoreLease {
  readonly adapter: StorageAdapter;
  readonly key: string;
  readonly ownership: 'owned' | 'borrowed';
  readonly wikiBrain: Brain;
  readonly cognitiveBrain?: Brain;
  close(): Promise<void>;
}

/** Detects conversation data that would be left behind by the selected wiki Brain. */
export async function assertNotStranded({ lease, agentId }: { lease: WikiStoreLease; agentId: string }): Promise<void> {
  const { adapter, wikiBrain, cognitiveBrain } = lease;
  const tables = wikiBrain.tables;
  const scopes = await adapter.all<{ brain_id: string }>(
    `SELECT DISTINCT brain_id FROM ${tables.memory_scopes} WHERE scope = ? AND agent_id = ?`,
    [CONVERSATION_SCOPE, agentId],
  );
  const brains = new Set(scopes.map(({ brain_id }) => brain_id));
  if (brains.has(wikiBrain.brainId)) return;

  const agentPart = (agentId.length + ':' + agentId + ':').replace(/[!%_]/g, '!$&');
  for (const kind of ['u', 's', 'o']) {
    const pages = await adapter.all<{ brain_id: string; scope_id: string }>(
      `SELECT DISTINCT brain_id, scope_id FROM ${tables.memory_pages} WHERE scope = ? AND scope_id LIKE ? ESCAPE '!'`,
      [CONVERSATION_SCOPE, 'c1:' + kind + ':' + agentPart + '%'],
    );
    for (const row of pages) {
      if (parseConversationScopeKey(row.scope_id)?.agentId === agentId) brains.add(row.brain_id);
    }
  }
  if (brains.size === 0 || brains.has(wikiBrain.brainId)) return;

  const target = JSON.stringify(wikiBrain.brainId);
  if (brains.size > 1) {
    const locations = [...brains].sort().map((id) => JSON.stringify(id)).join(', ');
    refuse('WIKI_BRAIN_STRANDED', 'wiki.store resolves to Brain ' + target +
      ', but this agent has conversation scopes or pages in Brains ' + locations +
      '. Set wiki.store.brainId to the Brain you intend to use.');
  }

  const [oldId] = brains;
  const existing = JSON.stringify(oldId);
  const cognitiveRemedy = cognitiveBrain?.brainId === oldId
    ? ' and give cognitive memory a distinct Brain with learning.agentKey (or memory.store.brainId on an adapter store)'
    : '';
  refuse('WIKI_BRAIN_STRANDED', 'wiki.store resolves to Brain ' + target +
    ', but this agent has conversation scopes or pages in Brain ' + existing +
    '; set wiki.store.brainId to ' + existing + cognitiveRemedy + ' to open it in place.');
}

interface WikiStoreInput {
  store: { path: string } | { adapter: StorageAdapter };
  wikiBrainId: string;
  cognitiveBrainId?: string;
}

interface LeasedAdapter {
  adapter: StorageAdapter;
  key: string;
  file?: string;
  /** Set when the adapter was opened by a path lease. */
  openedPath?: string;
  uriParameters?: string;
  users: number;
  closing: boolean;
}

const activeAdapters = new Map<StorageAdapter, LeasedAdapter>();
const ownedPaths = new Map<string, LeasedAdapter>();
const adapterKeys = new WeakMap<StorageAdapter, string>();
let nextAdapter = 0;

// Keep acquisition, initialization, and last release ordered, including two spellings of the same file.
const leaseQueue = new WriteChains();
const LEASE_QUEUE_KEY = 'wiki-adapter-leases';

function keyOf(adapter: StorageAdapter): string {
  let key = adapterKeys.get(adapter);
  if (key === undefined) {
    key = 'wiki-adapter:' + ++nextAdapter;
    adapterKeys.set(adapter, key);
  }
  return key;
}

/** All active handles to one physical file use the key of the first lease. */
function storeKey(adapter: StorageAdapter, file: string | undefined, matches: LeasedAdapter[]): string {
  return matches[0]?.key ?? (file === undefined ? keyOf(adapter) : JSON.stringify(['sqlite-resource', file]));
}

async function resolveFile(file: string): Promise<string> {
  const absolute = path.resolve(file);
  try {
    return await fs.realpath(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = path.dirname(absolute);
    return path.join(await resolveFile(parent), path.basename(absolute));
  }
}

async function sameFile(left: string, right: string): Promise<boolean> {
  if (left === right) return true;
  const [a, b] = await Promise.all([
    fs.stat(left, { bigint: true }).catch(() => undefined),
    fs.stat(right, { bigint: true }).catch(() => undefined),
  ]);
  return a !== undefined && b !== undefined && a.ino !== 0n && a.ino === b.ino && a.dev === b.dev;
}

async function adaptersForFile(file: string): Promise<LeasedAdapter[]> {
  const matches: LeasedAdapter[] = [];
  for (const active of activeAdapters.values()) {
    if (active.file !== undefined && await sameFile(file, active.file)) matches.push(active);
  }
  return matches;
}

function refuseSqlJsFile(): never {
  return refuse(
    'WIKI_STORE_INVALID',
    'wiki.store cannot lease the same SQLite file through multiple adapters when a sql.js adapter can save the database image. Use the same adapter.',
  );
}

/** SQLite exposes native filenames to SQL. The sql.js adapter keeps its persistence filename on the adapter. */
async function fileOf(adapter: StorageAdapter) {
  if (adapter.kind !== 'sqljs') return sqliteResourceIdentity(adapter, '');
  if (!adapter.capabilities.has('persistence')) return null;
  const descriptor = Object.getOwnPropertyDescriptor(adapter, 'filePath');
  if (!descriptor || !('value' in descriptor) || (descriptor.value !== undefined && typeof descriptor.value !== 'string')) {
    return refuse('WIKI_STORE_INVALID', 'wiki.store cannot identify the file used by this sql.js adapter');
  }
  if (!descriptor.value) return null;
  return sqliteResourceIdentity(adapter, await resolveFile(descriptor.value));
}

async function leaseViews(
  connection: LeasedAdapter,
  { wikiBrainId, cognitiveBrainId }: Pick<WikiStoreInput, 'wikiBrainId' | 'cognitiveBrainId'>,
): Promise<WikiStoreLease> {
  if (connection.closing) refuse('WIKI_STORE_INVALID', 'wiki.store could not use a connection that is closing');
  const { adapter, openedPath } = connection;
  const open = (brainId: string): Promise<Brain> => openedPath === undefined
    ? Brain.openWithAdapter(adapter, { brainId })
    : Brain.openSqliteOnAdapter(adapter, openedPath, { brainId });
  const wikiBrain = await open(wikiBrainId);
  const cognitiveBrain = cognitiveBrainId === undefined ? undefined : await open(cognitiveBrainId);

  connection.users += 1;
  activeAdapters.set(adapter, connection);
  let closeTask: Promise<void> | undefined;
  return {
    adapter,
    key: connection.key,
    ownership: openedPath === undefined ? 'borrowed' : 'owned',
    wikiBrain,
    cognitiveBrain,
    close: () => {
      closeTask ??= leaseQueue.run(LEASE_QUEUE_KEY, async () => {
        if (connection.users === 1 && openedPath !== undefined) {
          connection.closing = true;
          await adapter.close();
        }
        connection.users -= 1;
        if (connection.users !== 0) return;
        activeAdapters.delete(adapter);
        for (const [key, owned] of ownedPaths) {
          if (owned === connection) ownedPaths.delete(key);
        }
      }).catch((error: unknown) => {
        closeTask = undefined;
        throw error;
      });
      return closeTask;
    },
  };
}

async function leaseBorrowed(adapter: StorageAdapter, input: WikiStoreInput): Promise<WikiStoreLease> {
  const existing = activeAdapters.get(adapter);
  if (existing) {
    // The host holds the connection and can change its settings between leases: each lease reads it again.
    await ensureSecureDelete(adapter);
    return leaseViews(existing, input);
  }
  const resource = await fileOf(adapter);
  const others = resource ? await adaptersForFile(resource.file) : [];
  if (others.some((other) => adapter.kind === 'sqljs' || other.adapter.kind === 'sqljs')) refuseSqlJsFile();
  // After the refusals, which write nothing: a sql.js adapter saves its whole image after any statement.
  await ensureSecureDelete(adapter);
  serializeTransactionsOn(adapter);
  // Two native connections to one file are one physical store: they share its key, and with it one write barrier.
  return leaseViews({
    adapter, key: storeKey(adapter, resource?.file, others), file: resource?.file, users: 0, closing: false,
  }, input);
}

async function leaseOwned(dbPath: string, input: WikiStoreInput): Promise<WikiStoreLease> {
  const inMemory = dbPath === ':memory:' || dbPath.startsWith('file::memory:');
  const file = inMemory ? undefined : await resolveFile(dbPath);
  const openedPath = dbPath.startsWith('file:') ? dbPath : file ?? dbPath;
  const cached = ownedPaths.get(openedPath);
  if (cached) return leaseViews(cached, input);

  // sql.js writes the entire image at close. Exclude conflicting paths before opening a candidate.
  const matches = file === undefined ? [] : await adaptersForFile(file);
  if (matches.some(({ adapter }) => adapter.kind === 'sqljs')) refuseSqlJsFile();
  const adapter = await resolveStorageAdapter({
    filePath: openedPath,
    priority: matches.length > 0 ? ['better-sqlite3'] : ['better-sqlite3', 'sqljs', 'indexeddb'],
    quiet: true,
  });
  let keep = false;
  try {
    const resource = await sqliteResourceIdentity(adapter, openedPath);
    const others = resource ? await adaptersForFile(resource.file) : [];
    // The native driver can resolve URI spellings after opening. Use its actual file identity.
    if (resource && adapter.kind === 'better-sqlite3') {
      if (others.some((other) => other.adapter.kind === 'sqljs')) refuseSqlJsFile();
      // Connection options choose the adapter to reuse. They do not divide the file's barrier.
      const equivalent = others.find((other) =>
        other.openedPath !== undefined && other.uriParameters === resource.uriParameters,
      );
      if (equivalent) {
        const lease = await leaseViews(equivalent, input);
        ownedPaths.set(openedPath, equivalent);
        return lease;
      }
    }
    await ensureSecureDelete(adapter);
    const connection = {
      adapter,
      key: storeKey(adapter, resource?.file, others),
      file: resource?.file,
      openedPath,
      uriParameters: resource?.uriParameters,
      users: 0,
      closing: false,
    };
    const lease = await leaseViews(connection, input);
    if (resource) ownedPaths.set(openedPath, connection);
    keep = true;
    return lease;
  } finally {
    if (!keep) await adapter.close().catch(() => undefined);
  }
}

/** Opens the wiki and optional cognitive Brain views over one leased adapter. */
export function openWikiStore(input: WikiStoreInput): Promise<WikiStoreLease> {
  const { store, wikiBrainId, cognitiveBrainId } = input;
  return leaseQueue.run(LEASE_QUEUE_KEY, () => {
    assertNoBrainCollision({
      wikiBrainId,
      others: cognitiveBrainId === undefined ? [] : [{ id: cognitiveBrainId, cognition: true }],
    });
    return 'adapter' in store ? leaseBorrowed(store.adapter, input) : leaseOwned(store.path, input);
  });
}
