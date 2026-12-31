/**
 * @module core/llm/providers/provider-api-roots
 *
 * The API roots each provider documents for its own service, and whether a base
 * URL is one of them or an endpoint of the host's own. This module has no
 * imports, so any layer can use it without a cycle.
 */

/**
 * API roots a provider documents for its own service, each serving the
 * provider's own model names: a base URL among them picks a region, not a
 * custom endpoint. The model calls compare the one `resolveBaseUrl`
 * (src/api/model.ts) gives, the first set source of the call's, the global
 * default's and the provider's base-URL variable, so an empty or
 * whitespace-only value at the call or the default never reaches the
 * comparison: the next source does. OpenAI's root is https://api.openai.com/v1,
 * where agentos sends an OpenAI call with no base URL (OPENAI_DEFAULT_BASE_URL
 * in OpenAIProvider.ts) and where OpenAI's API reference sends its requests
 * (https://developers.openai.com/api/reference/resources/embeddings/methods/create).
 * Its regional roots put a region's prefix before that host: OpenAI's data
 * residency guide says to "add the domain prefix as defined in the table below
 * to each request", its table names the us, eu, au, ca, jp, in, sg, kr, gb and
 * ae prefixes, and its examples send to https://us.api.openai.com/v1 and
 * https://eu.api.openai.com/v1
 * (https://developers.openai.com/api/docs/guides/your-data, read 2026-10-29).
 * MiniMax's global root is https://api.minimax.io/v1
 * (https://platform.minimax.io/docs/api-reference/text-openai-api; images at
 * https://platform.minimax.io/docs/api-reference/image-generation-t2i). Its
 * China root is https://api.minimax.cn/v1
 * (https://platform.minimax.cn/docs/api-reference/text-openai-api; images at
 * https://platform.minimax.cn/docs/api-reference/image-generation-t2i), where
 * MiniMax's CLI moved its China region on 28 Sep 2026
 * (https://github.com/MiniMax-AI/cli/commit/8746d48fa6e8c5ae9872a0baac8ed1ae5efd42d4).
 * https://api.minimaxi.com/v1 is the older China root. MiniMax's documentation
 * does not name it, but it answers as MiniMax's API (a request without a key
 * gets MiniMax's own authentication error, as on api.minimax.cn; checked
 * 2026-10-26), so it stays a root and a configuration that sends to it keeps
 * working.
 * Opper's root is https://api.opper.ai/v3/compat, where agentos sends an Opper
 * call with no base URL (OPPER_DEFAULT_BASE_URL in OpperProvider.ts) and under
 * which Opper's API reference serves its OpenAI-compatible chat, embeddings
 * and models routes (https://api.opper.ai/v3/openapi.yaml, read 2026-12-02).
 * Voight's root is https://gateway.voight.xyz/v1, where agentos sends a Voight
 * call with no base URL (VOIGHT_DEFAULT_BASE_URL in VoightProvider.ts;
 * https://docs.voight.xyz/gateway/quickstart, read 2026-12-31).
 */
const PROVIDER_API_ROOTS: Record<string, readonly string[]> = {
  openai: [
    'https://api.openai.com/v1',
    ...['us', 'eu', 'au', 'ca', 'jp', 'in', 'sg', 'kr', 'gb', 'ae'].map((region) => `https://${region}.api.openai.com/v1`),
  ],
  minimax: ['https://api.minimax.io/v1', 'https://api.minimax.cn/v1', 'https://api.minimaxi.com/v1'],
  anthropic: ['https://api.anthropic.com'],
  opper: ['https://api.opper.ai/v3/compat'],
  voight: ['https://gateway.voight.xyz/v1'],
};

/**
 * `url` as a request built on it is sent: surrounding whitespace and every
 * trailing slash removed, as MiniMax's image provider removes them before it
 * appends a path, then parsed as fetch parses a URL, which lowercases the
 * scheme and the host and drops a default port
 * (https://url.spec.whatwg.org/#scheme-state,
 * https://url.spec.whatwg.org/#concept-domain-to-ascii,
 * https://url.spec.whatwg.org/#port-state). Undefined when nothing is left
 * or the URL does not parse.
 */
export function normalizedBaseUrl(url: string): string | undefined {
  const trimmed = url.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed[end - 1] === '/') end -= 1;
  if (end === 0) return undefined;
  try {
    return new URL(trimmed.slice(0, end)).href;
  } catch {
    return undefined;
  }
}

/**
 * Whether `url`, the base URL a call is sent with, is one other than
 * an API root `provider` documents for its own service (see
 * {@link PROVIDER_API_ROOTS}): a proxy, or a server that speaks the provider's
 * API and may serve any model under any name. The two are compared as the
 * request is sent (see {@link normalizedBaseUrl}): the letter case of the
 * scheme and the host, a default port, surrounding whitespace and trailing
 * slashes make no difference. An unset URL is not custom: the call then goes to
 * the provider's own endpoint. A caller reads an empty or whitespace-only URL
 * as unset before it asks. A URL that does not parse is custom, as any other is.
 *
 * @param provider - A provider id such as `'openai'`.
 * @param url - The base URL, or `undefined` when none is set.
 */
export function isCustomBaseUrl(provider: string, url: string | undefined): boolean {
  if (url === undefined) return false;
  const roots = PROVIDER_API_ROOTS[provider];
  if (!roots) return true;
  const sent = normalizedBaseUrl(url);
  return sent === undefined || !roots.some((root) => normalizedBaseUrl(root) === sent);
}
