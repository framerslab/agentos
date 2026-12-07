import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveStorageAdapter } from '@framers/sql-storage-adapter';
import { expect, it, vi } from 'vitest';
import { SqlTelephonyCallStore, telephonyCallStoreDdl } from '../TelephonyCallStore.js';
import { carrierManager, carrierStoreContract, signedStatus, storedCall } from './carrier-store.contract.js';

const prefix = 'fixture_calls';

carrierStoreContract('SQLite carrier transactions', async () => {
  const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  await db.exec(telephonyCallStoreDdl(prefix));
  return {
    first: new SqlTelephonyCallStore(db, prefix),
    second: new SqlTelephonyCallStore(db, prefix),
    close: () => db.close(),
  };
});

it('deduplicates racing callbacks from two SQLite adapters on one file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-carrier-race-'));
  const options = { filePath: join(dir, 'calls.sqlite'), priority: ['better-sqlite3' as const] };
  const a = carrierManager();
  const b = carrierManager();
  try {
    const first = await resolveStorageAdapter(options);
    try {
      await first.exec(telephonyCallStoreDdl(prefix));
      const second = await resolveStorageAdapter(options);
      try {
        await first.exec('PRAGMA busy_timeout = 0');
        await second.exec('PRAGMA busy_timeout = 0');
        const storeA = new SqlTelephonyCallStore(first, prefix);
        const storeB = new SqlTelephonyCallStore(second, prefix);
        await storeA.withProvider('twilio', (tx) => tx.put(storedCall()));
        const claims = await Promise.all([
          a.processWebhookDurable('twilio', signedStatus('in-progress'), storeA),
          b.processWebhookDurable('twilio', signedStatus('in-progress'), storeB),
        ]);
        expect(claims.map(({ applied }) => applied).sort()).toEqual([0, 1]);

        const callback = vi.fn(async () => {
          throw Object.assign(new Error('fixture callback failure'), { code: 'SQLITE_BUSY' });
        });
        await expect(storeA.withProvider('twilio', callback)).rejects.toThrow('fixture callback failure');
        expect(callback).toHaveBeenCalledTimes(1);
      } finally {
        await second.close();
      }
    } finally {
      await first.close();
    }
  } finally {
    a.dispose();
    b.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

it('reopens carrier identities and completed state on a SQLite file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-carrier-'));
  const options = { filePath: join(dir, 'calls.sqlite'), priority: ['better-sqlite3' as const] };
  try {
    const first = await resolveStorageAdapter(options);
    try {
      await first.exec(telephonyCallStoreDdl(prefix));
      const store = new SqlTelephonyCallStore(first, prefix);
      await store.withProvider('twilio', (tx) => tx.put({ ...storedCall(), state: 'completed' }));
    } finally {
      await first.close();
    }
    const second = await resolveStorageAdapter(options);
    try {
      const store = new SqlTelephonyCallStore(second, prefix);
      expect(await store.withProvider('twilio', (tx) => tx.find('remote'))).toMatchObject({
        callId: 'local', state: 'completed',
      });
    } finally {
      await second.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
