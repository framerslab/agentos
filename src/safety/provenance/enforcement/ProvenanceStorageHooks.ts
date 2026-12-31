/**
 * @file ProvenanceStorageHooks.ts
 * @description StorageHooks implementation that enforces provenance policies.
 * Integrates with sql-storage-adapter's onBeforeWrite/onAfterWrite hooks.
 *
 * @module AgentOS/Provenance/Enforcement
 */

import type { ProvenanceSystemConfig, ProvenanceEventType } from '../types.js';
import { ProvenanceViolationError } from '../types.js';
import type { SignedEventLedger } from '../ledger/SignedEventLedger.js';
import type { RevisionManager } from './RevisionManager.js';
import type { TombstoneManager } from './TombstoneManager.js';
import { predicateOf, writesOf, type SqlOperation } from './predicateOf.js';

// =============================================================================
// Hook Context Types (mirrors sql-storage-adapter WriteContext shape)
// =============================================================================

interface WriteContext {
  readonly operation: 'run' | 'batch';
  statement: string;
  parameters?: unknown[];
  affectedTables?: string[];
  readonly inTransaction?: boolean;
  operationId: string;
  startTime: number;
  adapterKind?: string;
  metadata?: Record<string, unknown>;
}

interface StorageRunResult {
  changes: number;
  lastInsertRowid?: string | number | null;
}

type WriteHookResult = WriteContext | undefined | void;

interface StorageHooks {
  onBeforeWrite?(context: WriteContext): Promise<WriteHookResult>;
  onAfterWrite?(context: WriteContext, result: StorageRunResult): Promise<void>;
}

// =============================================================================
// isTableProtected
// =============================================================================

/** Whether a table is one of provenance's own, which no policy covers and no ledger event names. */
function isOwnTable(tableName: string): boolean {
  return /signed_events|revisions|tombstones|anchors|agent_keys/i.test(tableName);
}

/**
 * The policy skips its own tables and those in `exemptTables`. A nonempty `protectedTables` list limits
 * protection to the names it lists. Both lists ignore case.
 *
 * @param tableName - The table a statement writes to.
 * @param config - The storage policy.
 */
export function isTableProtected(
  tableName: string,
  config: ProvenanceSystemConfig['storagePolicy'],
): boolean {
  const table = tableName.toLowerCase();
  const matches = (name: string) => name.toLowerCase() === table;

  if (isOwnTable(table)) return false;

  // Check exempt tables
  if (config.exemptTables?.some(matches)) {
    return false;
  }

  // If protectedTables is specified, only those are protected
  if (config.protectedTables && config.protectedTables.length > 0) {
    return config.protectedTables.some(matches);
  }

  // Default: all tables are protected
  return true;
}

// =============================================================================
// Factory: createProvenanceHooks
// =============================================================================

/**
 * Create StorageHooks that enforce provenance policies.
 *
 * @param config - The provenance system configuration.
 * @param ledger - The signed event ledger (optional, for logging events).
 * @param revisionManager - For capturing revisions in revisioned mode.
 * @param tombstoneManager - For creating tombstones in revisioned mode.
 * @returns StorageHooks compatible with sql-storage-adapter's combineHooks().
 */
export function createProvenanceHooks(
  config: ProvenanceSystemConfig,
  ledger?: SignedEventLedger,
  revisionManager?: RevisionManager,
  tombstoneManager?: TombstoneManager,
): StorageHooks {
  /** The writes a statement makes, those on provenance's own tables aside. A table the caller names goes before the one read. */
  function writesIn({ statement, adapterKind, affectedTables }: WriteContext) {
    return writesOf(statement, adapterKind)
      .map((write, i) => ({ ...write, table: affectedTables?.[i] ?? write.table }))
      .filter(({ table }) => table && !isOwnTable(table));
  }

  return {
    onBeforeWrite: async (context: WriteContext): Promise<WriteHookResult> => {
      const writes = writesIn(context).filter(({ table }) => isTableProtected(table, config.storagePolicy));
      if (!writes.length) return context;

      switch (config.storagePolicy.mode) {
        case 'sealed': {
          for (const { operation, table, overwrites } of writes) {
            if (operation === 'INSERT' && !overwrites) continue;
            throw new ProvenanceViolationError(
              `${overwrites ? 'UPSERT' : operation} operations are forbidden in sealed mode on table '${table}'`,
              { code: 'SEALED_MUTATION_BLOCKED', table, operation },
            );
          }
          break;
        }

        case 'revisioned': {
          const { operation, table } = writes[0];
          if (operation === 'UPDATE' && revisionManager) {
            // Capture snapshot before the update
            const rows = predicateOf(context.statement, context.parameters, context.adapterKind);
            if (rows) await revisionManager.captureRevision(table, rows.clause, rows.params);
          }

          if (operation === 'DELETE' && tombstoneManager) {
            // Create tombstone and abort the actual DELETE
            const rows = predicateOf(context.statement, context.parameters, context.adapterKind);
            if (rows) await tombstoneManager.createTombstone(table, rows.clause, rows.params);
            // Return undefined to abort the DELETE
            return undefined;
          }
          break;
        }

        case 'mutable':
          // No enforcement
          break;
      }

      return context;
    },

    onAfterWrite: async (context: WriteContext, result: StorageRunResult): Promise<void> => {
      // Log events to the signed ledger (for all modes when provenance is enabled)
      if (!config.provenance.enabled || !ledger || result.changes === 0) {
        return;
      }

      // The ledger names one write of a statement: the first on a protected table, else the first on any other.
      const writes = writesIn(context);
      const write = writes.find(({ table }) => isTableProtected(table, config.storagePolicy)) ?? writes[0];
      if (!write) return;
      const { operation, table } = write;

      // Map SQL operation to event type
      const eventType = mapOperationToEventType(operation, table.toLowerCase());
      if (!eventType) return;

      await ledger.appendEvent(eventType, {
        table,
        operation,
        changes: result.changes,
        operationId: context.operationId,
      });
    },
  };
}

// =============================================================================
// Helpers
// =============================================================================

function mapOperationToEventType(
  operation: SqlOperation,
  table: string,
): ProvenanceEventType | null {
  if (table.includes('message')) {
    switch (operation) {
      case 'INSERT': return 'message.created';
      case 'UPDATE': return 'message.revised';
      case 'DELETE': return 'message.tombstoned';
    }
  }

  if (table.includes('conversation')) {
    switch (operation) {
      case 'INSERT': return 'conversation.created';
      case 'UPDATE': return 'conversation.archived';
      case 'DELETE': return 'conversation.tombstoned';
    }
  }

  // Generic storage events
  switch (operation) {
    case 'INSERT': return 'memory.stored';
    case 'UPDATE': return 'memory.revised';
    case 'DELETE': return 'memory.tombstoned';
  }

  return null;
}
