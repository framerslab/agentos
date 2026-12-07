/**
 * @fileoverview Stores of the numbers paired under the `pairing` inbound policy.
 *
 * A number is kept in E.164 exactly as given; `CallManager` normalizes it first. Numbers are caller data: the
 * stores never log them and keep nothing else about the caller.
 *
 * @module @framers/agentos/io/channels/telephony/PairingStore
 */

import type { StorageAdapter } from '@framers/sql-storage-adapter';
import type { IPairingStore } from './types.js';

/** Refuses anything but an E.164 number, so a store holds nothing else. */
function e164(number: string): string {
  if (!/^\+[1-9]\d{1,14}$/.test(number)) throw new Error('pairing store numbers are E.164');
  return number;
}

/** Paired numbers held in this process. They are lost when it exits; a shared deployment uses {@link SqlPairingStore}. */
export class InMemoryPairingStore implements IPairingStore {
  private readonly numbers = new Set<string>();

  /** @param numbers - Numbers paired from the start, in E.164. */
  constructor(numbers: Iterable<string> = []) {
    for (const number of numbers) this.numbers.add(e164(number));
  }

  /** Whether the number is paired. */
  async has(number: string): Promise<boolean> {
    return this.numbers.has(number);
  }

  /** Pairs the number. */
  async add(number: string): Promise<void> {
    this.numbers.add(e164(number));
  }

  /** Unpairs the number. */
  async remove(number: string): Promise<void> {
    this.numbers.delete(number);
  }
}

function tablePrefix(prefix: string): string {
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(prefix)) throw new Error('invalid pairing table prefix');
  return prefix;
}

/**
 * SQLite and PostgreSQL DDL for {@link SqlPairingStore}: one table, `<prefix>_paired_numbers`, keyed by number.
 *
 * @param prefix - Table name prefix (`telephony` by default): lower-case letters, digits and `_`, starting with a letter.
 * @returns The DDL to run once before the store is used.
 */
export function pairingStoreDdl(prefix = 'telephony'): string {
  const p = tablePrefix(prefix);
  return `CREATE TABLE IF NOT EXISTS ${p}_paired_numbers (phone_number TEXT PRIMARY KEY, paired_at BIGINT NOT NULL);`;
}

/** Paired numbers in the host's SQLite or PostgreSQL database, through `@framers/sql-storage-adapter`. */
export class SqlPairingStore implements IPairingStore {
  private readonly table: string;

  /**
   * @param db - The host's adapter, with {@link pairingStoreDdl} already run.
   * @param prefix - The prefix the DDL was run with.
   */
  constructor(private readonly db: StorageAdapter, prefix = 'telephony') {
    this.table = `${tablePrefix(prefix)}_paired_numbers`;
  }

  /** Whether the number is paired. */
  async has(number: string): Promise<boolean> {
    const row = await this.db.get<{ phone_number: string }>(`SELECT phone_number FROM ${this.table} WHERE phone_number = ?`, [number]);
    return Boolean(row);
  }

  /** Pairs the number; pairing it again keeps the first time it was paired. */
  async add(number: string): Promise<void> {
    await this.db.run(`INSERT INTO ${this.table} (phone_number, paired_at) VALUES (?, ?) ON CONFLICT (phone_number) DO NOTHING`, [e164(number), Date.now()]);
  }

  /** Unpairs the number. */
  async remove(number: string): Promise<void> {
    await this.db.run(`DELETE FROM ${this.table} WHERE phone_number = ?`, [number]);
  }
}
