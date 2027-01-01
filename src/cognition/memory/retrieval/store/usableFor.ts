/**
 * @file usableFor.ts
 * The SQL of a recall that asks for traces with a given use.
 *
 * @internal
 */
import type { StorageFeatures } from '@framers/sql-storage-adapter';
import { DEFAULT_TRUST_POLICY_BY_SOURCE, type MemoryTrustPolicy, type TrustCapability } from '../../core/types.js';
import type { SqlCondition } from './mindFiled.js';

type Dialect = Pick<StorageFeatures['dialect'], 'name' | 'jsonExtract' | 'ifnull'>;

const FLAG_OF = {
  authorization: 'usableForAuthorization',
  personalization: 'usableForPersonalization',
  factClaim: 'usableForFactClaim',
} as const satisfies Record<TrustCapability, keyof MemoryTrustPolicy>;

/**
 * Leaves out the rows whose metadata cannot permit a use: those whose stored policy denies it, and those with no such
 * flag whose source denies it by default (a row with no source counts as a document when it was cut from one, and as a
 * user's statement otherwise). It keeps every row that may permit it. The recall then asks `canUseFor` of each, which also reads expiry and quarantine.
 *
 * The metadata is read as JSON only where its text holds the key, and on SQLite only when it is JSON, as in
 * `filedByMindCondition`.
 *
 * @param metadataColumn - The metadata column as the read names it (`metadata`, `t.metadata`).
 */
export function usableForCondition(dialect: Dialect, metadataColumn: string, use: TrustCapability): SqlCondition {
  const isJson = dialect.name === 'sqlite' ? ` AND json_valid(${metadataColumn})` : '';
  const read = (path: string): string =>
    `(CASE WHEN ${metadataColumn} LIKE ?${isJson} THEN CAST(${dialect.jsonExtract(metadataColumn, path)} AS TEXT) END)`;
  const flag = FLAG_OF[use];
  const denying = Object.entries(DEFAULT_TRUST_POLICY_BY_SOURCE).filter(([, policy]) => !policy[flag]).map(([source]) => source);
  const stored = read(`$.policy.${flag}`);
  const source = dialect.ifnull(
    read('$.provenance.sourceType'),
    `(CASE WHEN ${metadataColumn} LIKE ? THEN 'retrieved_document' ELSE 'user_statement' END)`,
  );
  return {
    // SQLite reads a JSON true as 1, PostgreSQL as 'true'.
    sql: `(CASE WHEN ${stored} IS NULL THEN ${source} NOT IN (${denying.map(() => '?').join(', ')}) ELSE ${stored} IN ('1', 'true') END)`,
    params: ['%"policy"%', '%"provenance"%', '%"document_id"%', ...denying, '%"policy"%'],
  };
}
