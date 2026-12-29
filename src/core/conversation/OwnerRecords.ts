/**
 * @fileoverview Who a conversation or a session belongs to, recorded where a restart and another process find it: the
 * first named user to open it. The rule itself is in conversationOwner.ts.
 */
import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { namedUser, type OwnedKind } from './conversationOwner.js';

/** How many owners a process remembers when there is no database to hold them. The oldest are let go. */
const MAX_REMEMBERED = 10_000;

export class OwnerRecords {
  /** The owners recorded here while there is no database. */
  private readonly remembered = new Map<string, string>();

  /** @param stored - The database and table the records are kept in; left out, they last as long as this object. */
  constructor(private readonly stored?: { adapter: StorageAdapter; table: string }) {}

  /**
   * The owner, or undefined while no named user has opened it. A database is asked every time: another process can
   * have deleted what was owned, and somebody else opened its id since.
   */
  async ownerOf(kind: OwnedKind, id: string): Promise<string | undefined> {
    if (!this.stored) return this.remembered.get(`${kind}:${id}`);
    const row = await this.stored.adapter.get<{ user_id: string }>(
      `SELECT user_id FROM ${this.stored.table} WHERE kind = ? AND id = ?`,
      [kind, id],
    );
    return row?.user_id;
  }

  /**
   * Records the caller as the owner when there is none, and gives the owner. Of two users who come first at once, in
   * one process or in two, both are given the same one. A placeholder id is never recorded.
   */
  async claim(kind: OwnedKind, id: string, userId: string): Promise<string | undefined> {
    const owner = await this.ownerOf(kind, id);
    const caller = namedUser(userId);
    if (owner !== undefined || caller === undefined) return owner;
    if (!this.stored) return this.remember(`${kind}:${id}`, caller);
    await this.stored.adapter.run(
      `INSERT INTO ${this.stored.table} (kind, id, user_id, claimed_at) VALUES (?, ?, ?, ?) ON CONFLICT (kind, id) DO NOTHING`,
      [kind, id, caller, Date.now()],
    );
    return this.ownerOf(kind, id);
  }

  /** Lets go of an owner, once what they owned is deleted. */
  async forget(kind: OwnedKind, id: string): Promise<void> {
    this.remembered.delete(`${kind}:${id}`);
    await this.stored?.adapter.run(`DELETE FROM ${this.stored.table} WHERE kind = ? AND id = ?`, [kind, id]);
  }

  /** Keeps the first owner: another turn can have recorded one while this one waited. */
  private remember(key: string, owner: string): string {
    const first = this.remembered.get(key);
    if (first !== undefined) return first;
    if (this.remembered.size >= MAX_REMEMBERED) this.remembered.delete(this.remembered.keys().next().value!);
    this.remembered.set(key, owner);
    return owner;
  }
}
