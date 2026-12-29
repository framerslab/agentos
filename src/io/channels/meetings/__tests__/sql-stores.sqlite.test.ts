import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqlDeliveryFence, SqlEventStore, SqlJobStore, SqlOutbox, SqlRunStore, SqlTranscriptStore, meetingStoresDdl } from '../stores/sql.js';
import { SecretBox } from '../signing.js';
import { DuplicateIdempotencyKeyError, FencedError } from '../stores/types.js';
import { DEFAULT_RUN_LIMITS, type MeetingRunRecord } from '../types.js';
import { meetingStoreContract } from './store-contract.js';
import { fundedRun } from './meeting-funding.contract.js';

const prefix = 'mt_sqlite';
const box = new SecretBox(Buffer.alloc(32, 1));
const openSqlite = (filePath: string): Promise<StorageAdapter> => resolveStorageAdapter({ filePath, priority: ['better-sqlite3'] });
const run = (id: string): MeetingRunRecord => ({ runId: id, ownerRef: 'a', providerName: 'mock', platform: 'google_meet', state: 'requested', keep: 'account', meetingUrl: 'https://meet.google.com/abc-defg-hij', botName: 'Notes', notice: { text: 'n', version: '1', lateArrivalText: 's' }, stopPhrase: 'stop', limits: DEFAULT_RUN_LIMITS, requestedAt: 1, joinAt: 1, billedSeconds: 0, idempotencyKey: `k-${id}` });

meetingStoreContract('shared SQLite contracts', async () => {
  const db = await openSqlite(':memory:');
  await db.exec(meetingStoresDdl(prefix, 'sqlite'));
  const options = { db, tablePrefix: prefix };
  return {
    runs: new SqlRunStore({ ...options, box }),
    jobs: new SqlJobStore(options), transcript: new SqlTranscriptStore(options),
    events: new SqlEventStore(options), outbox: new SqlOutbox(options),
    close: () => db.close(),
  };
});

