/**
 * @module media/audio/providers/UdioProvider
 *
 * Sends `{ model, input }` to a predictions endpoint for music generation.
 * Use a custom `baseURL` that accepts this request.
 */
import { ReplicateHostedMusicProvider } from './ReplicateHostedMusicProvider.js';

/**
 * Configuration for the Udio music generation provider.
 *
 * @example
 * ```typescript
 * const config: UdioProviderConfig = {
 *   apiKey: process.env.REPLICATE_API_TOKEN!,
 * };
 * ```
 *
 * @deprecated The default model was unavailable on Replicate when checked on
 * 28 December 2026. `generateMusic()` uses this built-in only with `provider: 'udio'`.
 * Use `replicate-audio` for automatic selection.
 */
export interface UdioProviderConfig {
  /** Replicate API token. Sent as `Authorization: Token ${apiKey}`. */
  apiKey: string;

  /**
   * Base URL for the Replicate API. Override for testing or proxy setups.
   * @default 'https://api.replicate.com/v1'
   */
  baseURL?: string;

  /**
   * Default model to use when the request doesn't specify one.
   * @default 'udio/udio'
   */
  defaultModelId?: string;

  /**
   * Milliseconds between prediction status polls.
   * @default 5000
   */
  pollIntervalMs?: number;

  /**
   * Maximum milliseconds to wait for generation before timing out.
   * @default 300000
   */
  timeoutMs?: number;
}

/**
 * Sends `{ model, input }` to a predictions endpoint for music generation.
 * Use a custom `baseURL` that accepts this request.
 *
 * @deprecated The default model was unavailable on Replicate when checked on
 * 28 December 2026. `generateMusic()` uses this built-in only with `provider: 'udio'`.
 * Use `replicate-audio` for automatic selection.
 */
export class UdioProvider extends ReplicateHostedMusicProvider {
  /** @inheritdoc */
  public readonly providerId = 'udio';

  constructor() {
    super({
      label: 'Udio',
      defaultModel: 'udio/udio',
      keyHint: 'REPLICATE_API_TOKEN',
    });
  }
}
