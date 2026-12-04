/**
 * @fileoverview Persistence for personality mutations with Ebbinghaus-style
 * strength decay, on SQLite or PostgreSQL.
 *
 * Mutations persist across sessions and gradually fade toward baseline
 * unless reinforced by repeated adaptation. The ConsolidationLoop calls
 * {@link PersonalityMutationStore.decayAll} each cycle to reduce mutation
 * strengths; mutations whose strength drops below the 0.1 threshold are
 * pruned automatically.
 *
 * Uses the runtime's `@framers/sql-storage-adapter` instance. Every statement
 * runs on SQLite (3.24.0 or later) and PostgreSQL. A mutation reads back with a number
 * in each numeric field on both, `createdAt` among them, although PostgreSQL's
 * driver hands its `created_at` BIGINT over as a string.
 *
 * The REAL columns (`strength`, `delta`, `baseline_value` and `mutated_value`)
 * hold eight-byte floats on SQLite (https://www.sqlite.org/datatype3.html) and
 * four-byte floats on PostgreSQL, which keep about six significant digits
 * (https://www.postgresql.org/docs/current/datatype-numeric.html). On
 * PostgreSQL a value can read back different from the one written past its
 * sixth significant digit.
 *
 * @module @framers/agentos/emergent/PersonalityMutationStore
 */

import { randomUUID } from 'node:crypto';
import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { createLogger } from '../../core/logging/loggerFactory.js';
import { initializeStorageTables } from '../../core/storage/tableInitialization.js';
import type { IStorageAdapter } from './EmergentToolRegistry.js';

type PersonalityStorageAdapter = Pick<StorageAdapter, 'run' | 'get' | 'all' | 'exec' | 'transaction'>;

// ============================================================================
// TYPES
// ============================================================================

/** Table names used by the mutation store on shared databases. */
export interface PersonalityMutationStoreOptions {
  /** Prefix for the mutation and decay tables. Omit to detect existing agentos_ tables. Set when both names exist. */
  tablePrefix?: string;
}

function personalityTableNames(prefix: string) {
  if (typeof prefix !== 'string' || (prefix !== '' && !/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(prefix))) {
    throw new Error('PersonalityMutationStore tablePrefix must be an identifier prefix of at most 32 characters.');
  }
  return { mutations: `${prefix}personality_mutations`, decayCycles: `${prefix}personality_decay_cycles` };
}

/**
 * A single persisted personality mutation record.
 *
 * Represents a specific HEXACO trait adjustment made by the agent, along with
 * its current strength (which decays over time) and the reasoning that
 * motivated the change.
 */
export interface PersonalityMutation {
  /** Unique mutation identifier (format: `pm_<timestamp>_<random>`). */
  id: string;

  /** The agent that made this mutation. */
  agentId: string;

  /** The HEXACO trait that was mutated (e.g., `'openness'`, `'conscientiousness'`). */
  trait: string;

  /** The signed delta applied to the trait value. Positive = increase, negative = decrease. */
  delta: number;

  /** Free-text reasoning explaining why the agent chose to mutate this trait. */
  reasoning: string;

  /** The trait value before this mutation was applied. */
  baselineValue: number;

  /** The trait value after this mutation was applied. */
  mutatedValue: number;

  /**
   * Current strength of this mutation in the range (0, 1].
   *
   * Starts at 1.0 when recorded and decays each consolidation cycle.
   * When strength drops to 0.1 or below, the mutation is pruned.
   */
  strength: number;

  /** Unix epoch millisecond timestamp of when this mutation was recorded. */
  createdAt: number;
}

/**
 * Input parameters for recording a new personality mutation.
 *
 * The `strength` and `createdAt` fields are set automatically by the store
 * (1.0 and `Date.now()` respectively).
 */
export interface RecordMutationInput {
  /** The agent making the mutation. */
  agentId: string;

  /** The HEXACO trait being mutated. */
  trait: string;

