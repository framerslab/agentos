/**
 * @fileoverview Who sent a webhook: the signature checks that more than one channel or carrier needs.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { parse as parseQueryString, stringify as stringifyQueryString } from 'node:querystring';

/** The HTTP request behind a webhook, as far as the check of its sender reads it. */
export interface WebhookRequest {
  /** The public address the platform called, exactly as it called it. Twilio signs it. */
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
  /** The body as it arrived, before it was parsed. Meta signs these bytes. */
  rawBody?: string | Uint8Array;
}

/** A header's value, whatever the letter case of its name. The first one, when Node or Express gives several. */
export function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  }
  return undefined;
}

/**
 * Compares a computed signature with the received one in constant time. A
 * length mismatch is a plain mismatch.
 *
 * @param expected - The signature computed from the request.
 * @param received - The signature header value.
 * @returns Whether they are equal.
 */
export function signaturesMatch(expected: string, received: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Whether Twilio signed a form webhook: HMAC-SHA1, keyed on the auth token, over the address followed by each field's
 * name and value. The names are sorted in code-unit order, as twilio-node sorts them, and a repeated field gives each
 * of its distinct values, sorted.
 *
 * @param url - The full address Twilio called. Every form of it that twilio-node accepts is tried.
 * @param fields - The form's fields, each with its distinct values.
 */
export function signedByTwilio(
  authToken: string,
  url: string,
  fields: ReadonlyMap<string, ReadonlySet<string>>,
  signature: string,
): boolean {
  let signed = '';
  for (const name of [...fields.keys()].sort()) {
    for (const value of [...fields.get(name)!].sort()) signed += name + value;
  }
  return twilioUrlVariants(url).some((form) =>
    signaturesMatch(createHmac('sha1', authToken).update(form + signed).digest('base64'), signature),
  );
}

/** Whether Meta signed a webhook: `sha256=` and the HMAC-SHA256 of the body as it arrived, keyed on the app secret. */
export function signedByMeta(appSecret: string, rawBody: string | Uint8Array, signature: string): boolean {
  return signaturesMatch(`sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`, signature);
}

/**
 * The forms of a webhook URL that twilio-node's `validateRequest` checks,
 * because Twilio signs some requests with the port and some without: the URL
 * without its port, the URL with its port (the scheme's standard port when it
 * has none), and both of those with the query re-encoded by
 * `node:querystring`. The URL exactly as given comes first.
 *
 * @param url - The full URL Twilio requested.
 * @returns The distinct URL forms to try.
 */
function twilioUrlVariants(url: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return [url];
  }
  const withoutPort = new URL(parsed);
  withoutPort.port = '';
  const portForms = [withoutPort.toString(), parsed.port ? parsed.toString() : withStandardPort(parsed)];
  return [...new Set([url, ...portForms, ...portForms.map(withLegacyQueryString)])];
}

/** The URL with `:443` (https) or `:80` after the host, which `URL` itself would drop. */
function withStandardPort(parsed: URL): string {
  const port = parsed.protocol === 'https:' ? ':443' : ':80';
  const credentials = parsed.username || parsed.password
    ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
    : '';
  return `${parsed.protocol}//${credentials}${parsed.host}${port}${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/**
 * The URL with its query re-encoded by `node:querystring`, as twilio-node's
 * legacy check does. `maxKeys: 0` lifts the parser's default 1,000-entry
 * cap: with the cap, entries past the first 1,000 are dropped, so padding a
 * signed URL with empty `&` entries and an extra parameter would normalize
 * back to the signed URL and the extra parameter would pass unsigned.
 */
function withLegacyQueryString(url: string): string {
  const parsed = new URL(url);
  if (!parsed.search) return url;
  const query = parseQueryString(parsed.search.slice(1), '&', '=', { maxKeys: 0 });
  parsed.search = '';
  return `${parsed.toString()}?${stringifyQueryString(query)}`;
}
