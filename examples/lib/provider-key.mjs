// A helper the examples that call a model import; not an example itself.
//
// It imports the build (../../dist), like the examples: `pnpm install` makes it, and
// `pnpm example <name>` builds it when it is missing.

import { PROVIDER_DEFAULTS, resolveProvider } from '../../dist/index.js';

/**
 * Stops the example before its first model call when `provider` has no API key. It asks the
 * library the way a call would, so it prints the library's own message, which names the
 * variable to set ("No API key for openai. Set OPENAI_API_KEY or pass apiKey."), and exits
 * with code 2.
 *
 * @param {string} provider - The provider the example calls.
 * @returns {string} `provider`.
 */
export function requireProviderKey(provider) {
  try {
    resolveProvider(provider, PROVIDER_DEFAULTS[provider]?.text ?? provider, { quiet: true });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  return provider;
}
