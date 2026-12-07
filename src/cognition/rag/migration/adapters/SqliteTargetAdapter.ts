import { AdapterMigrationTarget, openSqliteMigrationStorage } from './AdapterMigrationStore.js';

/** Writes migration batches to a new or existing SQLite file. */
export class SqliteTargetAdapter extends AdapterMigrationTarget {
  constructor(path: string, tablePrefix?: string) {
    super(() => openSqliteMigrationStorage(path, false), tablePrefix);
  }
}
