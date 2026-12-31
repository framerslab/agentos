// File: backend/agentos/config/AgentOSConfig.ts
/**
 * @fileoverview Centralized configuration factory for AgentOS.
 * This module provides the `createAgentOSConfig` function that assembles
 * all required configurations and service instances needed to initialize
 * the AgentOS system. It handles environment variable reading, service
 * instantiation, and configuration validation.
 *
 * @module backend/agentos/config/AgentOSConfig
 */

import type { AgentOSConfig } from '../../api/AgentOS.js';
import type { ExternalToolRegistry } from '../../api/runtime/externalToolRegistry.js';
import type { AdaptableToolInput } from '../../api/runtime/toolAdapter.js';
import type { GMIManagerConfig } from '../../cognition/substrate/GMIManager.js';
import type { AgentOSOrchestratorConfig } from '../../api/types/OrchestratorConfig.js';
import type { PromptEngineConfig } from '../llm/IPromptEngine.js';
import { ToolOrchestratorConfig } from './ToolOrchestratorConfig';
import type { ToolPermissionManagerConfig } from '../tools/permissions/IToolPermissionManager.js';
import type { ConversationManagerConfig } from '../conversation/ConversationManager.js';
import type { StreamingManagerConfig } from '../streaming/StreamingManager.js';
import type {
  AIModelProviderManagerConfig,
  ProviderConfigEntry,
} from '../llm/providers/AIModelProviderManager.js';
import type { OpenAIProviderConfig } from '../llm/providers/implementations/OpenAIProvider.js';
import { OPENAI_DEFAULT_TEXT_MODEL } from '../llm/providers/implementations/openaiModelFamilies.js';
import type { OpenRouterProviderConfig } from '../llm/providers/implementations/OpenRouterProvider.js';
import type { RequestyProviderConfig } from '../llm/providers/implementations/RequestyProvider.js';
import type { OllamaProviderConfig } from '../llm/providers/implementations/OllamaProvider.js';
import type { MiniMaxProviderConfig } from '../llm/providers/implementations/MiniMaxProvider.js';
import type { AnthropicProviderConfig } from '../llm/providers/implementations/AnthropicProvider.js';
import type { GeminiProviderConfig } from '../llm/providers/implementations/GeminiProvider.js';
import type { GroqProviderConfig } from '../llm/providers/implementations/GroqProvider.js';
import type { TogetherProviderConfig } from '../llm/providers/implementations/TogetherProvider.js';
import type { MistralProviderConfig } from '../llm/providers/implementations/MistralProvider.js';
import type { XAIProviderConfig } from '../llm/providers/implementations/XAIProvider.js';
import type { VeniceProviderConfig } from '../llm/providers/implementations/VeniceProvider.js';
import type { BF16ProviderConfig } from '../llm/providers/implementations/BF16Provider.js';
import type { OpperProviderConfig } from '../llm/providers/implementations/OpperProvider.js';
import type { VoightProviderConfig } from '../llm/providers/implementations/VoightProvider.js';
import { baseUrlIfSet } from '../../api/model.js';
import { PROVIDER_DEFAULTS } from '../../api/runtime/provider-defaults.js';
import type { PersonaLoaderConfig } from '../../cognition/substrate/personas/IPersonaLoader.js';

import type { IUtilityAI } from '../../cognition/nlp/ai_utilities/IUtilityAI.js';
import type { IPromptEngineUtilityAI } from '../llm/IPromptEngine.js';

// Utility for error handling
import { GMIError, GMIErrorCode } from '../utils/errors.js';

/**
 * Environment-based configuration interface.
 * Defines expected environment variables with their types and defaults.
 */
export interface EnvironmentConfig {
  /** Optional database URL for consumers that configure their own adapter. */
  DATABASE_URL?: string;

  // OAuth Configuration
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_CALLBACK_URL?: string;

