// File: backend/agentos/core/llm/providers/AIModelProviderManager.ts
/**
 * @fileoverview Manages different AI Model Provider instances.
 * It loads, configures, and provides access to them, enabling a provider-agnostic
 * approach to model usage within AgentOS. This manager acts as a central registry
 * and factory for IProvider implementations.
 *
 * Key Responsibilities:
 * - Dynamically loading and initializing configured provider instances (e.g., OpenAI, OpenRouter, Ollama).
 * - Providing a unified interface to access specific providers or the default provider.
 * - Mapping model IDs to their respective providers, especially for prefixed model IDs (e.g., "openai/gpt-6.2-sol").
 * - Caching and serving lists of all available models across all configured and enabled providers.
 * - Offering methods to retrieve detailed information (`ModelInfo`) for specific models.
 *
 * This class is crucial for decoupling the core AgentOS logic from concrete LLM provider implementations,
 * allowing for flexibility and easier integration of new providers.
 *
 * @module backend/agentos/core/llm/providers/AIModelProviderManager
 */

import { IProvider, ModelInfo } from './IProvider';
import { OpenAIProvider, OpenAIProviderConfig } from './implementations/OpenAIProvider';
import { OpenRouterProvider, OpenRouterProviderConfig } from './implementations/OpenRouterProvider';
import { RequestyProvider, RequestyProviderConfig } from './implementations/RequestyProvider';
import { OpperProvider, OpperProviderConfig } from './implementations/OpperProvider';
import { VoightProvider, VoightProviderConfig } from './implementations/VoightProvider';
import { OllamaProvider, OllamaProviderConfig } from './implementations/OllamaProvider';
import { AnthropicProvider, AnthropicProviderConfig } from './implementations/AnthropicProvider';
import { GroqProvider, GroqProviderConfig } from './implementations/GroqProvider';
import { TogetherProvider, TogetherProviderConfig } from './implementations/TogetherProvider';
import { MistralProvider, MistralProviderConfig } from './implementations/MistralProvider';
import { XAIProvider, XAIProviderConfig } from './implementations/XAIProvider';
import { VeniceProvider, VeniceProviderConfig } from './implementations/VeniceProvider';
import { BF16Provider, BF16ProviderConfig } from './implementations/BF16Provider';
import { GeminiProvider, GeminiProviderConfig } from './implementations/GeminiProvider';
import { ClaudeCodeProvider, ClaudeCodeProviderConfig } from './implementations/ClaudeCodeProvider';
import { GeminiCLIProvider, GeminiCLIProviderConfig } from './implementations/GeminiCLIProvider';
import { LiteLLMProvider, LiteLLMProviderConfig } from './implementations/LiteLLMProvider';
import { MiniMaxProvider, MiniMaxProviderConfig } from './implementations/MiniMaxProvider';
import { GMIError, GMIErrorCode, createGMIErrorFromError } from '../../utils/errors.js'; // Corrected import path
import { createContentSafeConsole } from '../../logging/contentSafeConsole.js';
import { moduleLogger } from '../../logging/loggerFactory.js';
import { providerName } from '../../logging/events.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('provider_manager');
const log = moduleLogger('llm.manager', 'provider_manager');

/**
 * Configuration for a single AI model provider entry within the manager.
 * @interface ProviderConfigEntry
 */
export interface ProviderConfigEntry {
  providerId: string;
  enabled: boolean;
  config: Partial<OpenAIProviderConfig | OpenRouterProviderConfig | RequestyProviderConfig | OpperProviderConfig | VoightProviderConfig | OllamaProviderConfig | AnthropicProviderConfig | GroqProviderConfig | TogetherProviderConfig | MistralProviderConfig | XAIProviderConfig | VeniceProviderConfig | BF16ProviderConfig | GeminiProviderConfig | ClaudeCodeProviderConfig | GeminiCLIProviderConfig | MiniMaxProviderConfig | Record<string, any>>;
  isDefault?: boolean;
}

/**
 * Configuration for the AIModelProviderManager itself.
 * @interface AIModelProviderManagerConfig
 */
export interface AIModelProviderManagerConfig {
  providers: ProviderConfigEntry[];
}

/**
 * Gateways whose API takes a `vendor/model` id and sends it to that vendor's endpoint through the gateway (Opper's
 * `/v3/compat` reads `anthropic/claude-sonnet-4-6` as an endpoint pin), or names every model that way (Voight's
 * `openai/gpt-oss-20b`). When one is the default provider, a model-only lookup of such an id resolves to it before the
 * vendor's own provider.
 */
