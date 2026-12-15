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

export type DegradedModerationPolicy = 'read_only' | 'lists_only_no_links';

export type ModerationHealthState =
  | 'healthy'
  | 'degraded_read_only'
  | 'degraded_lists_only_no_links';

export interface DegradedResolution {
  allowed: boolean;
  healthState: ModerationHealthState;
  senderMessage?: string;
  operatorAlert: boolean;
}

const ANY_URL_RE = /(?:https?:\/\/|www\.|[a-z0-9-]+\.(?:com|net|org|io|ai|gg|tv|me|ly|co|top)\/)/i;

export function resolveDegradedModeration(
  decision: ModerationDecision,
  rawText: string,
  policy: DegradedModerationPolicy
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