  /** The signed delta to apply. */
  delta: number;

  /** Free-text reasoning for the mutation. */
  reasoning: string;

  /** The trait value before mutation. */
  baselineValue: number;

  /** The trait value after mutation. */
  mutatedValue: number;
}

/**
 * Result of a decay cycle, reporting how many mutations were weakened
 * and how many were pruned (deleted) for falling below the threshold.
 */
export interface DecayResult {
  /** Number of mutations whose strength was reduced but still above threshold. */
  decayed: number;

  /** Number of mutations deleted for falling at or below the 0.1 threshold. */
  pruned: number;
}

// ============================================================================
// ROW READS
// ============================================================================

/**
 * A numeric column of a row the store reads, as a number. PostgreSQL's driver
 * hands a BIGINT (`created_at`, a millisecond time) over as a string by default
 * (https://github.com/brianc/node-pg-types#readme), and as a BigInt when the
 * adapter is made with `@framers/sql-storage-adapter`'s
 * `typeParsers: { int8: 'bigint' }`; SQLite hands over a number. A millisecond
 * time is far below `Number.MAX_SAFE_INTEGER`, so the conversion is exact.
 * Every numeric column the store reads goes through here.
 */
function readNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value);
}

/**
 * A `personality_mutations` row as a {@link PersonalityMutation}, each numeric
 * column read with `readNumber`, so the record is the same on SQLite and on
 * PostgreSQL.
 */
function toMutation(row: Record<string, unknown>): PersonalityMutation {
  return {
    id: row.id as string,
    agentId: row.agent_id as string,
    trait: row.trait as string,
    delta: readNumber(row.delta),
    reasoning: row.reasoning as string,
    baselineValue: readNumber(row.baseline_value),
    mutatedValue: readNumber(row.mutated_value),
    strength: readNumber(row.strength),
    createdAt: readNumber(row.created_at),
  };
}

// ============================================================================
// STORE
// ============================================================================

/**
 * Persistence layer for personality mutations with decay, on SQLite or
 * PostgreSQL through the storage adapter.
 *
 * Follows the same `ensureSchema()` pattern as {@link EmergentToolRegistry}:
 * a cached promise guards against concurrent DDL execution, and all DML
 * methods await schema readiness before proceeding. A failed schema step is
 * not cached: the next call runs it again.
 *
 * @example
 * ```ts
 * const store = new PersonalityMutationStore(storageAdapter);
 *
 * // Record a mutation
 * const id = await store.record({
 *   agentId: 'agent-42',
 *   trait: 'openness',
 *   delta: 0.1,
 *   reasoning: 'User prefers creative responses',
 *   baselineValue: 0.7,
 *   mutatedValue: 0.8,
 * });
 *
 * // Get strength-weighted effective deltas
 * const deltas = await store.getEffectiveDeltas('agent-42');
 * // => { openness: 0.1 }  (strength is 1.0 initially)
 *
 * // Decay all mutations by 5%
 * const { decayed, pruned } = await store.decayAll(0.05);
 * ```
 */
export class PersonalityMutationStore {
  /** The underlying storage adapter, on SQLite or PostgreSQL. */
  private readonly db: IStorageAdapter;
  private readonly requestedPrefix: string | undefined;
  private tables: ReturnType<typeof personalityTableNames>;

  /**
   * Cached schema initialization promise.
   * Ensures DDL runs exactly once, even under concurrent access; cleared
   * when it fails, so the next call runs the DDL again.
   */
  private schemaReady: Promise<void> | null = null;

  /**
   * Cached promise of the guard table's `owner_token` step
   * ({@link addOwnerTokenColumn}), which {@link decayForAgent} alone awaits;
   * cleared when it fails, so the next decay runs the step again.
   */
  private guardSchemaReady: Promise<void> | null = null;

