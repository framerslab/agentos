/**
 * @fileoverview Who a conversation belongs to: the user named on it. The conversation manager and the GMI manager
 * both refuse another user by this rule.
 */
import { GMIError, GMIErrorCode } from '../utils/errors.js';

/** User ids that name nobody. A conversation held under one has no owner yet. */
export const PLACEHOLDER_USER_IDS: readonly string[] = ['', 'anonymous_user', 'anonymous', 'system', 'guest'];

/** The user an id names, or undefined for a missing, blank or placeholder id. */
export function namedUser(userId: string | null | undefined): string | undefined {
  return typeof userId === 'string' && userId.trim() !== '' && !PLACEHOLDER_USER_IDS.includes(userId) ? userId : undefined;
}

/**
 * Refuses a caller who is not the owner. Something with no owner is open to any caller, so a visitor who signs in
 * keeps the conversation; something with an owner is refused to every other id, a placeholder included.
 *
 * @throws {GMIError} `PERMISSION_DENIED`. The error names neither user.
 */
export function assertOwner(kind: 'conversation' | 'session', owner: string | null | undefined, caller: string | null | undefined): void {
  const named = namedUser(owner);
  if (named === undefined || named === caller) return;
  throw new GMIError(`This ${kind} belongs to another user.`, GMIErrorCode.PERMISSION_DENIED, { kind });
}
