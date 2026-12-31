/**
 * @module core/llm/providers/provider-rows
 *
 * One row for each model provider: the variables that configure it, the models
 * it runs when a call names none, and how its adapter treats a request. Every
 * list of providers in the library is built from these rows, so a new provider
 * is one row here (and its adapter), and a changed default model is one edit.
 *
 * An order in which providers are tried is not here: it is a decision of the
 * code that tries them, and stays there as a list of ids.
 *
 * This module imports model names alone, so any layer can read it without a cycle.
 */
import {
  OPENAI_DEFAULT_TEXT_MODEL,
  OPENAI_GENERAL_TEXT_MODEL,
  OPENAI_IMAGE_GENERATION_MODEL,
  OPENAI_SMALL_TEXT_MODEL,
} from './implementations/openaiModelFamilies.js';

/**
 * Default model identifiers for a given provider, keyed by task type.
 * Only fields relevant to the provider need to be populated.
 */
export interface ProviderDefaults {
  /** Default model for generateText / streamText */
  text?: string;
  /** Default model for generateImage */
  image?: string;
  /** Default embedding model */
  embedding?: string;
  /** Cheapest model for internal/discovery use */
  cheap?: string;
}

/** What the library knows of one provider. */
export interface ProviderRow {
  /** The variable its API key is read from. */
  keyVar?: string;
  /** The variable its base URL is read from. */
  urlVar?: string;
  /** The command-line program it runs, for a provider that takes no key. */
  binary?: string;
  /** The models it runs when a call names none. */
  models?: ProviderDefaults;
  /**
   * The text model for work that asks for a strong one (a mission's hard steps), where `models.text` is a low-cost
   * model on purpose. Left out, `models.text` is the strong one too.
   */
  strongText?: string;
  /** Set when it publishes no embedding model, so an embedding request to it is refused. */
  noEmbeddings?: true;
  /** Set when it serves models of several makers, so the maker a model id names says who trained it. */
  hostsOtherMakers?: true;
  /**
   * Set when its request sends an assistant message's tool calls as each call's id, type and function alone, and
   * leaves out what else a call carries, Gemini's `thoughtSignature` among it. OpenAI does, and the providers that
   * send through its request builder, OpenRouter, and Ollama, which writes the three of each. Gemini sends the
   * signature back, and Requesty sends the calls as given. Opper and Voight send through OpenAI's request builder but
   * get the signature back, as `extra_content.google.thought_signature` (`OpenAITransportIdentity.toolCallSignatures`).
   */
  standardToolCalls?: true;
  /**
   * Set when its adapter sends each text part of a user message on as a part of its own: Anthropic (a text block a
   * part), Gemini (a part a part), OpenAI and OpenRouter (the parts array as given). Ollama trims each text part and
   * joins them with a newline, the CLI bridges join them with nothing between, and the other adapters hand the array
   * to an endpoint whose handling of two text parts the library does not assume.
   */
  userTextParts?: true;
}

/**
 * The rows, by provider id. `litellm` has no key variable and no default model: a host configures it by hand.
 */
