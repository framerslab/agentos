/**
 * @module guardrails/ModerationEscalationTracker
 *
 * Atomic, tenant-scoped repeat-offender escalation tracker for live chat moderation.
 * - Uses HMAC-SHA256 keyed sender pseudonyms (never stores raw handles or IPs).
 * - Deduplicates by `messageId` so retries never double-count strikes.
 * - Enforces sliding-window expiry and progressive cooldowns (`2 -> 60s slow-mode`,
 *   `4 -> 15m mute`, `6 -> 30m quarantine + holdResult`) with opaque sender copy so evaders
 *   cannot probe blocklists.
 */
import crypto from 'node:crypto';
import { holdResult } from './guardrailDispatcher';
import type { GuardrailEvaluationResult } from './IGuardrailService';

/** Progressive escalation tier applied to a repeat-offending chat sender. */
export type EscalationTier = 'none' | 'slow_mode' | 'mute' | 'quarantine';

/** Decision returned by {@link ModerationEscalationTracker.checkStatus} and {@link ModerationEscalationTracker.recordStrike}. */
export interface ModerationEscalationDecision {
  tier: EscalationTier;
  strikesInWindow: number;
  blockedUntilMs: number | null;
  retryAfterSec: number;
  /** Opaque sender-facing copy (never discloses matched rule or word). */
  senderMessage: string;
  /** Attached when tier reaches `quarantine` for staff review / appeal queue. */
  holdEvaluation?: GuardrailEvaluationResult;
}

/** Configuration options for {@link ModerationEscalationTracker}. */
export interface ModerationEscalationOptions {
  /** Secret key for tenant-scoped sender HMAC pseudonyms. */
  hmacSecret?: string;
  /** Sliding strike window in ms. Default 15 minutes. */
  windowMs?: number;
  /** Replay deduplication retention window in ms (independent of strike expiry). Default 24 hours. */
  dedupWindowMs?: number;
  /** Strike thresholds. Default: slowMode=2, mute=4, quarantine=6. */
  thresholds?: { slowMode?: number; mute?: number; quarantine?: number };
  /** Cooldown durations in ms. Default: slowMode=60s, mute=15m, quarantine=30m. */
  durationsMs?: { slowMode?: number; mute?: number; quarantine?: number };
  /** Max tracked sender entries before oldest eviction. Default 10_000. */
  maxEntries?: number;
}

interface SenderStrikeState {
  strikes: Array<{ ts: number; messageId: string }>;
  blockedUntilMs: number | null;
  tier: EscalationTier;
  lastSeenMs: number;
}

/** Opaque sender-facing copy used for safety blocks so evaders cannot probe blocklists. */
export const OPAQUE_SAFETY_BLOCK_MESSAGE = 'Not sent. This message breaks the chat safety rules.';

const TIER_RANK: Record<EscalationTier, number> = {
  none: 0,
  slow_mode: 1,
  mute: 2,
  quarantine: 3,
};

/** Tenant-scoped sliding-window strike and progressive cooldown tracker for live chat moderation. */
export class ModerationEscalationTracker {
  private readonly secret: string;
  private readonly windowMs: number;
  private readonly dedupWindowMs: number;
  private readonly slowThreshold: number;
  private readonly muteThreshold: number;
  private readonly quarantineThreshold: number;
  private readonly slowMs: number;
  private readonly muteMs: number;
  private readonly quarantineMs: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, SenderStrikeState>();
  /** Separate bounded replay-dedup table (`pseudonym:messageId -> recordedAtMs`) retained beyond strike-window expiry. */
  private readonly seenMessages = new Map<string, number>();

  constructor(opts: ModerationEscalationOptions = {}) {
    this.secret = opts.hmacSecret || crypto.randomBytes(32).toString('hex');
    this.windowMs = opts.windowMs ?? 15 * 60_000;
    this.dedupWindowMs = opts.dedupWindowMs ?? 24 * 60 * 60_000;
    this.slowThreshold = opts.thresholds?.slowMode ?? 2;
    this.muteThreshold = opts.thresholds?.mute ?? 4;
    this.quarantineThreshold = opts.thresholds?.quarantine ?? 6;
    this.slowMs = opts.durationsMs?.slowMode ?? 60_000;
    this.muteMs = opts.durationsMs?.mute ?? 15 * 60_000;
    this.quarantineMs = opts.durationsMs?.quarantine ?? 30 * 60_000;
    this.maxEntries = opts.maxEntries ?? 10_000;
  }

  /** Computes an unambiguous, tenant-scoped HMAC-SHA256 pseudonym for `(tenantId, senderId)`. */
  pseudonym(tenantId: string, senderId: string): string {
    return crypto
      .createHmac('sha256', this.secret)
      .update(JSON.stringify([tenantId, senderId]))
      .digest('hex')
      .slice(0, 32);
  }

