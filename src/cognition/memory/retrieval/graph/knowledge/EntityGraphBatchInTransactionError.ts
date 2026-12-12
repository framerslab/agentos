/**
 * @fileoverview The error a knowledge graph's `upsertEntityGraphBatch` throws when its batch ran inside the caller's
 * open transaction and failed.
 *
 * @module memory/retrieval/graph/knowledge/EntityGraphBatchInTransactionError
 */

/** Options describing whether savepoint recovery succeeded after an in-transaction batch failure. */
export interface EntityGraphBatchInTransactionErrorOptions {
  /**
   * Whether the batch savepoint was created, rolled back, and released cleanly so the caller's outer
   * transaction remains usable. Defaults to `true`.
   */
  readonly recovered?: boolean;
  /**
   * The error from creating, rolling back, or releasing the batch savepoint when {@link recovered} is `false`.
   */
  readonly recoveryError?: unknown;
}

/**
 * Thrown by `IKnowledgeGraph.upsertEntityGraphBatch` when the batch ran on the caller's open transaction, on a
 * database where each transaction holds a connection of its own (PostgreSQL), and failed.
 *
 * When {@link recovered} is `true`, the batch's writes were confirmed rolled back to a savepoint and released, so
 * the caller's transaction remains usable and retrying `upsertEntityGraphBatch` itself stays on the same
 * transaction. When {@link recovered} is `false`, savepoint creation or rollback/release failed
 * ({@link recoveryError} holds that error) and the caller's transaction may be aborted or broken; do not retry
 * further batches on it.
 *
 * Never retry the writes one at a time through `upsertEntity` or `upsertRelation` after this error: those calls run
 * on another pooled connection, which cannot see the rows the open transaction wrote and can wait forever on rows
 * it has locked.
 */
export class EntityGraphBatchInTransactionError extends Error {
  /** The error the batch failed with. */
  readonly cause: unknown;
  /**
   * Whether the batch savepoint was confirmed created, rolled back, and released so the caller's transaction
   * remains usable.
   */
  readonly recovered: boolean;
  /** The savepoint creation or rollback/release error when {@link recovered} is `false`. */
  readonly recoveryError?: unknown;

  /**
   * @param cause - The error the batch failed with.
   * @param options - Savepoint recovery state.
   */
  constructor(cause: unknown, options: EntityGraphBatchInTransactionErrorOptions = {}) {
    const recovered = options.recovered ?? true;
    const reason = cause instanceof Error ? cause.message : String(cause);
    const detail = recovered
      ? `entity-graph batch failed inside the caller's transaction and was rolled back to its savepoint: ${reason}`
      : `entity-graph batch failed inside the caller's transaction and savepoint recovery did not succeed: ${reason}`;
    super(detail);
    this.name = 'EntityGraphBatchInTransactionError';
    this.cause = cause;
    this.recovered = recovered;
    if (!recovered && options.recoveryError !== undefined) {
      this.recoveryError = options.recoveryError;
    }
  }
}