  // LLM Provider Configuration. A provider's `_BASE_URL` is where its key and requests go instead of its own endpoint:
  // the variable a `generateText()` call reads, read the same way ({@link baseUrlIfSet}: trimmed, a blank one unset).
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  ANTHROPIC_API_KEY?: string;
  /** Without `/v1`, as Anthropic's own SDKs read it. */
  ANTHROPIC_BASE_URL?: string;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_BASE_URL?: string;
  REQUESTY_API_KEY?: string;
  REQUESTY_BASE_URL?: string;
  MINIMAX_API_KEY?: string;
  MINIMAX_BASE_URL?: string;
  GEMINI_API_KEY?: string;
  GROQ_API_KEY?: string;
  TOGETHER_API_KEY?: string;
  MISTRAL_API_KEY?: string;
  XAI_API_KEY?: string;
  VENICE_API_KEY?: string;
  BF16_API_KEY?: string;
  OPPER_API_KEY?: string;
  OPPER_BASE_URL?: string;
  VOIGHT_API_KEY?: string;
  SERPER_API_KEY?: string;
  /**
   * Ollama's base URL. {@link getEnvironmentConfig} fills it with `http://localhost:11434` when the variable is
   * unset, so Ollama is always configured; {@link createAgentOSConfig} ranks a URL the host set ahead of that filled-in
   * one ({@link FACTORY_PROVIDER_ORDER}).
   */
  OLLAMA_BASE_URL?: string;

  // LemonSqueezy Integration
  LEMONSQUEEZY_API_KEY?: string;
  LEMONSQUEEZY_WEBHOOK_SECRET?: string;
  LEMONSQUEEZY_STORE_ID?: string;

  // Application Configuration
  DEFAULT_PERSONA_ID?: string;
  NODE_ENV?: string;

  // Feature Flags
  ENABLE_PERSISTENCE?: string;
  ENABLE_UTILITY_AI?: string;
  MAX_CONCURRENT_STREAMS?: string;
  MAX_TOOL_CALL_ITERATIONS?: string;
}

/**
 * Configuration validation result interface.
 */
export interface ConfigValidationResult {
  isValid: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Validates the environment configuration for required variables.
 *
 * @param env - The environment configuration object
 * @returns Validation result with errors and warnings
 */
export function validateEnvironmentConfig(env: Partial<EnvironmentConfig>): ConfigValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  // Warnings for missing optional but recommended variables
  if (
    !env.OPENAI_API_KEY &&
    !env.ANTHROPIC_API_KEY &&
    !env.OPENROUTER_API_KEY &&
    !env.REQUESTY_API_KEY &&
    !env.MINIMAX_API_KEY &&
    !env.GEMINI_API_KEY &&
    !env.GROQ_API_KEY &&
    !env.TOGETHER_API_KEY &&
    !env.MISTRAL_API_KEY &&
    !env.XAI_API_KEY &&
    !env.VENICE_API_KEY &&
    !env.BF16_API_KEY &&
    !env.OPPER_API_KEY &&
    !env.VOIGHT_API_KEY &&
    !env.OLLAMA_BASE_URL
  ) {
    warnings.push('No LLM provider API keys configured. AgentOS will have limited functionality.');
  }

  if (!env.DEFAULT_PERSONA_ID) {
    warnings.push('DEFAULT_PERSONA_ID not set. Will use fallback default.');
  }

  return {
    isValid: errors.length === 0,
    errors,
    warnings,
  };
}

/**
 * Whether the host set `OLLAMA_BASE_URL` itself, for each environment snapshot {@link getEnvironmentConfig} read: the
 * snapshot holds the filled-in `http://localhost:11434` either way, and the provider order ranks the two apart.
 */
const ollamaUrlSetByHost = new WeakMap<object, boolean>();

/**
 * Reads and validates environment configuration.
 *
 * @returns Validated environment configuration, each base URL trimmed and a blank one left out
 * @throws GMIError if required environment variables are missing
 */
