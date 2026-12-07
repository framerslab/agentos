import { AdapterMigrationSource, openSqliteMigrationStorage } from './AdapterMigrationStore.js';

/** Streams the known memory tables from a read-only SQLite file. */
export class SqliteSourceAdapter extends AdapterMigrationSource {
  constructor(path: string, tablePrefix?: string) {
    super(() => openSqliteMigrationStorage(path, true), tablePrefix);
  }
}