const VENDOR_PINNING_GATEWAYS: ReadonlySet<string> = new Set(['opper', 'voight']);

/**
 * @class AIModelProviderManager
 * @description Manages and provides access to various configured AI model provider instances (`IProvider`).
 */
export class AIModelProviderManager {
  private readonly providers: Map<string, IProvider> = new Map();
  private defaultProviderId?: string;
  private readonly modelToProviderMap: Map<string, string> = new Map();
  /** Every provider whose catalog lists a model id, in registration order: a shared id resolves to the default among them. */
  private readonly modelToProviderIds: Map<string, string[]> = new Map();
  private allModelsCache: ModelInfo[] | null = null;
  /** Errors thrown by providers that failed to initialize, keyed by configured provider id. */
  private readonly providerInitErrors: Map<string, unknown> = new Map();
  /** The entry each provider in {@link providers} was initialized from, keyed as that map is. */
  private readonly providerEntries: Map<string, ProviderConfigEntry> = new Map();
  public isInitialized: boolean = false;

  constructor() {}

  /**
   * Gates the start-up trace still written to the console (no providers
   * enabled) to AGENTOS_DEBUG=1 or true, or AGENTOS_LOG_LEVEL=debug, so a
   * call site that memoizes a fresh manager does not print it on every call.
   * The other start-up lines are debug events, which the logger's level
   * filters. Errors and warnings still log unchanged.
   */
  private static debugEnabled(): boolean {
    const env = typeof process !== 'undefined' ? process.env : undefined;
    if (!env) return false;
    return env.AGENTOS_DEBUG === '1'
      || env.AGENTOS_DEBUG === 'true'
      || (env.AGENTOS_LOG_LEVEL ?? '').toLowerCase() === 'debug';
  }

  /**
   * Ensures the manager has been properly initialized before any operations.
   * @private
   * @throws {GMIError} If the manager is not initialized.
   */
  private ensureInitialized(): void {
    if (!this.isInitialized) {
      throw new GMIError(
        'AIModelProviderManager is not initialized. Call initialize() first.',
        GMIErrorCode.NOT_INITIALIZED,
        undefined,
        'AIModelProviderManager'
      );
    }
  }


