/**
 * @module guardrails/degradedModeration
 *
 * Explicit state-machine resolution for degraded moderation states when an LLM/contextual judge
 * times out, returns malformed output, or exhausts all configured failover providers.
 *
 * - `read_only` (AdSense surfaces such as `term.*` and `aiwars.tv`): pauses new message posts
 *   while keeping existing chat readable and alerting operators (`unavailable: true`).
 * - `lists_only_no_links` (non-AdSense financial surfaces such as `wager.top`): allows plain text
 *   only if deterministic safety/financial guards passed AND the message contains zero URLs.
 */
import type { ModerationDecision } from './contentModeration';

/** Surface-level policy applied when an AI/contextual moderation judge is unavailable. */
export type DegradedModerationPolicy = 'read_only' | 'lists_only_no_links';

/** Reported health state of the moderation pipeline after resolving a decision. */
export type ModerationHealthState =
  | 'healthy'
  | 'degraded_read_only'
  | 'degraded_lists_only_no_links';

/** Outcome produced by {@link resolveDegradedModeration}. */
export interface DegradedResolution {
  allowed: boolean;
  healthState: ModerationHealthState;
  senderMessage?: string;
  operatorAlert: boolean;
}

/** Optional contextual-judge identification for {@link resolveDegradedModeration}. */
export interface DegradedModerationOptions {
  /**
   * Guardrail IDs of external contextual/LLM judges allowed to degrade under `lists_only_no_links`.
   * Plain text is admitted during an outage ONLY when every failed guard is listed here so a failing
   * deterministic safety or financial guard can never be bypassed.
   */
  contextualJudgeIds?: readonly string[];
}

const ANY_URL_RE =
  /(?:https?:\/\/\S+|www\.\S+|(?<![\p{L}\p{N}@._$-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+(?:xn--[a-z0-9-]{2,59}|\p{L}{2,63})(?:\/\S*)?(?![\p{L}\p{N}_-]|\.\p{L}|\.\p{N}))/iu;

/**
 * Resolves a {@link ModerationDecision} under an explicit degraded-mode policy when a judge is unavailable.
 */
export function resolveDegradedModeration(
  decision: ModerationDecision,
  rawText: string,
  policy: DegradedModerationPolicy,
  options?: DegradedModerationOptions
): DegradedResolution {
  // Rule-based refusal or hold ALWAYS wins over degraded fallback
  if (!decision.unavailable) {
    if (decision.outcome === 'refuse' || decision.outcome === 'hold') {
      return {
        allowed: false,
        healthState: 'healthy',
        senderMessage: 'Not sent. This message breaks the chat safety rules.',
        operatorAlert: false,
      };
    }
    return {
      allowed: true,
      healthState: 'healthy',
      operatorAlert: false,
    };
  }

  // Only a guard outage (`unavailable === true`) prevented allow
  if (policy === 'read_only') {
    return {
      allowed: false,
      healthState: 'degraded_read_only',
      senderMessage: 'Chat check is down. Try again soon.',
      operatorAlert: true,
    };
  }

  // `lists_only_no_links`: admit plain text ONLY when every failed guard was an external contextual judge
  // (never bypass a deterministic safety or financial guard failure). When `decision.unavailable === true`,
  // every `block` evaluation in `decision.evaluations` is a guard failure (rule blocks return `unavailable: false`).
  const judgeIds = new Set(options?.contextualJudgeIds ?? []);
  const failedGuardIds = new Set<string>();
  const decidingId = decision.deciding?.metadata?.guardrailId;
  if (typeof decidingId === 'string' && decidingId) {
    failedGuardIds.add(decidingId);
  }
  for (const ev of decision.evaluations) {
    if (ev.action === 'block') {
      const gid = ev.metadata?.guardrailId;
      if (typeof gid === 'string' && gid) {
        failedGuardIds.add(gid);
      } else {
        // Unnamed failing guard cannot be proven to be an external contextual judge -> fail closed
        failedGuardIds.add('__unknown_guard__');
      }
    }
  }
  const onlyContextualJudgeFailed =
    judgeIds.size > 0 &&
    failedGuardIds.size > 0 &&
    Array.from(failedGuardIds).every((id) => judgeIds.has(id));

  if (!onlyContextualJudgeFailed) {
    return {
      allowed: false,
      healthState: 'degraded_read_only',
      senderMessage: 'Chat check is down. Try again soon.',
      operatorAlert: true,
    };
  }

  // `lists_only_no_links`: refuse links/URLs during outage, allow plain ticker talk
  if (ANY_URL_RE.test(rawText)) {
    return {
      allowed: false,
      healthState: 'degraded_lists_only_no_links',
      senderMessage: 'Links are temporarily paused while chat checks recover.',
      operatorAlert: true,
    };
  }

  return {
    allowed: true,
    healthState: 'degraded_lists_only_no_links',
    operatorAlert: true,
  };
}
