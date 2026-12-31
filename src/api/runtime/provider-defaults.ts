/**
 * @file provider-defaults.ts
 * Default model mappings for each supported provider.
 *
 * When a user specifies `provider: 'openai'` without an explicit `model`,
 * the system looks up the default model for the requested task type here.
 */

import { spawnSync } from 'node:child_process';
import { getProviderPriority } from './provider-priority.js';
import {
  fromProviderRows,
  providerRow,
  type ProviderDefaults,
  type ProviderId,
} from '../../core/llm/providers/provider-rows.js';

export type { ProviderDefaults };

/** Task keys supported by the default-model registry. */
export type ProviderDefaultTask = 'text' | 'image' | 'embedding';

/**
 * Registry of default models per provider, keyed by provider identifier.
 *
 * These defaults are used when a caller specifies `provider: 'openai'` without
 * an explicit `model` field.  The task type (`'text'`, `'image'`, `'embedding'`)
 * selects which sub-key to read. The models are written in the provider's row
 * (`core/llm/providers/provider-rows.ts`).
 */
export const PROVIDER_DEFAULTS: Record<string, ProviderDefaults> = fromProviderRows((row) =>
  row.models ? { ...row.models } : undefined,
);

/**
 * Embedding model used when Gemini is the effective provider and no embedding
 * model is named (`embedText`, and the cognitive memory `agent({ runtime: 'gmi' })`
 * builds). It is kept out of {@link PROVIDER_DEFAULTS}: those defaults also decide
 * embedding auto-detection, where Gemini comes before Ollama, so a registry entry
 * would silently move a caller who has a Gemini key and embeds through Ollama
 * onto a different vector space.
 */
export const GEMINI_DEFAULT_EMBEDDING_MODEL = 'gemini-embedding-2';

/**
 * Runtime probes checked for auto-detection, in priority order. A probe with
 * `tasks` is checked only for those tasks and for a call that names none.
 */
type AutoDetectProbe =
  | { provider: string; envKey: string; tasks?: readonly ProviderDefaultTask[] }
  | { provider: string; binaryName: string };

/**
 * What auto-detection looks for on behalf of a provider, from its row: its CLI binary, else its key variable, else its
 * base-URL variable (Ollama and a local Stable Diffusion server take no key).
 *
 * @param tasks - The tasks the probe is checked for; every task when left out.
 */
function probeOf(provider: ProviderId, tasks?: readonly ProviderDefaultTask[]): AutoDetectProbe {
  const row = providerRow(provider);
  if (row?.binary) return { provider, binaryName: row.binary };
  const envKey = row?.keyVar ?? row?.urlVar;
  if (!envKey) throw new Error(`${provider} has no key, base-URL variable or binary to detect it by`);
  return { provider, envKey, ...(tasks ? { tasks } : {}) };
}

/**
 * Auto-detection priority order for providers.
 *
 * OpenAI is first because it supports ALL task types (text, image, embedding).
 * OpenRouter is second — it supports text but NOT embeddings, so putting it
 * first caused embedding failures when both keys were set.
 * Anthropic third — it supports text but not image/embedding.
 *
 * The task filter in autoDetectProvider() skips providers that don't support
 * the requested task type, so the order matters most for the default (text) case.
 */
const AUTO_DETECT_ORDER: AutoDetectProbe[] = [
  // OpenRouter first: users who set OPENROUTER_API_KEY alongside a
  // direct-provider key typically intend the OpenRouter aggregator
  // to mediate (failover, cost routing, etc.). Matches the documented
  // priority comment below and the provider-defaults.test.ts pin that
  // "openrouter wins when both OPENROUTER_API_KEY and OPENAI_API_KEY
  // are set".
  probeOf('openrouter'),
  probeOf('openai'),
  probeOf('anthropic'),
  probeOf('gemini'),
  probeOf('groq'),
  probeOf('together'),
  probeOf('mistral'),
  probeOf('xai'),
  probeOf('venice'),
  probeOf('bf16'),
  probeOf('requesty'),
  // A MiniMax key is an API key: for text it comes before the CLI binaries
  // and Ollama, as the documented order puts API keys first. For images it
  // keeps its place after the other image providers, at the end of the list.
  probeOf('minimax', ['text']),
  // Opper comes last among the API keys, so a setup that has any other key
  // keeps the provider it detects today.
  probeOf('opper'),
  probeOf('claude-code-cli'),
  probeOf('gemini-cli'),
  probeOf('ollama'),
  // Voight comes after every text runtime above, the CLIs and Ollama included,
  // so a setup that detects one of them today keeps it.
  probeOf('voight'),
  probeOf('stability'),
  probeOf('replicate'),
  probeOf('stable-diffusion-local'),
  probeOf('bfl'),
  probeOf('fal'),
  probeOf('minimax'),
];