  /** @deprecated Pass the shared storage adapter with schema execution and transaction support. */
  constructor(db: IStorageAdapter, options?: PersonalityMutationStoreOptions);
  /** @param db - Query, write, schema and transaction methods from the shared storage adapter. */
  constructor(db: PersonalityStorageAdapter, options?: PersonalityMutationStoreOptions);
  constructor(db: IStorageAdapter | PersonalityStorageAdapter, options: PersonalityMutationStoreOptions = {}) {
    this.db = db;
    this.requestedPrefix = options.tablePrefix ?? undefined;
    this.tables = personalityTableNames(options.tablePrefix ?? '');
  }

  private async usesPostgresCatalog(): Promise<boolean> {
    if ('kind' in this.db && typeof this.db.kind === 'string') return this.db.kind.includes('postgres');
    // A numeric-to-integer cast rounds on PostgreSQL and truncates on SQLite. Both can run it in a transaction.
    const row = await this.db.get('SELECT CAST(1.5 AS INTEGER) AS integer_cast');
    return row !== null && typeof row === 'object' && 'integer_cast' in row && Number(row.integer_cast) === 2;
  }

  private async hasTable(table: string, postgres: boolean): Promise<boolean> {
    if (postgres) {
      return Boolean(await this.db.get(
        "SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ? AND table_type = 'BASE TABLE'",
        [table],
      ));
    }
    return Boolean(await this.db.get("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE", [table]));
  }

  private async hasTableFamily(names: ReturnType<typeof personalityTableNames>, postgres: boolean): Promise<boolean> {
    return (await this.hasTable(names.mutations, postgres)) || (await this.hasTable(names.decayCycles, postgres));
  }

  // --------------------------------------------------------------------------
  // SCHEMA
  // --------------------------------------------------------------------------