export function getEnvironmentConfig(): EnvironmentConfig {
  const ollamaUrl = baseUrlIfSet(process.env.OLLAMA_BASE_URL);
  const env: Partial<EnvironmentConfig> = {
    DATABASE_URL: process.env.DATABASE_URL,
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    GOOGLE_CALLBACK_URL: process.env.GOOGLE_CALLBACK_URL,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OPENAI_BASE_URL: baseUrlIfSet(process.env.OPENAI_BASE_URL),
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    ANTHROPIC_BASE_URL: baseUrlIfSet(process.env.ANTHROPIC_BASE_URL),
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    OPENROUTER_BASE_URL: baseUrlIfSet(process.env.OPENROUTER_BASE_URL),
    REQUESTY_API_KEY: process.env.REQUESTY_API_KEY,
    REQUESTY_BASE_URL: baseUrlIfSet(process.env.REQUESTY_BASE_URL),
    MINIMAX_API_KEY: process.env.MINIMAX_API_KEY,
    MINIMAX_BASE_URL: baseUrlIfSet(process.env.MINIMAX_BASE_URL),
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GROQ_API_KEY: process.env.GROQ_API_KEY,
    TOGETHER_API_KEY: process.env.TOGETHER_API_KEY,
    MISTRAL_API_KEY: process.env.MISTRAL_API_KEY,
    XAI_API_KEY: process.env.XAI_API_KEY,
    VENICE_API_KEY: process.env.VENICE_API_KEY,
    BF16_API_KEY: process.env.BF16_API_KEY,
    OPPER_API_KEY: process.env.OPPER_API_KEY,
    OPPER_BASE_URL: baseUrlIfSet(process.env.OPPER_BASE_URL),
    VOIGHT_API_KEY: process.env.VOIGHT_API_KEY,
    OLLAMA_BASE_URL: ollamaUrl ?? 'http://localhost:11434',
    LEMONSQUEEZY_API_KEY: process.env.LEMONSQUEEZY_API_KEY,
    LEMONSQUEEZY_WEBHOOK_SECRET: process.env.LEMONSQUEEZY_WEBHOOK_SECRET,
    LEMONSQUEEZY_STORE_ID: process.env.LEMONSQUEEZY_STORE_ID,
    // Prefer V by default; fall back to Nerf if V not present in a deployment
    DEFAULT_PERSONA_ID: process.env.DEFAULT_PERSONA_ID || 'v_researcher',
    NODE_ENV: process.env.NODE_ENV || 'development',
    ENABLE_PERSISTENCE: process.env.ENABLE_PERSISTENCE || 'true',
    ENABLE_UTILITY_AI: process.env.ENABLE_UTILITY_AI || 'false',
    MAX_CONCURRENT_STREAMS: process.env.MAX_CONCURRENT_STREAMS || '1000',
    MAX_TOOL_CALL_ITERATIONS: process.env.MAX_TOOL_CALL_ITERATIONS || '5',
  };

  // Whether the host set Ollama's URL is read with the rest of the snapshot, before the default fills it in.
  ollamaUrlSetByHost.set(env, ollamaUrl !== undefined);

  const validation = validateEnvironmentConfig(env);

  // Log warnings
  if (validation.warnings.length > 0) {
    console.warn('AgentOS Configuration Warnings:');
    validation.warnings.forEach((warning) => console.warn(`  - ${warning}`));
  }

  // Throw error if validation fails
  if (!validation.isValid) {
    const errorMessage = `AgentOS Configuration Errors:\n${validation.errors.map((e) => `  - ${e}`).join('\n')}`;
    throw new GMIError(errorMessage, GMIErrorCode.CONFIGURATION_ERROR, {
      errors: validation.errors,
      warnings: validation.warnings,
    });
  }

  return env as EnvironmentConfig;
}

/**
 * Creates the Persona Loader configuration.
 *
 * @param env - Environment configuration
 * @returns PersonaLoaderConfig
 */
function createPersonaLoaderConfig(env: EnvironmentConfig): PersonaLoaderConfig {
  return {
    personaSource: './personas',
    loaderType: 'file_system',
    options: {
      enableFileWatching: env.NODE_ENV === 'development',
      validationLevel: 'strict',
      defaultPersonaId: env.DEFAULT_PERSONA_ID || 'v_researcher',
      cachePersonaDefinitions: true,
    },
  };
}

/**
 * The text model a call that names a provider and no model resolves to: the provider's `text` entry in
 * {@link PROVIDER_DEFAULTS}, the one place each provider's default model is set. The factory configures each
 * provider with it, so a model-less GMI turn and a model-less `generateText()` call reach the same model.
 *
 * @param providerId - A provider id the factory configures.
 * @returns The provider's default text model.
 */
function defaultTextModel(providerId: string): string | undefined {
  return PROVIDER_DEFAULTS[providerId]?.text;
}

