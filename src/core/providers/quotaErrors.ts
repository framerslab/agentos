/**
 * @module core/providers/quotaErrors
 *
 * Cross-provider classification of the errors an API key can cause.
 *
 * `isQuotaError()` is the broad test the TTS, STT and web-search providers
 * use to rotate a key: quota and billing answers alike. `classifyKeyFailure()`
 * is the finer test the LLM and Deepgram providers use with {@link ApiKeyPool.markFailed}:
 * it names the kind of failure (quota, auth, billing) by the HTTP status first
 * and by the parsed error envelope second, never by a search of the raw body,
 * so a request that was itself invalid never takes a working key out of
 * rotation. `retryAfterMs()` normalizes a Retry-After header.
 */

/** The HTTP statuses of a throttle or a spent quota or credit: 429, 402 and 456. */
export const QUOTA_STATUS_CODES: ReadonlySet<number> = new Set([429, 402, 456]);

/** The words the providers' quota and throttle answers carry in their bodies, lowercase. */
export const QUOTA_BODY_SIGNALS: readonly string[] = [
  'quota_exceeded',
  'rate_limit_exceeded',
  'insufficient_quota',
  'overloaded_error',
  'resource_exhausted',
  'rate_limit',
];

/**
 * Whether a text (a response body, or an error message that quotes one)
 * names one of the providers' quota signals, in any case.
 */
export function hasQuotaBodySignal(text: string): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return QUOTA_BODY_SIGNALS.some((signal) => lower.includes(signal));
}

/**
 * Whether an HTTP response signals a quota or billing exhaustion that a key
 * pool should treat as "rest this key": 429, 402 or 456, or a body naming one
 * of the providers' quota signals.
 */
export function isQuotaError(status: number, body: string): boolean {
  if (QUOTA_STATUS_CODES.has(status)) return true;
  return hasQuotaBodySignal(body);
}

/** The kinds of failure a key can cause: a throttle or spent quota, a bad or revoked key, an unpaid account. */
export type KeyFailureKind = 'quota' | 'auth' | 'billing';

/** Anthropic's message when an organization's credit is gone (HTTP 400, type invalid_request_error). */
const CREDIT_BALANCE_PREFIX = 'your credit balance is too low';
/**
 * Anthropic's message when usage reaches a spend limit the operator set on the organization or a workspace (HTTP 400,
 * type invalid_request_error; "You have reached your specified API usage limits" or "... specified workspace API
 * usage limits"; platform.claude.com/docs/en/api/rate-limits, read 18 October 2026).
 */
const SPEND_LIMIT_PREFIX = 'you have reached your specified';
/** Anthropic's `error.details.error_code` when the organization's tier has reached its monthly spend cap (HTTP 429, no Retry-After). */
const ENFORCED_SPEND_LIMIT = 'enforced_spend_limit_reached';
/**
 * OpenAI's `error.code` values of a 429 that no wait clears: the prepaid balance is spent, or the organization's, the
 * project's or OpenAI's own monthly limit is reached. "Inspect error.code ... the broader error.type can still be
 * insufficient_quota" (developers.openai.com/api/docs/guides/error-codes, read 3 November 2026), so the code decides.
 */
const OPENAI_BILLING_CODES = new Set([
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
]);

/** Credential codes in Deepgram's 403 envelope. Model access uses INSUFFICIENT_PERMISSIONS. */
const DEEPGRAM_AUTH_CODES = new Set([
  'invalid_auth',
  'invalid_api_key',
  'api_key_invalid',
  'api_key_revoked',
  'api_key_expired',
]);

interface ErrorEnvelope {
  type?: string;
  code?: string;
  message?: string;
  /** Deepgram's top-level `err_code` and `err_msg`. */
  deepgramCode?: string;
  deepgramMessage?: string;
  /** Google's `error.status` (INVALID_ARGUMENT, RESOURCE_EXHAUSTED, ...). */
  status?: string;
  /** The `reason` of each entry of Google's `error.details` (API_KEY_INVALID, ...). */
  reasons?: string[];
  /** Anthropic's `error.details.error_code` (enforced_spend_limit_reached, ...). */
  errorCode?: string;
}

function lower(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase() : '';
}

/** The provider's error envelope: `{ error: { type, code, message } }` or the object itself; null for a body that is not JSON. */
function envelopeOf(body: string): ErrorEnvelope | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const outer = parsed as Record<string, unknown>;
    const inner = outer.error && typeof outer.error === 'object' ? (outer.error as Record<string, unknown>) : outer;
    const details = Array.isArray(inner.details) ? inner.details : [];
    const reasons = details
      .map((detail) => (detail && typeof detail === 'object' ? lower((detail as Record<string, unknown>).reason) : ''))
      .filter((reason) => reason.length > 0);
    const detailsObject = inner.details && typeof inner.details === 'object' && !Array.isArray(inner.details) ? (inner.details as Record<string, unknown>) : null;
    const errorCode = detailsObject ? lower(detailsObject.error_code) : '';
    return {
      type: lower(inner.type), code: lower(inner.code), message: lower(inner.message), status: lower(inner.status),
      reasons, errorCode, deepgramCode: lower(outer.err_code), deepgramMessage: lower(outer.err_msg),
    };
  } catch {
    return null;
  }
}

