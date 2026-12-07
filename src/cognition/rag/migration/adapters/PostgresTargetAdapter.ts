import { AdapterMigrationTarget, openPostgresMigrationStorage } from './AdapterMigrationStore.js';

/** Writes migration batches to Postgres with support for pgvector columns. */
export class PostgresTargetAdapter extends AdapterMigrationTarget {
  constructor(connectionString: string, tablePrefix?: string) {
    super(() => openPostgresMigrationStorage(connectionString, true), tablePrefix);
  }
}