  public async initialize(config: AIModelProviderManagerConfig): Promise<void> {
    if (this.isInitialized) {
      console.warn("AIModelProviderManager: Manager is already initialized. Re-initializing will reset providers.");
      // The replaced providers leave routing at once, then end their work: a provider's shutdown() closes its key
      // pool, so its recheck timer stops and what its probes found is written before the new providers read the
      // same store, and no call reaches a provider while it shuts down.
      const replaced = Array.from(this.providers.values());
      this.providers.clear();
      this.providerEntries.clear();
      this.modelToProviderMap.clear();
      this.modelToProviderIds.clear();
      this.providerInitErrors.clear();
      this.allModelsCache = null;
      this.defaultProviderId = undefined;
      await Promise.allSettled(replaced.map((provider) => provider.shutdown()));
    }

    if (!config || !Array.isArray(config.providers)) {
      console.warn("AIModelProviderManager: No providers configured or configuration is invalid. Manager will be empty.");
      this.isInitialized = true;
      return;
    }

    for (const providerEntry of config.providers) {
      if (!providerEntry.enabled) {
        console.log(`AIModelProviderManager: Provider '${providerEntry.providerId}' is disabled. Skipping.`);
        continue;
      }

      let providerInstance: IProvider | undefined;
      try {
        switch (providerEntry.providerId.toLowerCase()) {
          case 'openai':
            providerInstance = new OpenAIProvider();
            break;
          case 'openrouter':
            providerInstance = new OpenRouterProvider();
            break;
          case 'requesty':
            providerInstance = new RequestyProvider();
            break;
          case 'opper':
            providerInstance = new OpperProvider();
            break;
          case 'voight':
            providerInstance = new VoightProvider();
            break;
          case 'ollama':
            providerInstance = new OllamaProvider();
            break;
          case 'anthropic':
            providerInstance = new AnthropicProvider();
            break;
          case 'groq':
            providerInstance = new GroqProvider();
            break;
          case 'together':
            providerInstance = new TogetherProvider();
            break;
          case 'mistral':
            providerInstance = new MistralProvider();
            break;
          case 'xai':
            providerInstance = new XAIProvider();
            break;
          case 'venice':
            providerInstance = new VeniceProvider();
            break;
          case 'bf16':
            providerInstance = new BF16Provider();
            break;
          case 'gemini':
            providerInstance = new GeminiProvider();
            break;
          case 'claude-code-cli':
            providerInstance = new ClaudeCodeProvider();
            break;
          case 'gemini-cli':
            providerInstance = new GeminiCLIProvider();
            break;
          case 'litellm':
            providerInstance = new LiteLLMProvider();
            break;
          case 'minimax':
            providerInstance = new MiniMaxProvider();
            break;
          default:
            console.warn(`AIModelProviderManager: Unknown provider ID '${providerEntry.providerId}'. Skipping.`);
            continue;
        }

        await providerInstance.initialize(providerEntry.config || {});
        this.providers.set(providerInstance.providerId, providerInstance);
        this.providerEntries.set(providerInstance.providerId, providerEntry);
        log.debug('llm.provider_ready', { provider: providerName(providerInstance.providerId) });

        if (providerEntry.isDefault && !this.defaultProviderId) {
          this.defaultProviderId = providerInstance.providerId;
        }

        await this.cacheModelsFromProvider(providerInstance);

      } catch (error: unknown) {
        this.providerInitErrors.set(providerEntry.providerId, error);
        const gmiError = createGMIErrorFromError( // Using the imported function
          error, // Pass the original error
          GMIErrorCode.LLM_PROVIDER_ERROR,
          { providerId: providerEntry.providerId },
          `Failed to initialize provider '${providerEntry.providerId}'`
        );
        console.error(gmiError.message, gmiError.details);
      }
    }

    if (!this.defaultProviderId && this.providers.size > 0) {
      this.defaultProviderId = this.providers.keys().next().value;
    }

    if (this.defaultProviderId) {
      log.debug('llm.default_changed', { provider: providerName(this.defaultProviderId) });
    } else if (config.providers.some(p => p.enabled)) {
      console.warn("AIModelProviderManager: No default provider could be set.");
    } else if (AIModelProviderManager.debugEnabled()) {
      console.log("AIModelProviderManager: No providers enabled or configured.");
    }
    this.isInitialized = true;
    log.debug('llm.manager_state', { state: 'ready', count: this.providers.size });
  }

  private async cacheModelsFromProvider(provider: IProvider): Promise<void> {
    if (provider.isInitialized && typeof provider.listAvailableModels === 'function') {
      try {
        const models = await provider.listAvailableModels();
        // A provider that replaced an earlier instance under the same id serves its own catalog: the memberships the
        // earlier instance's catalog gave it are dropped first, so a model only that one listed no longer prefers it.
        for (const [modelId, servers] of this.modelToProviderIds) {
          const kept = servers.filter(id => id !== provider.providerId);
          if (kept.length === servers.length) continue;
          if (kept.length > 0) this.modelToProviderIds.set(modelId, kept);
          else this.modelToProviderIds.delete(modelId);
        }
        models.forEach(model => {
          if (!this.modelToProviderMap.has(model.modelId)) {
            this.modelToProviderMap.set(model.modelId, provider.providerId);
          }
          const servers = this.modelToProviderIds.get(model.modelId) ?? [];
          if (!servers.includes(provider.providerId)) servers.push(provider.providerId);
          this.modelToProviderIds.set(model.modelId, servers);
        });
        this.allModelsCache = null;
      } catch (error: unknown) {
        const gmiError = createGMIErrorFromError( // Using the imported function
          error,
          GMIErrorCode.LLM_PROVIDER_ERROR,
          { providerId: provider.providerId },
          `Error caching models from provider '${provider.providerId}'`
        );
        console.error(gmiError.message, gmiError.details);
      }
    }
  }

  /**
   * Returns the error a provider threw during {@link initialize}, so a caller
   * that finds the provider missing can report why (for example the HTTP 401
   * of a rejected API key) instead of a bare "not available".
   *
   * @param providerId - The provider id as configured.
   * @returns The thrown error, or undefined when the provider initialized or
   *   was never configured.
   */
  public getProviderInitError(providerId: string): unknown {
    return this.providerInitErrors.get(providerId);
  }

  public getProvider(providerId: string): IProvider | undefined {
    this.ensureInitialized(); // Corrected: using ensureInitialized
    const provider = this.providers.get(providerId);
    return provider?.isInitialized ? provider : undefined;
  }

