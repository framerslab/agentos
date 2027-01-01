/**
 * @module media/audio/providers/SunoProvider
 *
 * Sends `{ model, input }` to a predictions endpoint for music generation.
 * Use a custom `baseURL` that accepts this request.
 */
import { ReplicateHostedMusicProvider } from './ReplicateHostedMusicProvider.js';

/**
 * Configuration for the Suno music generation provider.
 *
 * @example
 * ```typescript
 * const config: SunoProviderConfig = {
 *   apiKey: process.env.SUNO_API_KEY ?? process.env.REPLICATE_API_TOKEN!,
 * };
 * ```
 *
 * @deprecated The default model was unavailable on Replicate when checked on
 * 28 December 2026. `generateMusic()` uses this built-in only with `provider: 'suno'`.
 * Use `replicate-audio` for automatic selection.
 */
export interface SunoProviderConfig {
  /**
   * Replicate API token. Sent as `Authorization: Token ${apiKey}`.
   * Accepts either SUNO_API_KEY or REPLICATE_API_TOKEN.
   */
  apiKey: string;

  /**
   * Base URL for the Replicate API. Override for testing or proxy setups.
   * @default 'https://api.replicate.com/v1'
   */
  baseURL?: string;

  /**
   * Default model to use when the request doesn't specify one.
   * @default 'suno-ai/suno'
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
 * 28 December 2026. `generateMusic()` uses this built-in only with `provider: 'suno'`.
 * Use `replicate-audio` for automatic selection.
 */
export class SunoProvider extends ReplicateHostedMusicProvider {
  /** @inheritdoc */
  public readonly providerId = 'suno';

  constructor() {
    super({
      label: 'Suno',
      defaultModel: 'suno-ai/suno',
      keyHint: 'SUNO_API_KEY or REPLICATE_API_TOKEN',
      fixedInput: { make_instrumental: true },
    });
  }
}