/**
 * The kind of key failure an HTTP answer is, or null when the answer is not
 * the key's fault (a bad request, a missing model, a server error, a 403 for
 * a disallowed model or region).
 *
 * - 401: `auth`. 403: `auth` only for an envelope type `authentication_error`
 *   (Anthropic), a code `invalid_api_key` (OpenAI), or a message starting
 *   "Invalid authorization token" (Requesty's answer to a bad key, read 17 Oct
 *   2026). A `permission_error` or `insufficient_permissions` is a denial of a
 *   resource the key may not use (a model, a feature, a region), not a revoked
 *   key, and leaves the key in rotation.
 * - 402: `billing`. 429: `billing` when the envelope's type or code is
 *   `insufficient_quota` (OpenAI bills that way), when OpenAI's code is
 *   `credit_balance_exhausted`, `organization_spend_limit_exceeded`,
 *   `project_spend_limit_exceeded` or `organization_usage_limit_exceeded`
 *   (whatever the type), or when Anthropic's `details.error_code` is
 *   `enforced_spend_limit_reached` (the tier's monthly spend cap, no
 *   Retry-After, until the next month), else `quota`. 456: `quota`.
 * - 400: `billing` for Anthropic's credit-balance envelope (type
 *   `invalid_request_error`, a message starting "Your credit balance is too
 *   low") and for a spend limit the operator set on the organization or a
 *   workspace (the same type, a message starting "You have reached your
 *   specified API usage limits" or "... specified workspace API usage limits"); `auth` for Google's invalid-key envelope (a `details` entry with
 *   reason `API_KEY_INVALID`, or the message "API key not valid", which the
 *   Gemini API answers with HTTP 400, read 17 Oct 2026); every other 400 is
 *   null.
 * - Deepgram uses `err_code` and `err_msg` for key-specific refusals and
 *   reports a 429 as a throttle. A 403 for model access leaves the key usable.
 * - A body that is not JSON classifies by status alone.
 */
export function classifyKeyFailure(status: number, body: string, provider?: 'deepgram'): KeyFailureKind | null {
  if (status === 401) return 'auth';
  if (status === 402) return 'billing';
  if (status === 456) return 'quota';
  if (provider === 'deepgram' && status === 429) return 'quota';

  const envelope = envelopeOf(body);
  const type = envelope?.type ?? '';
  const code = envelope?.code ?? '';
  const message = envelope?.message ?? '';
  const reasons = envelope?.reasons ?? [];
  const errorCode = envelope?.errorCode ?? '';
  switch (status) {
    case 403:
      if (provider === 'deepgram') {
        const deepgramCode = envelope?.deepgramCode || code;
        const deepgramMessage = (envelope?.deepgramMessage || message).trim();
        if (/\bmodels?\b/.test(deepgramMessage)) return null;
        if (DEEPGRAM_AUTH_CODES.has(deepgramCode) ||
            /^(?:invalid credentials\b|(?:the )?(?:provided )?api key (?:is )?(?:invalid|revoked|expired)\b|(?:invalid|revoked|expired) api key\b)/.test(deepgramMessage)) {
          return 'auth';
        }
      }
      // A permission_error or insufficient_permissions names a resource the
      // key may not use (a model, a feature), not a revoked key: left alone.
      return type === 'authentication_error' || code === 'invalid_api_key' || message.startsWith('invalid authorization token') ? 'auth' : null;
    case 429:
      return type === 'insufficient_quota' || code === 'insufficient_quota' || OPENAI_BILLING_CODES.has(code) || errorCode === ENFORCED_SPEND_LIMIT
        ? 'billing'
        : 'quota';
    case 400:
      if (type === 'invalid_request_error' && (message.startsWith(CREDIT_BALANCE_PREFIX) || message.startsWith(SPEND_LIMIT_PREFIX))) return 'billing';
      if (reasons.includes('api_key_invalid') || message.startsWith('api key not valid')) return 'auth';
      return null;
    default:
      return null;
  }
}

/**
 * The HTTP status an all-keys-failed error carries when it is thrown before a request goes out: the status of the
 * kind that took the keys out, so the provider health breaker treats a dead pool as it treats that answer (401 for
 * `auth`, 402 for `billing`, 429 for `quota`).
 */
export function statusOfKinds(kinds: readonly KeyFailureKind[]): number {
  if (kinds.includes('billing')) return 402;
  if (kinds.includes('auth')) return 401;
  return 429;
}

/** The longest rest a Retry-After header may ask for, one hour. */
export const DEFAULT_MAX_RETRY_AFTER_MS = 60 * 60_000;

/**
 * A Retry-After header as milliseconds: delta-seconds (a whole non-negative
 * number) or an HTTP-date, bounded to `max`; null for a missing or malformed
 * header, so the caller falls back to its own backoff.
 */
export function retryAfterMs(
  header: string | null | undefined,
  now: number = Date.now(),
  max: number = DEFAULT_MAX_RETRY_AFTER_MS,
): number | null {
  if (header === null || header === undefined) return null;
  const value = header.trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    if (!Number.isFinite(seconds)) return null;
    return Math.min(seconds * 1000, max);
  }
  // An HTTP-date (IMF-fixdate, RFC 850 or asctime) begins with a weekday name.
  if (!/^[A-Za-z]{3}/.test(value)) return null;
  const date = Date.parse(value);
  if (!Number.isFinite(date)) return null;
  return Math.min(Math.max(date - now, 0), max);
}