export const PROVIDER_ROWS = {
  minimax: {
    keyVar: 'MINIMAX_API_KEY',
    urlVar: 'MINIMAX_BASE_URL',
    models: { text: 'MiniMax-M3.1-Flash', image: 'image-01', cheap: 'MiniMax-M3.1-Flash' },
    noEmbeddings: true,
    standardToolCalls: true,
  },
  openai: {
    keyVar: 'OPENAI_API_KEY',
    urlVar: 'OPENAI_BASE_URL',
    models: {
      text: OPENAI_DEFAULT_TEXT_MODEL,
      image: OPENAI_IMAGE_GENERATION_MODEL,
      embedding: 'text-embedding-3-small',
      // gpt-6-luna ($0.10 input / $0.50 output per 1M). OpenAI ends gpt-4o-mini
      // on 2027-01-14 and names gpt-6-luna as its replacement
      // (developers.openai.com/api/docs/deprecations, read 2026-12-24). It
      // answers a simple prompt without any setting: 16 of 16 right with no cap
      // and with `maxTokens: 200`, on OpenAI and on OpenRouter (measured
      // 2026-12-24). On a harder prompt it reasons, and its reasoning counts
      // against the output cap: a call with a small `maxTokens` passes a low
      // `effort` and leaves room.
      cheap: OPENAI_SMALL_TEXT_MODEL,
    },
    standardToolCalls: true,
    userTextParts: true,
  },
  anthropic: {
    keyVar: 'ANTHROPIC_API_KEY',
    // The variable Anthropic's TypeScript SDK reads for its `baseURL`
    // (https://github.com/anthropics/anthropic-sdk-typescript/blob/main/src/client.ts,
    // `readEnv('ANTHROPIC_BASE_URL')`), in the form AnthropicProvider takes it:
    // `https://api.anthropic.com`, no `/v1`.
    urlVar: 'ANTHROPIC_BASE_URL',
    models: {
      // claude-sonnet-5-5 ($2 input / $10 output per 1M) and claude-haiku-5-5
      // ($0.10 / $0.50 for a prompt up to 100,000 tokens, $0.50 / $2.50 over
      // it) are the current Sonnet and Haiku and cost less than the models they
      // follow here, claude-sonnet-4-6 ($3 / $15) and claude-haiku-4-5-20251001
      // ($1 / $5) (platform.claude.com/docs/en/about-claude/pricing, read
      // 2026-11-18). Both think when a call leaves `thinking` out, and their
      // thinking counts against max_tokens: a call with a small `maxTokens`
      // passes `thinking: false` or a low `effort`. Both refuse temperature,
      // top_p, top_k and a thinking budget, and Sonnet 5.5 a forced tool_choice;
      // AnthropicProvider sends neither model any of them.
      text: 'claude-sonnet-5-5',
      cheap: 'claude-haiku-5-5',
    },
    userTextParts: true,
  },
  ollama: {
    urlVar: 'OLLAMA_BASE_URL',
    models: { text: 'llama3.2', image: 'stable-diffusion', embedding: 'nomic-embed-text', cheap: 'llama3.2' },
    standardToolCalls: true,
  },
  openrouter: {
    keyVar: 'OPENROUTER_API_KEY',
    urlVar: 'OPENROUTER_BASE_URL',
    models: {
      // The low-cost model, deliberately: a model-less OpenRouter call (a bare
      // fallback entry, `generateText({ provider: 'openrouter' })`, a factory-built
      // GMI turn whose persona names no model) lands here without anybody having
      // chosen it, and a general model costs twenty times as much. A caller that
      // wants a stronger model names it.
      text: `openai/${OPENAI_SMALL_TEXT_MODEL}`,
      cheap: `openai/${OPENAI_SMALL_TEXT_MODEL}`,
    },
    strongText: `openai/${OPENAI_GENERAL_TEXT_MODEL}`,
    hostsOtherMakers: true,
    standardToolCalls: true,
    userTextParts: true,
  },
  // Requesty and Opper list both models, with tool calls, in their public
  // catalogs (read 2026-12-24). The text model's rates are gpt-4o's for output
  // and lower for input ($2.00 / $10.00 per 1M); it always reasons, and its
  // reasoning bills as output.
  requesty: {
    keyVar: 'REQUESTY_API_KEY',
    urlVar: 'REQUESTY_BASE_URL',
    models: { text: `openai/${OPENAI_GENERAL_TEXT_MODEL}`, cheap: `openai/${OPENAI_SMALL_TEXT_MODEL}` },
  },
  opper: {
    keyVar: 'OPPER_API_KEY',
    urlVar: 'OPPER_BASE_URL',
    models: { text: OPENAI_GENERAL_TEXT_MODEL, cheap: OPENAI_SMALL_TEXT_MODEL },
  },
  voight: {
    keyVar: 'VOIGHT_API_KEY',
    models: { text: 'z-ai/glm-5.4', cheap: 'qwen/qwen4-35b-a3b' },
    noEmbeddings: true,
    hostsOtherMakers: true,
  },
  gemini: {
    keyVar: 'GEMINI_API_KEY',
    models: {
      // Google's current Flash model ($0.75 input / $3.75 output per 1M through
      // 2026-12-31, $1.50 / $7.50 from 2027-01-01). Since 2026-12-01 the API
      // answers a request for gemini-2.5-flash with gemini-3.5-flash-lite
      // (ai.google.dev/gemini-api/docs/deprecations, read 2026-12-02), so a
      // default left on that id ran on a smaller model without saying so.
      text: 'gemini-3.8-flash',
      // Google's current Flash-Lite ($0.30 / $2.50 per 1M). gemini-2.5-flash-lite
      // is still served, but only to a project that has used a Gemini 2.5 model
      // before (same page), so a new key could not call it.
      cheap: 'gemini-3.5-flash-lite',
    },
    userTextParts: true,
  },
  'claude-code-cli': {
    binary: 'claude',
    // The models of the `anthropic` row. The CLI takes a full model name
    // for `--model` (code.claude.com/docs/en/model-config, read 2026-11-18).
    models: { text: 'claude-sonnet-5-5', cheap: 'claude-haiku-5-5' },
  },
  'gemini-cli': {
    binary: 'gemini',
    // The CLI answers gemini-2.5-flash with gemini-3.5-flash (probed
    // 2026-09-30), so the default names the model that runs.
    models: { text: 'gemini-3.5-flash', cheap: 'gemini-3.5-flash-lite' },
  },
  stability: {
    keyVar: 'STABILITY_API_KEY',
    urlVar: 'STABILITY_BASE_URL',
    models: { image: 'stable-diffusion-xl-1024-v1-0' },
  },
  replicate: {
    keyVar: 'REPLICATE_API_TOKEN',
    urlVar: 'REPLICATE_BASE_URL',
    models: { image: 'black-forest-labs/flux-1.1-pro' },
  },
  'stable-diffusion-local': {
    urlVar: 'STABLE_DIFFUSION_LOCAL_BASE_URL',
    models: { image: 'v1-5-pruned-emaonly' },
  },
  bfl: {
    keyVar: 'BFL_API_KEY',
    models: { image: 'flux-pro-1.1' },
  },
  fal: {
    keyVar: 'FAL_API_KEY',
    urlVar: 'FAL_BASE_URL',
    models: { image: 'fal-ai/flux/dev' },
  },
  groq: {
    keyVar: 'GROQ_API_KEY',
    models: { text: 'llama-3.3-70b-versatile', cheap: 'gemma2-9b-it' },
    hostsOtherMakers: true,
    standardToolCalls: true,
  },
  together: {
    keyVar: 'TOGETHER_API_KEY',
    // The Llama 3.1 Turbo ids left Together serverless in 2026-02/03. The
    // cheap slot stays on a non-reasoning model: the cheaper served picks
    // reason by default and can spend a small maxTokens budget on the trace.
    models: { text: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', cheap: 'meta-llama/Llama-3.3-70B-Instruct-Turbo' },
    hostsOtherMakers: true,
    standardToolCalls: true,
  },
  mistral: {
    keyVar: 'MISTRAL_API_KEY',
    models: { text: 'mistral-large-latest', cheap: 'mistral-small-latest' },
    standardToolCalls: true,
  },
  xai: {
    keyVar: 'XAI_API_KEY',
    models: { text: 'grok-4.20-0309-non-reasoning', cheap: 'grok-4.3' },
    standardToolCalls: true,
  },
  venice: {
    keyVar: 'VENICE_API_KEY',
    models: { text: 'z-ai-glm-5-3-flash', cheap: 'z-ai-glm-5-3-flash' },
    strongText: 'z-ai-glm-5-3',
    noEmbeddings: true,
    standardToolCalls: true,
  },
  bf16: {
    keyVar: 'BF16_API_KEY',
    models: { text: 'deepseek/deepseek-v4.1-flash-uncensored', cheap: 'qwen/qwen4-35b-a3b-uncensored' },
    noEmbeddings: true,
    hostsOtherMakers: true,
    standardToolCalls: true,
  },
  litellm: {
    standardToolCalls: true,
  },
} as const satisfies Record<string, ProviderRow>;

/** The id of a provider that has a row. */
export type ProviderId = keyof typeof PROVIDER_ROWS;

/** The rows as a list, for the code that builds its own from them. */
const ROWS = Object.entries(PROVIDER_ROWS) as ReadonlyArray<readonly [ProviderId, ProviderRow]>;

/**
 * A provider's row.
 *
 * @param providerId - A provider id such as `'openai'`; any string.
 * @returns The row, or `undefined` for a provider the library does not know.
 */
export function providerRow(providerId: string): ProviderRow | undefined {
  return Object.prototype.hasOwnProperty.call(PROVIDER_ROWS, providerId) ? PROVIDER_ROWS[providerId as ProviderId] : undefined;
}

/**
 * The ids of the providers whose row passes a test, in the order of the rows.
 *
 * @param test - Reads a row.
 */
export function providersWhere(test: (row: ProviderRow) => boolean): ProviderId[] {
  return ROWS.filter(([, row]) => test(row)).map(([id]) => id);
}

/**
 * One value of each row that has it, by provider id.
 *
 * @param read - The value of a row, or `undefined` for a row without it.
 */
export function fromProviderRows<T>(read: (row: ProviderRow) => T | undefined): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [id, row] of ROWS) {
    const value = read(row);
    if (value !== undefined) out[id] = value;
  }
  return out;
}
