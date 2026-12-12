/**
 * @fileoverview The error a knowledge graph's `upsertEntityGraphBatch` throws when its batch ran inside the caller's
 * open transaction and failed.
 *
 * @module memory/retrieval/graph/knowledge/EntityGraphBatchInTransactionError
 */

/**
 * Thrown by `IKnowledgeGraph.upsertEntityGraphBatch` when the batch ran on the caller's open transaction, on a
 * database where each transaction holds a connection of its own (PostgreSQL), and failed. The batch's writes were
 * rolled back to a savepoint, so the caller's transaction is still usable.
 *
 * Do not retry the writes one at a time through `upsertEntity` or `upsertRelation` after this error: those calls run on
 * another pooled connection, which cannot see the rows the open transaction wrote and can wait forever on rows it has
 * locked. Calling `upsertEntityGraphBatch` again is safe: it runs on the same transaction.
 */
export class EntityGraphBatchInTransactionError extends Error {
  /** The error the batch failed with. */
  readonly cause: unknown;

  /**
   * @param cause - The error the batch failed with.
   */
  constructor(cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`entity-graph batch failed inside the caller's transaction and was rolled back to its savepoint: ${reason}`);
    this.name = 'EntityGraphBatchInTransactionError';
    this.cause = cause;
  }
}