  /**
   * Idempotent schema initialization.
   *
   * Creates the `personality_mutations` table and its agent/trait index, and
   * the `personality_decay_cycles` guard table of {@link decayForAgent}, if
   * they don't already exist. `owner_token` holds the token of the call that
   * applied a cycle and `applied_at` the time it did, in milliseconds; a
   * guard table an earlier release made without `owner_token` gains it in
   * {@link ensureGuardSchema}. Every statement runs on SQLite and on
   * PostgreSQL. Uses the adapter's `exec()` method when available (for
   * multi-statement DDL), falling back to individual `run()` calls for
   * adapters that don't support it.
   *
   * @returns A promise that resolves when the schema is ready.
   */
  private async ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      const ready = initializeStorageTables(this.db, async () => {
        if (this.requestedPrefix === undefined) {
          const prefixed = personalityTableNames('agentos_');
          const legacy = personalityTableNames('');
          const postgres = await this.usesPostgresCatalog();
          const [hasPrefixed, hasLegacy] = await Promise.all([
            this.hasTableFamily(prefixed, postgres),
            this.hasTableFamily(legacy, postgres),
          ]);
          if (hasPrefixed && hasLegacy) {
            throw new Error('Both prefixed and unprefixed personality mutation tables exist. Set tablePrefix explicitly.');
          }
          this.tables = hasPrefixed ? prefixed : legacy;
          if (hasLegacy) {
            createLogger('PersonalityMutationStore').info('Using existing unprefixed personality mutation tables.');
          }
        }
        const ddl = `
          CREATE TABLE IF NOT EXISTS ${this.tables.mutations} (
            id TEXT PRIMARY KEY,
            agent_id TEXT NOT NULL,
            trait TEXT NOT NULL,
            delta REAL NOT NULL,
            reasoning TEXT NOT NULL,
            baseline_value REAL NOT NULL,
            mutated_value REAL NOT NULL,
            strength REAL NOT NULL DEFAULT 1.0,
            created_at BIGINT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_${this.tables.mutations}_agent
            ON ${this.tables.mutations}(agent_id, trait);
          CREATE TABLE IF NOT EXISTS ${this.tables.decayCycles} (
            agent_id TEXT NOT NULL,
            cycle_id TEXT NOT NULL,
            applied_at BIGINT NOT NULL,
            owner_token TEXT,
            PRIMARY KEY (agent_id, cycle_id)
          );
        `;

        if (this.db.exec) {
          await this.db.exec(ddl);
        } else {
          // Split on semicolons and execute each non-empty statement individually.
          for (const stmt of ddl.split(';').filter((s) => s.trim())) {
            await this.db.run(stmt);
          }
        }
      });
      this.schemaReady = ready;
      // A failed attempt is not kept: every call after it would fail with it.
      ready.catch(() => {
        if (this.schemaReady === ready) this.schemaReady = null;
      });
    }
    return this.schemaReady;
  }

  /**
   * The guard table's `owner_token` step, run once by {@link decayForAgent}
   * before its transaction. Recording and loading mutations never wait on
   * it, so a failed `ALTER` fails that decay alone (adapt_personality logs a
   * failed decay and records the change), and the next decay runs the step
   * again.
   *
   * @returns A promise that resolves when the guard table has `owner_token`.
   */
  private async ensureGuardSchema(): Promise<void> {
    if (!this.guardSchemaReady) {
      const ready = this.addOwnerTokenColumn();
      this.guardSchemaReady = ready;
      ready.catch(() => {
        if (this.guardSchemaReady === ready) this.guardSchemaReady = null;
      });
    }
    return this.guardSchemaReady;
  }

  /** True when the guard table has the `owner_token` column. */
  private async hasOwnerTokenColumn(): Promise<boolean> {
    try {
      await this.db.get(`SELECT owner_token FROM ${this.tables.decayCycles} LIMIT 0`);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Adds `owner_token` to a guard table an earlier release made without it.
   * The column is read first and the ALTER runs only when it is missing: on
   * PostgreSQL an ALTER TABLE takes an ACCESS EXCLUSIVE lock
   * (https://www.postgresql.org/docs/current/sql-altertable.html), which
   * waits behind every open reader of the table, and SQLite has no ADD
   * COLUMN IF NOT EXISTS (https://www.sqlite.org/lang_altertable.html). When
   * the ALTER fails, the column is read again: another process that opened
   * the same database may have added it.
   */
  private async addOwnerTokenColumn(): Promise<void> {
    if (await this.hasOwnerTokenColumn()) return;
    try {
      await this.db.run(`ALTER TABLE ${this.tables.decayCycles} ADD COLUMN owner_token TEXT`);
    } catch (error) {
      if (!(await this.hasOwnerTokenColumn())) throw error;
    }
  }

  // --------------------------------------------------------------------------
  // RECORD
  // --------------------------------------------------------------------------

  /**
   * Record a new personality mutation.
   *
   * Inserts a mutation record with initial strength of 1.0 and the current
   * timestamp. The mutation ID is generated deterministically from the
   * current time and a random suffix.
   *
   * @param input - The mutation parameters (agent, trait, delta, reasoning, values).
   * @returns The generated mutation ID.
   */
  async record(input: RecordMutationInput): Promise<string> {
    await this.ensureSchema();

    const id = `pm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    await this.db.run(
      `INSERT INTO ${this.tables.mutations}
        (id, agent_id, trait, delta, reasoning, baseline_value, mutated_value, strength, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1.0, ?)`,
      [
        id,
        input.agentId,
        input.trait,
        input.delta,
        input.reasoning,
        input.baselineValue,
        input.mutatedValue,
        Date.now(),
      ],
    );

    return id;
  }

  // --------------------------------------------------------------------------
  // LOAD
  // --------------------------------------------------------------------------

  /**
   * Load all active mutations for a given agent.
   *
   * Returns only mutations whose strength is above the 0.1 pruning threshold,
   * ordered by creation time (newest first).
   *
   * @param agentId - The agent whose mutations to load.
   * @returns An array of {@link PersonalityMutation} records.
   */
  async loadForAgent(agentId: string): Promise<PersonalityMutation[]> {
    await this.ensureSchema();

    const rows = await this.db.all(
      `SELECT * FROM ${this.tables.mutations} WHERE agent_id = ? AND strength > 0.1 ORDER BY created_at DESC`,
      [agentId],
    );

    return (rows as Record<string, unknown>[]).map(toMutation);
  }

  // --------------------------------------------------------------------------
  // EFFECTIVE DELTAS
  // --------------------------------------------------------------------------

  /**
   * Compute the effective (strength-weighted) delta for each trait.
   *
   * For each active mutation, multiplies the raw delta by the mutation's
   * current strength, then sums per trait. This gives a realistic picture
   * of how much each trait has drifted from baseline, accounting for decay.
   *
   * @param agentId - The agent whose effective deltas to compute.
   * @returns A map of trait name to effective delta (sum of `delta * strength`).
   */
  async getEffectiveDeltas(agentId: string): Promise<Record<string, number>> {
    const mutations = await this.loadForAgent(agentId);
    const deltas: Record<string, number> = {};

    for (const m of mutations) {
      deltas[m.trait] = (deltas[m.trait] ?? 0) + m.delta * m.strength;
    }

    return deltas;
  }

  // --------------------------------------------------------------------------
  // DECAY
  // --------------------------------------------------------------------------

  /**
   * Decay all active mutations by the given rate and prune expired ones.
   *
   * @deprecated for production paths — use {@link decayForAgent}: this
   * method is UNSCOPED (touches every agent's rows) and non-atomic
   * (row-by-row writes double-decay on retry). Kept for administrative /
   * maintenance use only.
   *
   * For each mutation with strength above 0.1:
   * - Subtracts `rate` from its strength.
   * - If the new strength is at or below 0.1, the mutation is deleted (pruned).
   * - Otherwise, the strength is updated in place.
   *
   * This implements Ebbinghaus-style forgetting: mutations that aren't
   * reinforced by repeated adaptation gradually fade away.
   *
   * @param rate - The amount to subtract from each mutation's strength.
   *   Typically 0.05 (the default from SelfImprovementConfig).
   * @returns A {@link DecayResult} with counts of decayed and pruned mutations.
   */
  async decayAll(rate: number): Promise<DecayResult> {
    await this.ensureSchema();

    const all = await this.db.all(
      `SELECT id, strength FROM ${this.tables.mutations} WHERE strength > 0.1`,
      [],
    );

    let decayed = 0;
    let pruned = 0;

    for (const row of all as Array<{ id: string; strength: unknown }>) {
      const newStrength = readNumber(row.strength) - rate;

      if (newStrength <= 0.1) {
        await this.db.run(`DELETE FROM ${this.tables.mutations} WHERE id = ?`, [row.id]);
        pruned++;
      } else {
        await this.db.run(
          `UPDATE ${this.tables.mutations} SET strength = ? WHERE id = ?`,
          [newStrength, row.id],
        );
        decayed++;
      }
    }

    return { decayed, pruned };
  }

  /**
   * Agent-scoped, idempotent, atomic decay (spec batch-1 C6).
   *
   * Runs one transaction that (a) inserts the `(agent_id, cycle_id)` guard
   * row FIRST — a replayed cycle id aborts as a no-op before touching any
   * mutation row; (b) deletes this agent's rows already at/below the 0.1
   * prune threshold (pre-existing sub-threshold rows never decay again
   * under `decayAll`'s `> 0.1` selector — this closes that leak); (c)
   * decays the remaining rows, pruning any whose post-decay strength is at
   * or below the threshold. Requires a transaction-capable adapter — the
   * decay unit must be all-or-nothing so a mid-cycle failure cannot
   * double-decay on retry. Runs on SQLite (3.24.0 or later, for the
   * guard's `ON CONFLICT` clause) and on PostgreSQL.
   *
   * Each call writes a fresh `randomUUID()` token into the guard row's
   * `owner_token` and the time into its `applied_at`, reads the token back,
   * and decays only when the row holds its own token; every other call for
   * that cycle returns `skipped`. A token belongs to one call, so two calls
   * in one millisecond never both own a cycle. A guard row an earlier release
   * wrote has no `owner_token`, so its cycle stays applied. Before its
   * transaction the first call adds `owner_token` to a guard table an earlier
   * release made without it; when that `ALTER` fails, the call fails and the
   * next one runs it again.
   *
   * @param agentId - The agent whose mutations decay (other agents' rows
   *   are untouched — the class defect in `decayAll`).
   * @param rate    - Strength subtracted per cycle (typically
   *   `SelfImprovementConfig.personality.decayRate`, default 0.05).
   * @param cycleId - Stable-per-cycle identity (e.g. `day:2026-07-20` UTC
   *   buckets from decay-on-adapt). Replays are no-ops via the guard table.
   */
  async decayForAgent(
    agentId: string,
    rate: number,
    cycleId: string,
  ): Promise<DecayResult & { skipped?: boolean }> {
    if (!Number.isFinite(rate) || rate < 0) {
      throw new Error(
        `PersonalityMutationStore.decayForAgent: rate must be a finite non-negative number, got ${rate}`,
      );
    }
    await this.ensureSchema();
    if (!this.db.transaction) {
      throw new Error(
        'PersonalityMutationStore.decayForAgent requires a transaction-capable storage adapter',
      );
    }
    await this.ensureGuardSchema();
    return this.db.transaction(async (tx) => {
      // Conflict-safe guard INSERT FIRST (no check-then-insert window): a
      // concurrent same-cycle caller's insert does nothing, and ownership is
      // decided by reading back whose token the guard row holds. The loser
      // returns the promised `skipped` no-op instead of a uniqueness error.
      // The token is a UUID, not a time: near 1.8e12 adjacent doubles are
      // 2^-12 apart, so `Date.now() + Math.random()` gives two calls in one
      // millisecond the same number about 1 time in 4096. `ON CONFLICT ...
      // DO NOTHING` is the one form SQLite and PostgreSQL both run: SQLite's
      // `INSERT OR IGNORE` is a syntax error on PostgreSQL.
      const token = randomUUID();
      await tx.run(
        `INSERT INTO ${this.tables.decayCycles} (agent_id, cycle_id, applied_at, owner_token)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (agent_id, cycle_id) DO NOTHING`,
        [agentId, cycleId, Date.now(), token],
      );
      // A guard row an earlier release wrote has no owner_token (NULL).
      const guard = (await tx.get(
        `SELECT owner_token FROM ${this.tables.decayCycles} WHERE agent_id = ? AND cycle_id = ?`,
        [agentId, cycleId],
      )) as { owner_token?: string | null } | null | undefined;
      if (guard?.owner_token !== token) return { decayed: 0, pruned: 0, skipped: true };

      const stale = (await tx.all(
        `SELECT id FROM ${this.tables.mutations} WHERE agent_id = ? AND strength <= 0.1`,
        [agentId],
      )) as Array<{ id: string }>;
      for (const row of stale) {
        await tx.run(`DELETE FROM ${this.tables.mutations} WHERE id = ?`, [row.id]);
      }
      let pruned = stale.length;

      const rows = (await tx.all(
        `SELECT id, strength FROM ${this.tables.mutations} WHERE agent_id = ?`,
        [agentId],
      )) as Array<{ id: string; strength: unknown }>;
      let decayed = 0;
      for (const row of rows) {
        const newStrength = readNumber(row.strength) - rate;
        if (newStrength <= 0.1) {
          await tx.run(`DELETE FROM ${this.tables.mutations} WHERE id = ?`, [row.id]);
          pruned++;
        } else {
          await tx.run(
            `UPDATE ${this.tables.mutations} SET strength = ? WHERE id = ?`,
            [newStrength, row.id],
          );
          decayed++;
        }
      }
      return { decayed, pruned };
    });
  }
}