describe('the SQLite meeting stores on one file shared by two connections', () => {
  let dir: string;
  let first: StorageAdapter;
  let second: StorageAdapter;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'agentos-meetings-'));
    const file = join(dir, 'meetings.sqlite');
    first = await openSqlite(file);
    await first.exec(meetingStoresDdl(prefix, 'sqlite'));
    second = await openSqlite(file);
  });
  afterEach(async () => {
    await second?.close();
    await first?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('leases a due job to one of two connections and records the dispatch for its holder only', async () => {
    const a = new SqlJobStore({ db: first, tablePrefix: prefix });
    const b = new SqlJobStore({ db: second, tablePrefix: prefix });
    await a.schedule({ runId: 'j1', dispatchAt: 0 });
    const taken = await Promise.all([a.lease('m1', 10, 1000), b.lease('m2', 10, 1000)]);
    expect(taken.filter(Boolean).map((job) => job?.runId)).toEqual(['j1']);
    const holder = taken[0] ? 'm1' : 'm2';
    expect(await b.markDispatched('j1', holder === 'm1' ? 'm2' : 'm1', 'w2')).toEqual({ recorded: false, cancelled: false });
    expect(await a.markDispatched('j1', holder, 'w1')).toEqual({ recorded: true, cancelled: false });
    expect(await b.cancel('j1')).toBe('already_dispatched');
    expect((await b.get('j1'))?.workerId).toBe('w1');
  });

  it("numbers one run's events one at a time across both connections and stores a repeated id once", async () => {
    const a = new SqlEventStore({ db: first, tablePrefix: prefix });
    const b = new SqlEventStore({ db: second, tablePrefix: prefix });
    const appended = await Promise.all([1, 2, 3, 4].map((n) => (n % 2 ? a : b).append({ eventId: `c${n}`, runId: 'r1', type: 'bot:usage', at: n })));
    expect(appended.map((event) => event.seq).sort((x, y) => x - y)).toEqual([1, 2, 3, 4]);
    const same = await Promise.all([a, b].map((store) => store.append({ eventId: 'twice', runId: 'r1', type: 'bot:usage', at: 5 })));
    expect(same.filter((event) => event.inserted)).toHaveLength(1);
    expect(same.map((event) => event.seq)).toEqual([5, 5]);
    expect((await b.read('r1', 0)).map((event) => event.eventId).sort()).toEqual(['c1', 'c2', 'c3', 'c4', 'twice']);
  });

  it('makes a run update through one connection wait for and re-read a purge the other connection commits', async () => {
    const runs = new SqlRunStore({ db: first, tablePrefix: prefix, box });
    await runs.insert({ ...run('r1'), state: 'in_call' });
    let entered!: () => void;
    let release!: () => void;
    const locked = new Promise<void>((resolve) => { entered = resolve; });
    const unlock = new Promise<void>((resolve) => { release = resolve; });
    const purging = second.transaction(async (trx) => {
      await trx.run(`UPDATE ${prefix}_run_locks SET fenced_at = ? WHERE run_id = ?`, [1, 'r1']);
      await trx.run(`UPDATE ${prefix}_runs SET state = 'purging' WHERE run_id = ?`, ['r1']);
      entered();
      await unlock;
    });
    await locked;
    const stale = runs.update('r1', { state: 'left' }, 'in_call');
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await purging;
    expect(await stale).toBeUndefined();
    expect((await runs.get('r1'))?.state).toBe('purging');
    await expect(new SqlTranscriptStore({ db: first, tablePrefix: prefix }).appendNext({ runId: 'r1', at: 2, text: 'late' })).rejects.toBeInstanceOf(FencedError);
  });

  it("maps an owner-key conflict to the public error and leaves a run id conflict as SQLite raised it", async () => {
    const runs = new SqlRunStore({ db: first, tablePrefix: prefix, box });
    await runs.insert(run('r1'));
    await expect(new SqlRunStore({ db: second, tablePrefix: prefix, box }).insert({ ...run('r2'), idempotencyKey: 'k-r1' })).rejects.toBeInstanceOf(DuplicateIdempotencyKeyError);
    const sameId = runs.insert({ ...run('r1'), idempotencyKey: 'another' });
    await expect(sameId).rejects.toThrow(/UNIQUE constraint failed/);
    await expect(sameId).rejects.not.toBeInstanceOf(DuplicateIdempotencyKeyError);
  });

  it('pages unfinished funding cleanup and leaves completed history out', async () => {
    const runs = new SqlRunStore({ db: first, tablePrefix: prefix, box });
    for (let index = 0; index < 67; index++) {
      const pending = fundedRun(`pending-${String(index).padStart(3, '0')}`);
      pending.state = 'left'; pending.fundingCleanup = { unbilled: true, complete: false };
      await runs.insert(pending);
    }
    const historical = fundedRun('completed');
    historical.state = 'done'; historical.fundingCleanup = { unbilled: true, complete: true };
    historical.fundingSettlement = { connectedMs: 0, billedSeconds: 0, unbilled: true };
    await runs.insert(historical);
    const peer = new SqlRunStore({ db: second, tablePrefix: prefix, box });
    const page = await peer.listFundingPending(64);
    expect(page).toHaveLength(64);
    expect(page.every((pending) => pending.runId.startsWith('pending-'))).toBe(true);
    expect((await peer.listFundingPending(64, page[63].runId)).map((pending) => pending.runId)).toEqual(['pending-064', 'pending-065', 'pending-066']);
    const index = await first.get<{ sql: string }>(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`, [`idx_${prefix}_funding_pending`]);
    expect(index?.sql).toContain("json_type(funding_cleanup_json, '$.complete') = 'false'");
  });

  it("takes a run that carries no rule for a participant's stop on a file made before the column", async () => {
    await first.exec(`ALTER TABLE ${prefix}_runs DROP COLUMN on_participant_stop`);
    const runs = new SqlRunStore({ db: first, tablePrefix: prefix, box });
    await runs.insert(run('r1'));
    expect((await runs.update('r1', { state: 'dispatching' }, 'requested'))?.state).toBe('dispatching');
    await expect(runs.insert({ ...run('r2'), onParticipantStop: 'leave' })).rejects.toThrow(/on_participant_stop/);
    await first.exec(`ALTER TABLE ${prefix}_runs ADD COLUMN on_participant_stop TEXT`);
    await runs.insert({ ...run('r2'), onParticipantStop: 'leave' });
    expect((await runs.get('r2'))?.onParticipantStop).toBe('leave');
  });

  it('keeps a delivery fence across connections, apart from the content fence', async () => {
    await new SqlDeliveryFence({ db: first, tablePrefix: prefix }).fence('r1');
    expect(await new SqlDeliveryFence({ db: second, tablePrefix: prefix }).isFenced('r1')).toBe(true);
    expect(await new SqlTranscriptStore({ db: second, tablePrefix: prefix }).isFenced('r1')).toBe(false);
  });
});

describe('the SQLite adapter check', () => {
  it('takes SQLite with file locks and refuses an adapter that keeps its database inside one process', () => {
    const shared = { kind: 'better-sqlite3', capabilities: new Set(['transactions', 'persistence', 'locks']) } as unknown as StorageAdapter;
    expect(() => new SqlEventStore({ db: shared })).not.toThrow();
    const inProcess = { kind: 'sqljs', capabilities: new Set(['transactions', 'persistence', 'json', 'prepared']) } as unknown as StorageAdapter;
    for (const Store of [SqlJobStore, SqlTranscriptStore, SqlEventStore, SqlOutbox, SqlDeliveryFence]) {
      expect(() => new Store({ db: inProcess })).toThrow(/file locks/);
    }
    expect(() => new SqlRunStore({ db: inProcess, box })).toThrow(/file locks/);
  });
  it('takes the Capacitor and Electron SQLite kinds and refuses an engine that is neither Postgres nor SQLite', () => {
    const capabilities = new Set(['transactions', 'persistence', 'locks', 'concurrent']);
    for (const kind of ['capacitor-sqlite', 'electron-main', 'electron-renderer']) {
      expect(() => new SqlJobStore({ db: { kind, capabilities } as unknown as StorageAdapter })).not.toThrow();
    }
    const otherEngine = { kind: 'mysql', capabilities } as unknown as StorageAdapter;
    for (const Store of [SqlJobStore, SqlTranscriptStore, SqlEventStore, SqlOutbox, SqlDeliveryFence]) {
      expect(() => new Store({ db: otherEngine })).toThrow(/runs on a Postgres or SQLite adapter; "mysql" is neither/);
    }
    expect(() => new SqlRunStore({ db: otherEngine, box })).toThrow(/"mysql" is neither/);
  });
});