/**
 * Whether the variable a probe reads configures its provider: a key variable
 * that is set, or a base-URL variable (`OLLAMA_BASE_URL`,
 * `STABLE_DIFFUSION_LOCAL_BASE_URL`) that holds more than whitespace. An empty
 * or whitespace-only base URL is unset, as resolveProvider and
 * resolveMediaProvider read it (`baseUrlIfSet` in `model.ts`), so detection
 * goes on to the next provider instead of choosing one whose call is then
 * refused for want of a base URL.
 *
 * @param envKey - The variable's name.
 * @returns True when the variable configures its provider.
 */
function probeVariableIsSet(envKey: string): boolean {
  const value = process.env[envKey];
  return envKey.endsWith('_BASE_URL') ? value !== undefined && value.trim() !== '' : Boolean(value);
}

function isBinaryOnPath(binaryName: string): boolean {
  const lookupCommand = process.platform === 'win32' ? 'where' : 'which';
  const result = spawnSync(lookupCommand, [binaryName], { stdio: 'ignore' });
  return result.status === 0;
}

const binaryProbeCache = new Map<string, boolean>();

/**
 * Whether `binaryName` is on `PATH`, probed once per process. Seating uses it
 * for the CLI providers' availability.
 *
 * @param binaryName - The executable to look for, such as `'claude'`.
 * @returns True when the lookup found it the first time it was asked.
 */
export function isBinaryOnPathCached(binaryName: string): boolean {
  const cached = binaryProbeCache.get(binaryName);
  if (cached !== undefined) return cached;
  const found = isBinaryOnPath(binaryName);
  binaryProbeCache.set(binaryName, found);
  return found;
}

// Provider-id → probe lookup so a custom priority list (just provider
// ids) can be resolved back to its env-var or CLI-binary probe. Stays
// in sync automatically with `AUTO_DETECT_ORDER`. A provider in a custom
// list is checked for every task, so its task-scoped probe is left out.
const PROBE_BY_PROVIDER: Record<string, AutoDetectProbe> = Object.fromEntries(
  AUTO_DETECT_ORDER.filter((probe) => !('envKey' in probe && probe.tasks)).map((probe) => [probe.provider, probe])
);

/**
 * Auto-detects the active provider by scanning well-known environment variables
 * and CLI binaries in priority order.
 *
 * Returns the identifier of the first provider whose key env var is non-empty,
 * whose base-URL env var holds more than whitespace (an empty or whitespace-only
 * one is unset, as the call that follows reads it), or whose CLI binary is on
 * PATH, or `undefined` when no recognisable runtime is present.
 *
 * Default priority: openrouter → openai → anthropic → gemini → groq → together → mistral → xai → venice → bf16 → requesty →
 * minimax (text only) → opper → claude-code-cli → gemini-cli → ollama → voight → the image providers, minimax last among them.
 *
 * The order can be overridden process-wide via `setProviderPriority(['anthropic', 'openai', ...])`.
 * When a custom list is installed, only the providers in that list are
 * considered (in the order given); pass the full set you want detection
 * to consider.
 */
export function autoDetectProvider(task?: ProviderDefaultTask): string | undefined {
  const customOrder = getProviderPriority();
  const order: AutoDetectProbe[] = customOrder
    ? customOrder
        .map((p) => PROBE_BY_PROVIDER[p])
        .filter((probe): probe is AutoDetectProbe => Boolean(probe))
    : AUTO_DETECT_ORDER;

  for (const probe of order) {
    const scopedTasks = 'envKey' in probe ? probe.tasks : undefined;
    if (task && scopedTasks && !scopedTasks.includes(task)) continue;
    const available = 'envKey' in probe
      ? probeVariableIsSet(probe.envKey)
      : isBinaryOnPath(probe.binaryName);

    if (!available) continue;
    const { provider } = probe;
    if (task && !PROVIDER_DEFAULTS[provider]?.[task]) continue;
    return provider;
  }
  return undefined;
}
