/**
 * @fileoverview Who trained the model a seat runs on. A native provider on
 * its own endpoint gives its maker; a host of other makers' models gives the
 * model id's `<maker>/` prefix (or Venice's hyphenated maker prefix); Ollama,
 * a custom endpoint and an id with no known prefix give undefined, and
 * undefined never counts as a vendor.
 */
import { baseUrlIfSet, providerEnvVars } from '../../model.js';
import { providersWhere } from '../../../core/llm/providers/provider-rows.js';

const NATIVE_VENDORS: Record<string, string> = {
  anthropic: 'anthropic',
  'claude-code-cli': 'anthropic',
  openai: 'openai',
  gemini: 'google',
  'gemini-cli': 'google',
  xai: 'xai',
  mistral: 'mistral',
};

const HOST_PROVIDERS: ReadonlySet<string> = new Set(providersWhere((row) => row.hostsOtherMakers === true));

/** Spellings of one maker, lower-cased, mapped to one name. */
const VENDOR_ALIASES: Record<string, string> = {
  'meta-llama': 'meta',
  meta: 'meta',
  mistralai: 'mistral',
  mistral: 'mistral',
  'x-ai': 'xai',
  xai: 'xai',
  venice: 'venice',
  'z-ai': 'zai',
  'zai-org': 'zai',
  zai: 'zai',
  google: 'google',
  anthropic: 'anthropic',
  openai: 'openai',
  deepseek: 'deepseek',
  qwen: 'qwen',
  alibaba: 'alibaba',
  microsoft: 'microsoft',
  nvidia: 'nvidia',
  cohere: 'cohere',
  perplexity: 'perplexity',
  amazon: 'amazon',
  moonshotai: 'moonshot',
  moonshot: 'moonshot',
};

/** The endpoints a native provider serves its own models from. */
const OWN_ENDPOINTS: Record<string, RegExp> = {
  openai: /^https:\/\/api\.openai\.com(\/|$)/i,
  anthropic: /^https:\/\/api\.anthropic\.com(\/|$)/i,
  gemini: /^https:\/\/generativelanguage\.googleapis\.com(\/|$)/i,
  xai: /^https:\/\/api\.x\.ai(\/|$)/i,
  mistral: /^https:\/\/api\.mistral\.ai(\/|$)/i,
};

function isProviderOwnEndpoint(provider: string, baseUrl: string): boolean {
  const own = OWN_ENDPOINTS[provider];
  return own ? own.test(baseUrl) : false;
}

/**
 * Whether a provider hosts other makers' models (`openrouter`, `together`,
 * `groq`, `bf16`), so the maker a model id names says who trained it.
 *
 * @param provider - A provider id.
 * @returns True for a host provider.
 */
export function isHostProvider(provider: string): boolean {
  return HOST_PROVIDERS.has(provider);
}

/** A vendor name, lower-cased and passed through the alias table. */
export function normalizeVendor(name: string): string {
  const lower = name.trim().toLowerCase();
  return VENDOR_ALIASES[lower] ?? lower;
}

/**
 * The maker a hosted model id names (`meta-llama/...` → `meta`), or undefined
 * (`openrouter/auto`, `bf16/auto`, `bf16/auto:fast`, no prefix). A redundant
 * `bf16/` wrapper around a vendor slug (`bf16/deepseek/...`) is unwrapped so
 * vendor-distinct seating sees the same maker that `resolveModelOption` sends.
 */
export function makerOfHostedModel(model: string): string | undefined {
  const slash = model.indexOf('/');
  if (slash <= 0) return undefined;
  const prefix = model.slice(0, slash).toLowerCase();
  if (prefix === 'bf16') {
    const rest = model.slice(slash + 1);
    const innerSlash = rest.indexOf('/');
    if (innerSlash <= 0) return undefined;
    const innerPrefix = rest.slice(0, innerSlash).toLowerCase();
    if (innerPrefix === 'openrouter' || innerPrefix === 'bf16') return undefined;
    return normalizeVendor(innerPrefix);
  }
  if (prefix === 'openrouter') return undefined;
  return normalizeVendor(prefix);
}

/**
 * The maker a Venice AI model id names, or undefined when unknown.
 * Venice hosts models from multiple makers using hyphenated prefixes rather
 * than `<maker>/` slugs (for example `z-ai-glm-5-3-flash`, `venice-uncensored-1-2`).
 */
export function makerOfVeniceModel(model: string): string | undefined {
  const slashMaker = makerOfHostedModel(model);
  if (slashMaker) return slashMaker;
  const lower = model.trim().toLowerCase();
  if (lower.startsWith('venice-')) return 'venice';
  if (lower.startsWith('z-ai-') || lower.startsWith('zai-') || lower.startsWith('olafangensan-')) return 'zai';
  if (/^qwen\d*-/.test(lower)) return 'qwen';
  if (lower.startsWith('deepseek-')) return 'deepseek';
  if (lower.startsWith('llama-') || lower.startsWith('meta-')) return 'meta';
  if (lower.startsWith('mistral-') || lower.startsWith('dolphin-mistral-')) return 'mistral';
  return undefined;
}

/** Two ids are one model when the text after the last `/` matches, ignoring case. */
export function sameModelId(a: string, b: string): boolean {
  const tail = (s: string) => s.slice(s.lastIndexOf('/') + 1).toLowerCase();
  return tail(a) === tail(b);
}

/**
 * Who trained the model a seat ran on, or undefined when that cannot be
 * determined. `opts.vendor` (declared on the pool entry or the fixed seat)
 * wins; a native provider on its own endpoint gives its maker, and on a
 * custom base URL (`opts.baseUrl`, or the provider's URL variable when none
 * is given) gives undefined; a host gives the model id's maker prefix. An
 * empty or whitespace-only URL counts as none, as every call reads one
 * ({@link baseUrlIfSet}), so the next source decides.
 *
 * @param provider - The provider id the seat runs on, such as `'openrouter'`.
 * @param model - The model id sent to that provider.
 * @param opts - A declared `vendor`, and the `baseUrl` the call goes to.
 * @returns The vendor, lower-cased (`'anthropic'`, `'meta'`), or undefined.
 */
export function vendorOf(provider: string, model: string, opts: { vendor?: string; baseUrl?: string } = {}): string | undefined {
  if (opts.vendor) return normalizeVendor(opts.vendor);
  const native = NATIVE_VENDORS[provider];
  if (native) {
    const urlVar = providerEnvVars(provider).url;
    const baseUrl = baseUrlIfSet(opts.baseUrl) ?? (urlVar ? baseUrlIfSet(process.env[urlVar]) : undefined);
    if (baseUrl && !isProviderOwnEndpoint(provider, baseUrl)) return undefined;
    return native;
  }
  if (HOST_PROVIDERS.has(provider)) return makerOfHostedModel(model);
  if (provider === 'venice') return makerOfVeniceModel(model);
  return undefined;
}
