/**
 * @fileoverview Schema migration v3 -> v4: create opt-in relationship snapshot
 * and zero-PII provenance event tables with their 4 indexes.
 *
 * Idempotent across SQLite and PostgreSQL. Delegates to `ensureRelationshipSchema`
 * with `{ inTransaction: true }` so lost-create races on PostgreSQL abort cleanly
 * and are retried by `MigrationRunner`'s outer `retryLostCreate` transaction loop.
 *
 * @module memory/retrieval/store/migrations/v3-to-v4
 */

import { brainTableNames } from '../brain-tables.js';
import { ensureRelationshipSchema } from '../../../../relationship/RelationshipStore.js';
import type { Migration } from './types.js';

export const v3ToV4: Migration = {
  version: 4,
  async up(adapter, features, _brainId, tables = brainTableNames()): Promise<void> {
    const prefix = tables.brain_meta.slice(0, -'brain_meta'.length);
    const isPostgres = features.dialect.name === 'postgres';
    await ensureRelationshipSchema(adapter, tables, prefix, isPostgres, { inTransaction: true });
  },
};
