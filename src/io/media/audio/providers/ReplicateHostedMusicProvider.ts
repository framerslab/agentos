/**
 * Create one music prediction with `Prefer: wait=60`. If it is still running,
 * poll its read URL with the same key. Each request has its own time limit.
 * @internal
 */
import { ApiKeyPool } from '../../../../core/providers/ApiKeyPool.js';
import { REPLICATE_API_URL, runReplicatePrediction } from '../../replicatePredictions.js';
import type { IAudioGenerator } from '../IAudioGenerator.js';
import type { MusicGenerateRequest, SFXGenerateRequest, AudioResult } from '../types.js';
import { extractAudioUrl } from './ReplicateAudioProvider.js';

/** The settings that distinguish music endpoints that accept a model and input. */
export interface ReplicateHostedMusic {
  /** Provider name used in errors. */
  label: string;
  defaultModel: string;
  /** Variables named by the missing-key error. */
  keyHint: string;
  /** Extra inputs sent after the prompt and before the duration. */
  fixedInput?: Record<string, unknown>;
}

/** Music generation for endpoints that accept `{ model, input }` at `/predictions`. */
export abstract class ReplicateHostedMusicProvider implements IAudioGenerator {
  /** @inheritdoc */
  abstract readonly providerId: string;
  /** @inheritdoc */
  public isInitialized = false;
  /** @inheritdoc */
  public defaultModelId?: string;

  private keyPool!: ApiKeyPool;
  private _config!: { baseURL: string; pollIntervalMs: number; timeoutMs: number };

  protected constructor(private readonly hosted: ReplicateHostedMusic) {}

  /** Set the endpoint, key pool, model and polling limits. */
  async initialize(config: Record<string, unknown>): Promise<void> {
    const apiKey = typeof config.apiKey === 'string' ? config.apiKey.trim() : '';
    if (!apiKey) {
      throw new Error(`${this.hosted.label} provider requires apiKey (${this.hosted.keyHint}).`);
    }

    this._config = {
      baseURL:
        typeof config.baseURL === 'string' && config.baseURL.trim()
          ? config.baseURL.trim()
          : REPLICATE_API_URL,
      pollIntervalMs:
        typeof config.pollIntervalMs === 'number' && config.pollIntervalMs > 0
          ? config.pollIntervalMs
          : 5000,
      timeoutMs:
        typeof config.timeoutMs === 'number' && config.timeoutMs > 0
          ? config.timeoutMs
          : 300_000,
    };
    this.defaultModelId =
      typeof config.defaultModelId === 'string' && config.defaultModelId.trim()
        ? config.defaultModelId.trim()
        : this.hosted.defaultModel;
    this.keyPool = new ApiKeyPool(apiKey);
    this.isInitialized = true;
  }

  /** Generate music from a prompt and an optional duration. */
  async generateMusic(request: MusicGenerateRequest): Promise<AudioResult> {
    const { label, defaultModel, fixedInput } = this.hosted;
    if (!this.isInitialized) {
      throw new Error(`${label} provider is not initialized. Call initialize() first.`);
    }

    const model = request.modelId || this.defaultModelId || defaultModel;
    const input: Record<string, unknown> = { prompt: request.prompt, ...fixedInput };
    if (request.durationSec !== undefined) input.duration = request.durationSec;

    const prediction = await runReplicatePrediction({
      baseURL: this._config.baseURL,
      path: '/predictions',
      body: { model, input },
      apiKey: this.keyPool.next(),
      scheme: 'Token',
      waitSeconds: 60,
      pollIntervalMs: this._config.pollIntervalMs,
      timeoutMs: this._config.timeoutMs,
      errors: {
        create: (status, text) => new Error(`${label} prediction submission failed (${status}): ${text}`),
        poll: (status, text) => new Error(`${label} prediction polling failed (${status}): ${text}`),
        timeout: (ms) => new Error(`${label} music generation timed out after ${ms}ms.`),
      },
    });

    if (prediction.status === 'failed') {
      throw new Error(`${label} music generation failed: ${prediction.error ?? 'unknown error'}`);
    }
    if (prediction.status === 'canceled') {
      throw new Error(`${label} music generation was canceled.`);
    }
    // In a list the audio is the first string: an object before it can be the cover.
    const { output } = prediction;
    const listed: unknown = Array.isArray(output) ? output.find((item) => typeof item === 'string') : undefined;
    const audioUrl = extractAudioUrl(listed ?? output);
    if (!audioUrl) {
      throw new Error(`${label} prediction succeeded but returned no audio output.`);
    }

    return {
      created: Math.floor(Date.now() / 1000),
      modelId: model,
      providerId: this.providerId,
      audio: [{
        url: audioUrl,
        mimeType: 'audio/mpeg',
        providerMetadata: { predictionId: prediction.id },
      }],
      usage: { totalAudioClips: 1 },
    };
  }

  /** Reject sound effects requests on this music-only provider. */
  async generateSFX(_request: SFXGenerateRequest): Promise<AudioResult> {
    throw new Error(`${this.hosted.label} provider does not support SFX generation. Use an SFX-capable provider.`);
  }

  /** Whether this provider supports the requested capability. */
  supports(capability: 'music' | 'sfx'): boolean {
    return capability === 'music';
  }

  /** Require initialization before the next call. */
  async shutdown(): Promise<void> {
    this.isInitialized = false;
  }
}