  /**
   * The configuration entry a provider is served from: of the enabled entries whose `providerId` names it, in any
   * letter case, the last one whose provider initialized. A later entry's provider replaces an earlier one's, and an
   * entry whose provider fails to initialize leaves the one served before it.
   *
   * @param providerId - The provider's id, in any letter case.
   * @returns The entry as configured, or undefined when the provider is not served.
   */
  public getProviderEntry(providerId: string): ProviderConfigEntry | undefined {
    this.ensureInitialized();
    const id = providerId.toLowerCase();
    return this.getProvider(id) ? this.providerEntries.get(id) : undefined;
  }

  public getDefaultProvider(): IProvider | undefined {
    this.ensureInitialized(); // Corrected: using ensureInitialized
    return this.defaultProviderId ? this.getProvider(this.defaultProviderId) : undefined;
  }

  /**
   * The default provider, for a `vendor/model` id, when the default is a gateway that reads such an id as a pin to
   * that vendor's endpoint ({@link VENDOR_PINNING_GATEWAYS}, Opper and Voight). A namespaced id then goes through the gateway,
   * never to the vendor's own provider and its key.
   *
   * @param modelId - The model id.
   * @returns The gateway, or undefined when the id is bare, the default is not such a gateway, or it is not served.
   */
  public getVendorPinningGateway(modelId: string): IProvider | undefined {
    this.ensureInitialized();
    if (!modelId.includes('/') || !this.defaultProviderId || !VENDOR_PINNING_GATEWAYS.has(this.defaultProviderId)) {
      return undefined;
    }
    return this.getProvider(this.defaultProviderId);
  }

  /**
   * The provider a model id alone resolves to.
   *
   * 1. A `vendor/model` id goes to the default provider when the default is a gateway that pins a vendor's endpoint
   *    by such an id ({@link VENDOR_PINNING_GATEWAYS}, Opper and Voight), before any catalog: with Opper the default,
   *    `anthropic/claude-sonnet-4-6` goes to Opper and never to Anthropic's provider with its key, and
   *    `openai/gpt-6-luna` goes to Opper though OpenRouter's catalog lists it. GMI routes such an id the same way.
   * 2. An id several catalogs list goes to the default provider when the default lists it (OpenAI and Opper both
   *    list `gpt-6-luna`; with Opper the default, `gpt-6-luna` goes to Opper), else to the first-registered provider
   *    that lists it.
   * 3. A provider whose default model is the id.
   * 4. A `vendor/model` id whose prefix is a served provider's id goes to that provider.
   * 5. The default provider.
   *
   * @param modelId - The model id, bare or `vendor/model`.
   * @returns The provider, or undefined when none is served.
   */
  public getProviderForModel(modelId: string): IProvider | undefined {
    this.ensureInitialized(); // Corrected: using ensureInitialized
    const gateway = this.getVendorPinningGateway(modelId);
    if (gateway) return gateway;
    const servers = this.modelToProviderIds.get(modelId);
    if (servers && this.defaultProviderId && servers.includes(this.defaultProviderId)) {
      const byDefault = this.getProvider(this.defaultProviderId);
      if (byDefault) return byDefault;
    }
    const mappedProviderId = this.modelToProviderMap.get(modelId);
    if (mappedProviderId) {
      const provider = this.getProvider(mappedProviderId);
      if (provider) return provider;
    }

    for (const provider of this.providers.values()) {
      if (provider.isInitialized && provider.defaultModelId === modelId) {
        return provider;
      }
    }
    
    if (modelId.includes('/')) {
      const prefix = modelId.split('/')[0];
      const providerByPrefix = this.getProvider(prefix);
      if (providerByPrefix) return providerByPrefix;
    }

    console.warn(`AIModelProviderManager: Could not determine a specific provider for model '${modelId}'. Falling back to default provider if available.`);
    return this.getDefaultProvider();
  }