/**
 * The GMIs' default provider and model for a runtime's provider entries, which a persona that names no provider or
 * model runs on: the default entry (the first enabled entry marked `isDefault`, else the first enabled entry, as the
 * provider manager picks its default) and that entry's `defaultModelId`, else its provider's default text model in
 * {@link PROVIDER_DEFAULTS}. The GMI reads a provider's own default model only when no model is set at all, so the
 * pair names both, from the same entry. With no enabled entry, or none whose model is known, the pair is OpenAI's
 * default text model.
 *
 * @param providers - The runtime's provider entries (`modelProviderManagerConfig.providers`).
 * @returns The pair for `gmiManagerConfig.defaultGMIBaseConfigDefaults`.
 */
export function gmiModelDefaultsFor(
  providers: readonly ProviderConfigEntry[],
): { defaultLlmProviderId: string; defaultLlmModelId: string } {
  const enabled = providers.filter((entry) => entry.enabled);
  const entry = enabled.find((candidate) => candidate.isDefault) ?? enabled[0];
  const modelId = entry
    ? (entry.config as { defaultModelId?: string } | undefined)?.defaultModelId || defaultTextModel(entry.providerId)
    : undefined;
  return entry && modelId
    ? { defaultLlmProviderId: entry.providerId, defaultLlmModelId: modelId }
    : { defaultLlmProviderId: 'openai', defaultLlmModelId: OPENAI_DEFAULT_TEXT_MODEL };
}

type GmiModelDefaults = { defaultLlmProviderId?: string; defaultLlmModelId?: string };

/**
 * The `defaultGMIBaseConfigDefaults` objects {@link createAgentOSConfig} built from the environment's providers, each
 * with the pair it was built with. A host that spreads a factory-built `gmiManagerConfig` passes the same object on;
 * a pair the host writes is another object, even when its values are the factory's, and a pair the host sets on the
 * factory's object no longer matches the recorded one.
 */
const factoryGmiModelDefaults = new WeakMap<object, GmiModelDefaults>();

/**
 * Whether a `gmiManagerConfig.defaultGMIBaseConfigDefaults` is the one {@link createAgentOSConfig} took from the
 * environment's providers, unchanged, rather than one a host wrote or set. `AgentOS.create()` given providers of the
 * host's own takes the GMI default from those providers only in that case.
 *
 * @param defaults - A config's `gmiManagerConfig.defaultGMIBaseConfigDefaults`.
 * @returns `true` for the factory's own object still holding the provider and model the factory gave it.
 */
export function isFactoryGmiModelDefaults(defaults: unknown): boolean {
  if (typeof defaults !== 'object' || defaults === null) return false;
  const built = factoryGmiModelDefaults.get(defaults);
  const current = defaults as GmiModelDefaults;
  return (
    built !== undefined &&
    current.defaultLlmProviderId === built.defaultLlmProviderId &&
    current.defaultLlmModelId === built.defaultLlmModelId
  );
}

/**
 * The order {@link createAgentOSConfig} ranks the text providers it configures from the environment in: the first one
 * configured is the runtime's default provider, which a persona that names no provider runs on. Each provider is
 * configured when its key is set (Ollama by its base URL):
 *
 * 1. OpenAI (`OPENAI_API_KEY`)
 * 2. OpenRouter (`OPENROUTER_API_KEY`)
 * 3. Requesty (`REQUESTY_API_KEY`)
 * 4. MiniMax (`MINIMAX_API_KEY`)
 * 5. Ollama, when the host set `OLLAMA_BASE_URL`
 * 6. Anthropic (`ANTHROPIC_API_KEY`)
 * 7. Gemini (`GEMINI_API_KEY`)
 * 8. Groq (`GROQ_API_KEY`)
 * 9. Together (`TOGETHER_API_KEY`)
 * 10. Mistral (`MISTRAL_API_KEY`)
 * 11. xAI (`XAI_API_KEY`)
 * 12. Venice (`VENICE_API_KEY`)
 * 13. bf16.ai (`BF16_API_KEY`)
 * 14. Opper (`OPPER_API_KEY`)
 * 15. Voight (`VOIGHT_API_KEY`)
 * 16. Ollama on `http://localhost:11434`, the URL the factory fills in when `OLLAMA_BASE_URL` is unset
 *
 * A provider the factory learns to configure goes after the ones it already did, so an environment that served a turn
 * on one of those still does. Its key makes it the default only when nothing ahead of it is configured, which is the
 * case where the default was the filled-in Ollama URL.
 */
