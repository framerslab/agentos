/**
 * @fileoverview Who a conversation belongs to: the user named on it. The conversation manager and the GMI manager
 * both refuse another user by this rule.
 */
import { GMIError, GMIErrorCode } from '../utils/errors.js';

/** What a user can own. A host may number each on its own, so the two never share a record. */
export type OwnedKind = 'conversation' | 'session';

/**
 * Ids a host gives a visitor it does not know yet. A conversation held under one has no owner, so whoever holds its id
 * can continue it. `system` is not one: what a host runs as itself belongs to it.
 */
export const PLACEHOLDER_USER_IDS: readonly string[] = ['', 'anonymous_user', 'anonymous', 'guest'];

/** The user an id names, or undefined for a missing, blank or placeholder id. */
export function namedUser(userId: string | null | undefined): string | undefined {
  return typeof userId === 'string' && userId.trim() !== '' && !PLACEHOLDER_USER_IDS.includes(userId) ? userId : undefined;
}

/**
 * Whether a caller may use what an owner holds. With no named owner anybody may, so a visitor who signs in keeps the
 * conversation; with one, only that id may, and a placeholder is not it.
 */
export function isOwner(owner: string | null | undefined, caller: string | null | undefined): boolean {
  const named = namedUser(owner);
  return named === undefined || named === caller;
}

/** The refusal another user gets. It names neither user. */
export function notTheOwner(kind: OwnedKind): GMIError {
  return new GMIError(`This ${kind} belongs to another user.`, GMIErrorCode.PERMISSION_DENIED, { kind });
}

/**
 * What a turn hands back of its conversation: nothing once somebody else owns it, as when a visitor's turn still runs
 * while the person who signed in goes on in the same conversation.
 */
export function conversationFor<T>(
  context: { userId?: string; toJSON(): T } | undefined,
  userId: string | undefined,
  shared = false,
): T | undefined {
  return context && (shared || isOwner(context.userId, userId)) ? context.toJSON() : undefined;
}
