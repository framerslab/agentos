/**
 * @fileoverview The error a knowledge graph's `upsertEntityGraphBatch` throws when a chunked batch
 * written outside a transaction fails after earlier chunks may already have committed.
 *
 * @module memory/retrieval/graph/knowledge/EntityGraphBatchPartialWriteError
 */
import type { EntityId, RelationId } from './IKnowledgeGraph.js';

/**
 * Thrown by `IKnowledgeGraph.upsertEntityGraphBatch` when the batch ran as individual multi-row
 * statements outside a transaction (for example on `sql.js`, Capacitor SQLite, or IndexedDB when
 * no `Brain.transaction()` is active) and a later chunk failed after earlier chunks may already
 * have been written.
 *
 * Pass {@link assignedEntityIds} and {@link assignedRelationIds} back on the input items (matched
 * positionally to the original `entities` and `relations` arrays) when retrying so any rows written
 * with generated IDs update via `ON CONFLICT` instead of inserting duplicate rows.
 */
export class EntityGraphBatchPartialWriteError extends Error {
  /** The error the failing chunk threw. */
  readonly cause: unknown;
  /** Assigned entity IDs matching the input `entities` array positionally. */
  readonly assignedEntityIds: readonly EntityId[];
  /** Assigned relation IDs matching the input `relations` array positionally. */
  readonly assignedRelationIds: readonly RelationId[];

  /**
   * @param cause - The error the failing chunk threw.
   * @param assignedEntityIds - Assigned IDs matching the input `entities` array positionally.
   * @param assignedRelationIds - Assigned IDs matching the input `relations` array positionally.
   */
  constructor(
    cause: unknown,
    assignedEntityIds: readonly EntityId[],
    assignedRelationIds: readonly RelationId[],
  ) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `entity-graph batch failed after writing chunks outside a transaction; retry with assignedEntityIds and assignedRelationIds to avoid duplicates: ${reason}`,
    );
    this.name = 'EntityGraphBatchPartialWriteError';
    this.cause = cause;
    this.assignedEntityIds = [...assignedEntityIds];
    this.assignedRelationIds = [...assignedRelationIds];
  }
}