export const FACTORY_PROVIDER_ORDER: readonly string[] = Object.freeze([
  'openai',
  'openrouter',
  'requesty',
  'minimax',
  'ollama',
  'anthropic',
  'gemini',
  'groq',
  'together',
  'mistral',
  'xai',
  'venice',
  'bf16',
  'opper',
  'voight',
]);

/**
 * Creates the AI Model Provider Manager configuration: one entry for each text provider the environment configures,
 * listed in {@link FACTORY_PROVIDER_ORDER}, the first marked as the default. Each entry's `config` is checked against
 * its provider's config type (`satisfies`), so a misspelled or unknown key is a compile error instead of a value the
 * provider never reads.
 *
 * An entry carries a base URL only when the environment names one, and then sends its key and requests there, as a
 * `generateText()` call on that provider does. Without one the provider uses its own endpoint, which it knows itself.
 *
 * @param env - Environment configuration
 * @returns AIModelProviderManagerConfig
 */
function createModelProviderManagerConfig(env: EnvironmentConfig): AIModelProviderManagerConfig {
  const providers: ProviderConfigEntry[] = [];
  const add = (providerId: string, config: ProviderConfigEntry['config']): void => {
    providers.push({ providerId, enabled: true, isDefault: false, config });
  };
  // Left out, not undefined, when unset: OpenAIProvider spreads its config over its defaults, and an undefined
  // `baseURL` would replace its own endpoint.
  const sentTo = (baseURL: string | undefined): { baseURL?: string } => (baseURL ? { baseURL } : {});
  // getEnvironmentConfig fills OLLAMA_BASE_URL in when it is unset; a URL the host set ranks ahead of the keyed
  // providers added after the first four, the filled-in one after them. What the host set is read from the snapshot,
  // so a change to the environment after it was read changes nothing.
  const ollamaFromHost = ollamaUrlSetByHost.get(env) ?? baseUrlIfSet(env.OLLAMA_BASE_URL) !== undefined;
  const addOllama = (): void => {
    if (!env.OLLAMA_BASE_URL) return;
    add('ollama', {
      baseURL: env.OLLAMA_BASE_URL,
      defaultModelId: defaultTextModel('ollama'),
      requestTimeout: 120000, // Longer timeout for local models
    } satisfies Partial<OllamaProviderConfig>);
  };

  if (env.OPENAI_API_KEY) {
    add('openai', {
      apiKey: env.OPENAI_API_KEY,
      ...sentTo(env.OPENAI_BASE_URL),
      defaultModelId: defaultTextModel('openai'),
      maxRetries: 3,
      requestTimeout: 60000,
    } satisfies Partial<OpenAIProviderConfig>);
  }
  if (env.OPENROUTER_API_KEY) {
    add('openrouter', {
      apiKey: env.OPENROUTER_API_KEY,
      ...sentTo(env.OPENROUTER_BASE_URL),
      // openai/gpt-6-luna: PROVIDER_DEFAULTS says why OpenRouter's default is the low-cost model.
      defaultModelId: defaultTextModel('openrouter'),
      requestTimeout: 60000,
    } satisfies Partial<OpenRouterProviderConfig>);
  }
  if (env.REQUESTY_API_KEY) {
    // Requesty: an OpenAI-compatible LLM gateway.
    add('requesty', {
      apiKey: env.REQUESTY_API_KEY,
      ...sentTo(env.REQUESTY_BASE_URL),
      defaultModelId: defaultTextModel('requesty'),
      requestTimeout: 60000,
      streamRequestTimeout: 180000,
    } satisfies Partial<RequestyProviderConfig>);
  }
  if (env.MINIMAX_API_KEY) {
    add('minimax', {
      apiKey: env.MINIMAX_API_KEY,
      ...sentTo(env.MINIMAX_BASE_URL),
      defaultModelId: defaultTextModel('minimax'),
      requestTimeout: 60000,
    } satisfies Partial<MiniMaxProviderConfig>);
  }
  if (ollamaFromHost) addOllama();
  if (env.ANTHROPIC_API_KEY) {
    add('anthropic', {
      apiKey: env.ANTHROPIC_API_KEY,
      ...sentTo(env.ANTHROPIC_BASE_URL),
      defaultModelId: defaultTextModel('anthropic'),
      requestTimeout: 60000,
    } satisfies Partial<AnthropicProviderConfig>);
  }
  if (env.GEMINI_API_KEY) {
    add('gemini', {
      apiKey: env.GEMINI_API_KEY,
      defaultModelId: defaultTextModel('gemini'),
      requestTimeout: 60000,
    } satisfies Partial<GeminiProviderConfig>);
  }
  if (env.GROQ_API_KEY) {
    add('groq', {
      apiKey: env.GROQ_API_KEY,
      defaultModelId: defaultTextModel('groq'),
      requestTimeout: 60000,
    } satisfies Partial<GroqProviderConfig>);
  }
  if (env.TOGETHER_API_KEY) {
    add('together', {
      apiKey: env.TOGETHER_API_KEY,
      defaultModelId: defaultTextModel('together'),
      requestTimeout: 60000,
    } satisfies Partial<TogetherProviderConfig>);
  }
  if (env.MISTRAL_API_KEY) {
    add('mistral', {
      apiKey: env.MISTRAL_API_KEY,
      defaultModelId: defaultTextModel('mistral'),
      requestTimeout: 60000,
    } satisfies Partial<MistralProviderConfig>);
  }
  if (env.XAI_API_KEY) {
    add('xai', {
      apiKey: env.XAI_API_KEY,
      defaultModelId: defaultTextModel('xai'),
      requestTimeout: 60000,
    } satisfies Partial<XAIProviderConfig>);
  }
  if (env.VENICE_API_KEY) {
    add('venice', {
      apiKey: env.VENICE_API_KEY,
      defaultModelId: defaultTextModel('venice'),
      requestTimeout: 60000,
    } satisfies Partial<VeniceProviderConfig>);
  }
  if (env.BF16_API_KEY) {
    add('bf16', {
      apiKey: env.BF16_API_KEY,
      defaultModelId: defaultTextModel('bf16'),
      requestTimeout: 60000,
    } satisfies Partial<BF16ProviderConfig>);
  }
  if (env.OPPER_API_KEY) {
    // Opper: an OpenAI-compatible LLM gateway.
    add('opper', {
      apiKey: env.OPPER_API_KEY,
      ...sentTo(env.OPPER_BASE_URL),
      defaultModelId: defaultTextModel('opper'),
      requestTimeout: 60000,
    } satisfies Partial<OpperProviderConfig>);
  }
  if (env.VOIGHT_API_KEY) {
    add('voight', {
      apiKey: env.VOIGHT_API_KEY,
      defaultModelId: defaultTextModel('voight'),
      requestTimeout: 60000,
    } satisfies Partial<VoightProviderConfig>);
  }
  if (!ollamaFromHost) addOllama();

  if (providers.length > 0) providers[0].isDefault = true;
  return { providers };
}

