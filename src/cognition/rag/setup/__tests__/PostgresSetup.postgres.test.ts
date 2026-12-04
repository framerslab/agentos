import { randomUUID } from 'node:crypto';
import { createPostgresAdapter } from '@framers/sql-storage-adapter';
import { expect, it } from 'vitest';
import { PostgresSetup } from '../PostgresSetup.js';

const postgresUrl = process.env.AGENTOS_TEST_POSTGRES_URL;
const vectorExtension = "SELECT extname FROM pg_extension WHERE extname = 'vector'";

it.skipIf(!postgresUrl)('installs pgvector on an explicit database and detects it through a read-only connection', async () => {
  const name = `agentos_setup_${randomUUID().replaceAll('-', '')}`;
  const url = new URL(postgresUrl!);
  url.pathname = `/${name}`;
  const admin = createPostgresAdapter({ connectionString: postgresUrl! });
  const database = createPostgresAdapter({ connectionString: url.toString() });

  await admin.open();
  try {
    expect(await PostgresSetup.detect({ url: url.toString() })).toMatchObject({
      status: 'error',
      error: expect.stringMatching(/^Cannot connect to Postgres:/),
    });
    await admin.exec(`CREATE DATABASE "${name}" TEMPLATE template0`);
    try {
      await database.open();
      expect(await database.all(vectorExtension)).toEqual([]);

      const readOnlyUrl = new URL(url);
      readOnlyUrl.searchParams.set('options', '-c default_transaction_read_only=on');
      expect(await PostgresSetup.detect({ url: readOnlyUrl.toString() })).toMatchObject({
        status: 'error',
        error: expect.stringMatching(/^Postgres is reachable but pgvector setup failed:/),
      });
      expect(await database.all(vectorExtension)).toEqual([]);

      expect(await PostgresSetup.detect({ url: url.toString() })).toMatchObject({ status: 'running' });
      expect(await database.all(vectorExtension)).toEqual([{ extname: 'vector' }]);

      expect(await PostgresSetup.detect({ url: readOnlyUrl.toString() })).toMatchObject({ status: 'running' });
    } finally {
      await database.close();
      await admin.exec(`DROP DATABASE "${name}"`);
    }
  } finally {
    await admin.close();
  }
});
