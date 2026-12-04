import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveStorageAdapter } from '@framers/sql-storage-adapter';
import { expect, it } from 'vitest';
import { SqlTelephonyCallStore, telephonyCallStoreDdl } from '../TelephonyCallStore.js';
import { carrierStoreContract, storedCall } from './carrier-store.contract.js';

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