  /** Checks whether a sender is currently under an active escalation cooldown. */
  checkStatus(tenantId: string, senderId: string, nowMs = Date.now()): ModerationEscalationDecision {
    const key = this.pseudonym(tenantId, senderId);
    const state = this.entries.get(key);
    if (!state) {
      return {
        tier: 'none',
        strikesInWindow: 0,
        blockedUntilMs: null,
        retryAfterSec: 0,
        senderMessage: OPAQUE_SAFETY_BLOCK_MESSAGE,
      };
    }
    this.pruneState(state, nowMs);
    if (state.blockedUntilMs !== null && nowMs < state.blockedUntilMs) {
      return {
        tier: state.tier,
        strikesInWindow: state.strikes.length,
        blockedUntilMs: state.blockedUntilMs,
        retryAfterSec: Math.max(1, Math.ceil((state.blockedUntilMs - nowMs) / 1000)),
        senderMessage: OPAQUE_SAFETY_BLOCK_MESSAGE,
      };
    }
    if (state.strikes.length === 0) {
      this.entries.delete(key);
    }
    return {
      tier: 'none',
      strikesInWindow: state.strikes.length,
      blockedUntilMs: null,
      retryAfterSec: 0,
      senderMessage: OPAQUE_SAFETY_BLOCK_MESSAGE,
    };
  }

  /**
   * Atomically records a moderation block for `(tenantId, senderId, messageId)`.
   * Repeated calls with the same `messageId` are idempotent and never double-count.
   */
  recordStrike(
    tenantId: string,
    senderId: string,
    messageId: string,
    nowMs = Date.now()
  ): ModerationEscalationDecision {
    const key = this.pseudonym(tenantId, senderId);
    const dedupKey = `${key}:${messageId}`;
    const seenAt = this.seenMessages.get(dedupKey);
    const isDuplicate = seenAt !== undefined && nowMs - seenAt <= this.dedupWindowMs;

    // Check duplicates BEFORE allocating/evicting sender state so a replay can never evict another active sender
    if (isDuplicate) {
      const existing = this.entries.get(key);
      if (existing) this.pruneState(existing, nowMs);
      const activeUntil = existing && existing.blockedUntilMs !== null && nowMs < existing.blockedUntilMs ? existing.blockedUntilMs : null;
      const tier = existing && activeUntil !== null ? existing.tier : 'none';
      const count = existing ? existing.strikes.length : 0;
      return {
        tier,
        strikesInWindow: count,
        blockedUntilMs: activeUntil,
        retryAfterSec: activeUntil !== null ? Math.max(1, Math.ceil((activeUntil - nowMs) / 1000)) : 0,
        senderMessage: OPAQUE_SAFETY_BLOCK_MESSAGE,
        ...(tier === 'quarantine'
          ? {
              holdEvaluation: holdResult('REPEAT_MODERATION_STRIKES', {
                metadata: { strikesInWindow: count, tier: 'quarantine' },
              }),
            }
          : {}),
      };
    }

    let state = this.entries.get(key);
    if (!state) {
      if (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey) this.entries.delete(oldestKey);
      }
      state = { strikes: [], blockedUntilMs: null, tier: 'none', lastSeenMs: nowMs };
      this.entries.set(key, state);
    }

    this.pruneState(state, nowMs);
    state.lastSeenMs = nowMs;

    // Prune ONLY expired dedup entries from the insertion-ordered head; stop at the first live entry (O(1) amortized)
    if (this.seenMessages.size >= this.maxEntries * 4) {
      for (const [k, ts] of this.seenMessages) {
        if (nowMs - ts <= this.dedupWindowMs) break;
        this.seenMessages.delete(k);
      }
    }
    this.seenMessages.set(dedupKey, nowMs);
    state.strikes.push({ ts: nowMs, messageId });

    const count = state.strikes.length;
    const activeTier: EscalationTier =
      state.blockedUntilMs !== null && nowMs < state.blockedUntilMs ? state.tier : 'none';

    let computedTier: EscalationTier = 'none';
    let computedDuration = 0;
    if (count >= this.quarantineThreshold) {
      computedTier = 'quarantine';
      computedDuration = this.quarantineMs;
    } else if (count >= this.muteThreshold) {
      computedTier = 'mute';
      computedDuration = this.muteMs;
    } else if (count >= this.slowThreshold) {
      computedTier = 'slow_mode';
      computedDuration = this.slowMs;
    }

    // Preserve the stronger of the active cooldown tier and the newly computed tier
    const effectiveTier = TIER_RANK[computedTier] >= TIER_RANK[activeTier] ? computedTier : activeTier;
    if (computedDuration > 0) {
      state.blockedUntilMs = Math.max(state.blockedUntilMs ?? 0, nowMs + computedDuration);
    }
    state.tier = effectiveTier;

    const activeUntil = state.blockedUntilMs !== null && nowMs < state.blockedUntilMs ? state.blockedUntilMs : null;
    const retryAfterSec = activeUntil !== null ? Math.max(1, Math.ceil((activeUntil - nowMs) / 1000)) : 0;

    return {
      tier: effectiveTier,
      strikesInWindow: count,
      blockedUntilMs: activeUntil,
      retryAfterSec,
      senderMessage: OPAQUE_SAFETY_BLOCK_MESSAGE,
      ...(effectiveTier === 'quarantine'
        ? {
            holdEvaluation: holdResult('REPEAT_MODERATION_STRIKES', {
              metadata: { strikesInWindow: count, tier: 'quarantine' },
            }),
          }
        : {}),
    };
  }

  /** Clears expired entries (e.g. on daily UTC wipe). */
  clearAll(): void {
    this.entries.clear();
    this.seenMessages.clear();
  }

  private pruneState(state: SenderStrikeState, nowMs: number): void {
    state.strikes = state.strikes.filter((s) => nowMs - s.ts <= this.windowMs);
    if (state.blockedUntilMs !== null && nowMs >= state.blockedUntilMs) {
      state.blockedUntilMs = null;
      state.tier = 'none';
    }
  }
}
