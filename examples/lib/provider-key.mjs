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

/**
 * Stops the example before its first call when none of `variables` is set: it prints the
 * variables to set and exits with code 2.
 *
 * @param {string[]} variables - Environment variables, any one of which the example can use.
 * @param {string} [purpose] - What the variable is for, for the message.
 */
export function requireOneOf(variables, purpose) {
  if (variables.some((name) => process.env[name])) return;
  const list = variables.length === 1 ? variables[0] : `one of ${variables.join(', ')}`;
  console.error(`${variables.length === 1 ? `${variables[0]} is not set` : 'None of these is set'}${purpose ? ` (${purpose})` : ''}. Set ${list}.`);
  process.exit(2);
}

/**
 * The text model AgentOS picks for `provider` when a call names none (gpt-6.3-astra on OpenAI), so an
 * example that names its model still sends each provider a model it serves.
 *
 * @param {string} provider - A provider id.
 * @returns {string | undefined} The provider's default text model.
 */
export function defaultTextModel(provider) {
  return PROVIDER_DEFAULTS[provider]?.text;
}