  /**
   * Lists every model the initialized providers serve: one row per
   * (providerId, modelId), in provider registration order. Two providers can
   * serve the same model id (gemini and gemini-cli, anthropic and
   * claude-code-cli), and routing names the provider, so each keeps its row.
   * A bare-id `find` still lands on the first-registered provider, matching
   * {@link getProviderForModel}.
   */
  public async listAllAvailableModels(): Promise<ModelInfo[]> {
    this.ensureInitialized(); // Corrected: using ensureInitialized
    if (this.allModelsCache) {
      return [...this.allModelsCache];
    }

    let allModels: ModelInfo[] = [];
    const promises: Promise<ModelInfo[]>[] = [];

    for (const provider of this.providers.values()) {
      if (provider.isInitialized && typeof provider.listAvailableModels === 'function') {
        promises.push(
          provider.listAvailableModels().then(models => 
            models.map(m => ({ ...m, providerId: provider.providerId }))
          ).catch(error => {
            console.error(`AIModelProviderManager: Failed to list models from provider '${provider.providerId}':`, error);
            return [];
          })
        );
      }
    }
    
    const results = await Promise.allSettled(promises);
    results.forEach(result => {
      if (result.status === 'fulfilled') {
        allModels = allModels.concat(result.value);
      }
    });

    // Unique per (provider, model): keying on the model id alone dropped the
    // second provider's row, so a ModelRouter rule or default naming that
    // provider matched nothing.
    const seen = new Set<string>();
    const uniqueModels: ModelInfo[] = [];
    for (const model of allModels) {
      const key = `${model.providerId}\u0000${model.modelId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      uniqueModels.push(model);
    }
    this.allModelsCache = uniqueModels;
    return [...this.allModelsCache];
  }

  public async getModelInfo(modelId: string, providerId?: string): Promise<ModelInfo | undefined> {
    this.ensureInitialized(); // Corrected: using ensureInitialized
    let targetProvider: IProvider | undefined;

    if (providerId) {
      targetProvider = this.getProvider(providerId);
    } else {
      targetProvider = this.getProviderForModel(modelId);
    }
    
    if (targetProvider && typeof targetProvider.getModelInfo === 'function') {
      try {
        const modelInfo = await targetProvider.getModelInfo(modelId);
        if (modelInfo) return { ...modelInfo, providerId: targetProvider.providerId };
      } catch (e) {
        console.warn(`AIModelProviderManager: Error getting model info for '${modelId}' from provider '${targetProvider.providerId}'. Will try cache.`, e);
      }
    }

    const allModels = await this.listAllAvailableModels();
    return allModels.find(m => m.modelId === modelId && (providerId ? m.providerId === providerId : true));
  }

  public async checkOverallHealth(): Promise<{
    isOverallHealthy: boolean;
    providerDetails: Array<{ providerId: string; isHealthy: boolean; details?: any }>;
  }> {
    this.ensureInitialized(); // Corrected: using ensureInitialized
    const providerDetails: Array<{ providerId: string; isHealthy: boolean; details?: any }> = [];
    let isOverallHealthy = true;

    for (const provider of this.providers.values()) {
      if (provider.isInitialized && typeof provider.checkHealth === 'function') {
        try {
          const health = await provider.checkHealth();
          providerDetails.push({ providerId: provider.providerId, ...health });
          if (!health.isHealthy) {
            isOverallHealthy = false;
          }
        } catch (error: any) {
          isOverallHealthy = false;
          providerDetails.push({
            providerId: provider.providerId,
            isHealthy: false,
            details: { message: `Health check failed for ${provider.providerId}: ${error.message}`, error }
          });
        }
      } else {
        providerDetails.push({ providerId: provider.providerId, isHealthy: provider.isInitialized, details: provider.isInitialized ? "Initialized, no specific health check method." : "Not initialized." });
        if(!provider.isInitialized) isOverallHealthy = false;
      }
    }
    return { isOverallHealthy, providerDetails };
  }

  public async shutdown(): Promise<void> {
    if (!this.isInitialized) {
      console.warn("AIModelProviderManager: Shutdown called but manager was not initialized or already shut down.");
      return;
    }
    console.log("AIModelProviderManager: Shutting down all managed providers...");
    const shutdownPromises: Promise<void>[] = [];
    for (const provider of this.providers.values()) {
      if (provider.isInitialized && typeof provider.shutdown === 'function') {
        shutdownPromises.push(
          provider.shutdown().catch(error => {
            console.error(`AIModelProviderManager: Error shutting down provider '${provider.providerId}':`, error);
          })
        );
      }
    }
    await Promise.allSettled(shutdownPromises);
    this.providers.clear();
    this.providerEntries.clear();
    this.modelToProviderMap.clear();
    this.modelToProviderIds.clear();
    this.allModelsCache = null;
    this.defaultProviderId = undefined;
    this.isInitialized = false;
    console.log("AIModelProviderManager: Shutdown complete. All providers processed.");
  }
}

