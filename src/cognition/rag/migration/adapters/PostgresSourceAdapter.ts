import { AdapterMigrationSource, openPostgresMigrationStorage } from './AdapterMigrationStore.js';

/** Streams the known memory tables from the Postgres connection's active schema. */
export class PostgresSourceAdapter extends AdapterMigrationSource {
  constructor(connectionString: string, tablePrefix?: string) {
    super(() => openPostgresMigrationStorage(connectionString, false), tablePrefix);
  }
}