/**
 * Creates a LemonSqueezy service instance (stub for now).
 * In a real implementation, this would be a proper service class.
 */
function _createLemonSqueezyService(_env: EnvironmentConfig) {
  return {
    initialize: async () => {
      /* implementation */
    },
    verifyWebhookSignature: (_rawBody: string, _signature: string) => true,
    processWebhookEvent: async (_eventName: string, _data: any) => {
      /* implementation */
    },
  };
}

/**
 * Creates the utility service when `ENABLE_UTILITY_AI` is `'true'`: a StatisticalUtilityAI, initialized here in
 * English, because AgentOS uses `utilityAIService` as given and never initializes it. It has no
 * `summarizeConversationHistory()` or `summarizeRAGContext()`: AgentOS logs a warning when it starts, and the
 * prompt engine, whose summary call then fails into a `HISTORY_SUMMARIZATION_FAILED` or `RAG_SUMMARIZATION_FAILED`
 * warning, cuts history and retrieved context to fit instead. Otherwise, or when the class fails to load or
 * initialize (logged), answers undefined and AgentOS builds an LLMUtilityAI.
 *
 * @param env - Environment configuration
 * @returns The initialized utility service, or undefined
 */
async function createUtilityAIService(
  env: EnvironmentConfig
): Promise<(IUtilityAI & IPromptEngineUtilityAI) | undefined> {
  if (env.ENABLE_UTILITY_AI === 'true') {
    try {
      const { StatisticalUtilityAI } = await import('../../cognition/nlp/ai_utilities/StatisticalUtilityAI.js');
      const utilityAI = new StatisticalUtilityAI('agentos-statistical-utility');
      await utilityAI.initialize({ utilityId: utilityAI.utilityId, defaultLanguage: 'en' });
      return utilityAI as unknown as IUtilityAI & IPromptEngineUtilityAI;
    } catch (error) {
      console.warn(
        `[AgentOS] ENABLE_UTILITY_AI=true but StatisticalUtilityAI failed to load or initialize: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  return undefined;
}

export interface CreateAgentOSConfigOptions {
  /**
   * Optional runtime-level registered tools to place on `AgentOSConfig.tools`.
   * These will be registered into the shared `ToolOrchestrator` during
   * `AgentOS.initialize(...)`.
   */
  tools?: AdaptableToolInput;

  /**
   * Optional stable host-managed tool registry to place on
   * `AgentOSConfig.externalTools`.
   */
  externalTools?: ExternalToolRegistry;
}

/**
 * Main function to create the complete AgentOS configuration.
 *
 * @param options - Optional runtime tool inputs to apply to the generated config.
 * @returns Promise resolving to a complete AgentOSConfig
 * @throws GMIError if configuration creation fails
 */
export async function createAgentOSConfig(
  options: CreateAgentOSConfigOptions = {}
): Promise<AgentOSConfig> {
  console.log('AgentOS Config: Starting configuration creation...');

  try {
    // Load and validate environment
    const env = getEnvironmentConfig();

    const defaultPersonaId = env.DEFAULT_PERSONA_ID || 'v_researcher';

    // Create and initialize services
    const utilityAIService = await createUtilityAIService(env);

    const modelProviderManagerConfig = createModelProviderManagerConfig(env);
    // A persona that names no provider or model runs on the default provider entry and its default model.
    const defaultGMIBaseConfigDefaults = gmiModelDefaultsFor(modelProviderManagerConfig.providers);
    factoryGmiModelDefaults.set(defaultGMIBaseConfigDefaults, { ...defaultGMIBaseConfigDefaults });

    // Create individual component configurations
    const gmiManagerConfig: GMIManagerConfig = {
      personaLoaderConfig: createPersonaLoaderConfig(env),
      defaultGMIInactivityCleanupMinutes: 60,
      defaultWorkingMemoryType: 'in_memory',
      defaultGMIBaseConfigDefaults,
    };

    const orchestratorConfig: AgentOSOrchestratorConfig = {
      maxToolCallIterations: parseInt(env.MAX_TOOL_CALL_ITERATIONS || '5'),
      defaultAgentTurnTimeoutMs: 120000,
      enableConversationalPersistence: env.ENABLE_PERSISTENCE === 'true',
    };

    const promptEngineConfig: PromptEngineConfig = {
      defaultTemplateName: 'openai_chat',
      availableTemplates: {},
      tokenCounting: {
        strategy: 'estimated',
        estimationModel: 'gpt-3.5-turbo',
      },
      historyManagement: {
        defaultMaxMessages: 40,
        maxTokensForHistory: 4000,
        summarizationTriggerRatio: 0.8,
        preserveImportantMessages: true,
      },
      contextManagement: {
        maxRAGContextTokens: 1500,
        summarizationQualityTier: 'balanced',
        preserveSourceAttributionInSummary: true,
      },
      contextualElementSelection: {
        maxElementsPerType: {},
        defaultMaxElementsPerType: 3,
        priorityResolutionStrategy: 'highest_first',
        conflictResolutionStrategy: 'skip_conflicting',
      },
      performance: {
        enableCaching: true,
        cacheTimeoutSeconds: 120,
      },
    };

    const toolOrchestratorConfig: ToolOrchestratorConfig = {
      orchestratorId: 'default-tool-orchestrator',
      defaultToolCallTimeoutMs: 30000,
      maxConcurrentToolCalls: 10,
      logToolCalls: env.NODE_ENV === 'development',
      globalDisabledTools: [],
      toolRegistrySettings: {
        allowDynamicRegistration: true,
        persistRegistry: false,
      },
    };

    const toolPermissionManagerConfig: ToolPermissionManagerConfig = {
      strictCapabilityChecking: true,
      logToolCalls: env.NODE_ENV === 'development',
      toolToSubscriptionFeatures: {
        // Example: map specific tools to subscription features
        advanced_search_tool: [
          {
            flag: 'FEATURE_ADVANCED_SEARCH',
            description: 'Access to advanced search capabilities',
          },
        ],
      },
    };

    const turnPlanning = {
      enabled: true,
      defaultToolFailureMode: 'fail_open' as const,
      allowRequestOverrides: true,
      discovery: {
        enabled: true,
        autoInitializeEngine: true,
        registerMetaTool: true,
        onlyAvailable: true,
        defaultKind: 'any' as const,
        includePromptContext: true,
        defaultToolSelectionMode: 'discovered' as const,
        maxRetries: 1,
        retryBackoffMs: 150,
      },
    };

    const conversationManagerConfig: ConversationManagerConfig = {
      defaultConversationContextConfig: {
        maxHistoryLengthMessages: 100,
        enableAutomaticSummarization: true,
        messagesToKeepVerbatimTail: 5,
        messagesToKeepVerbatimHead: 2,
      },
      maxActiveConversationsInMemory: 1000,
      inactivityTimeoutMs: 3600000,
      persistenceEnabled: env.ENABLE_PERSISTENCE === 'true',
    };

    const streamingManagerConfig: StreamingManagerConfig = {
      maxConcurrentStreams: parseInt(env.MAX_CONCURRENT_STREAMS || '1000'),
      defaultStreamInactivityTimeoutMs: 300000, // 5 minutes
      maxClientsPerStream: 10,
      onClientSendErrorBehavior: 'log_and_continue',
    };

    // Assemble final configuration
    const extensionSecrets: Record<string, string> = {};
    if (env.OPENAI_API_KEY) extensionSecrets['openai.apiKey'] = env.OPENAI_API_KEY;
    if (env.OPENROUTER_API_KEY) extensionSecrets['openrouter.apiKey'] = env.OPENROUTER_API_KEY;
    if (env.ANTHROPIC_API_KEY) extensionSecrets['anthropic.apiKey'] = env.ANTHROPIC_API_KEY;
    if (env.SERPER_API_KEY) extensionSecrets['serper.apiKey'] = env.SERPER_API_KEY;

    const config: AgentOSConfig = {
      gmiManagerConfig,
      orchestratorConfig,
      promptEngineConfig,
      toolOrchestratorConfig,
      toolPermissionManagerConfig,
      conversationManagerConfig,
      streamingManagerConfig,
      modelProviderManagerConfig,
      defaultPersonaId,
      utilityAIService,
      turnPlanning,
      extensionSecrets: Object.keys(extensionSecrets).length ? extensionSecrets : undefined,
      ...(options.tools ? { tools: options.tools } : {}),
      ...(options.externalTools ? { externalTools: options.externalTools } : {}),
    };

    console.log('AgentOS Config: Configuration created successfully');
    console.log(`AgentOS Config: Environment: ${env.NODE_ENV}`);
    console.log(`AgentOS Config: Persistence enabled: ${env.ENABLE_PERSISTENCE}`);
    console.log(
      `AgentOS Config: LLM providers configured: ${modelProviderManagerConfig.providers.length}`
    );
    console.log(`AgentOS Config: Default persona: ${defaultPersonaId}`);

    return config;
  } catch (error: any) {
    console.error('AgentOS Config: Failed to create configuration:', error);

    if (error instanceof GMIError) {
      throw error;
    }

    throw new GMIError(
      `Failed to create AgentOS configuration: ${error.message}`,
      GMIErrorCode.CONFIGURATION_ERROR,
      { originalError: error }
    );
  }
}

/**
 * Helper function to create a test configuration for development/testing.
 * This bypasses some environment requirements and uses sensible defaults.
 *
 * @param options - Optional runtime tool inputs to apply to the generated config.
 * @returns Promise resolving to a test AgentOSConfig
 */
export async function createTestAgentOSConfig(
  options: CreateAgentOSConfigOptions = {}
): Promise<AgentOSConfig> {
  return createAgentOSConfig(options);
}
