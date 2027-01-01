import {
  type GeneratedImage,
  getImageProviderOptions,
  type IImageProvider,
  normalizeOutputFormat,
  parseDataUrl,
  type ImageGenerationRequest,
  type ImageGenerationResult,
  type ImageModelInfo,
  type OpenRouterImageProviderOptions,
} from '../IImageProvider.js';
import { ApiKeyPool } from '../../../../core/providers/ApiKeyPool.js';
import { createContentSafeConsole } from '../../../../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('media');

export interface OpenRouterImageProviderConfig {
  apiKey: string;
  baseURL?: string;
  defaultModelId?: string;
  siteUrl?: string;
  appName?: string;
}

type OpenRouterImageResponse = {
  id?: string;
  created?: number;
  model?: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    cost?: number;
  };
  choices?: Array<{
    message?: {
      role?: string;
      content?: string | null;
      images?: Array<{
        type?: string;
        image_url?: { url?: string };
        imageUrl?: { url?: string };
      }>;
    };
  }>;
};

export class OpenRouterImageProvider implements IImageProvider {
  public readonly providerId = 'openrouter';
  public isInitialized = false;
  public defaultModelId?: string;

  private config!: Required<Pick<OpenRouterImageProviderConfig, 'apiKey'>> & OpenRouterImageProviderConfig;
  private keyPool!: ApiKeyPool;

  async initialize(config: Record<string, unknown>): Promise<void> {
    const apiKey = typeof config.apiKey === 'string' ? config.apiKey.trim() : '';
    if (!apiKey) {
      throw new Error('OpenRouter image provider requires apiKey.');
    }

    this.keyPool = new ApiKeyPool(apiKey);
    this.config = {
      apiKey,
      baseURL:
        typeof config.baseURL === 'string' && config.baseURL.trim()
          ? config.baseURL.trim()
          : 'https://openrouter.ai/api/v1',
      defaultModelId:
        typeof config.defaultModelId === 'string' && config.defaultModelId.trim()
          ? config.defaultModelId.trim()
          : undefined,
      siteUrl:
        typeof config.siteUrl === 'string' && config.siteUrl.trim()
          ? config.siteUrl.trim()
          : undefined,
      appName:
        typeof config.appName === 'string' && config.appName.trim()
          ? config.appName.trim()
          : 'AgentOS',
    };
    this.defaultModelId = this.config.defaultModelId;
    this.isInitialized = true;
  }

  async generateImage(request: ImageGenerationRequest): Promise<ImageGenerationResult> {
    if (!this.isInitialized) {
      throw new Error('OpenRouter image provider is not initialized.');
    }

    if (request.referenceImageUrl) {
      console.debug(
        '[openrouter] referenceImageUrl is not natively supported — ' +
        'field ignored. Use Replicate (Pulid), Fal, or SD-Local for character consistency.'
      );
    }

    const providerOptions = getImageProviderOptions<OpenRouterImageProviderOptions>(
      this.providerId,
      request.providerOptions,
    );
    const body: Record<string, unknown> = {
      model: request.modelId || this.defaultModelId,
      messages: [{ role: 'user', content: request.prompt }],
      modalities: request.modalities && request.modalities.length > 0 ? request.modalities : ['image', 'text'],
      stream: false,
    };

    const imageConfig: Record<string, unknown> = {};
    if (request.aspectRatio) imageConfig.aspect_ratio = request.aspectRatio;
    if (request.size) imageConfig.image_size = request.size;
    if (request.outputFormat) imageConfig.image_format = normalizeOutputFormat(request.outputFormat);
    if (providerOptions?.imageConfig) Object.assign(imageConfig, providerOptions.imageConfig);
    if (Object.keys(imageConfig).length > 0) body.image_config = imageConfig;
    if (providerOptions) {
      const { imageConfig: _imageConfig, provider, transforms, extraBody, ...passthrough } = providerOptions;
      if (provider) body.provider = provider;
      if (transforms) body.transforms = transforms;
      if (Object.keys(passthrough).length > 0) Object.assign(body, passthrough);
      if (extraBody) Object.assign(body, extraBody);
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.keyPool.next()}`,
      'Content-Type': 'application/json',
    };
    if (this.config.siteUrl) headers['HTTP-Referer'] = this.config.siteUrl;
    if (this.config.appName) headers['X-Title'] = this.config.appName;

    const response = await fetch(`${this.config.baseURL}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`OpenRouter image generation failed (${response.status}): ${errorText}`);
    }

    const json = (await response.json()) as OpenRouterImageResponse;
    const message = json.choices?.[0]?.message;
    const images: GeneratedImage[] = (message?.images ?? [])
      .map((item) => item.image_url?.url ?? item.imageUrl?.url)
      .filter((value): value is string => typeof value === 'string' && value.length > 0)
      .map((value) => {
        const parsed = parseDataUrl(value);
        return {
          ...parsed,
          url: parsed.dataUrl?.startsWith('data:') ? undefined : parsed.dataUrl,
        };
      });

    return {
      created: json.created ?? Math.floor(Date.now() / 1000),
      modelId: json.model ?? String(body.model),
      providerId: this.providerId,
      text: typeof message?.content === 'string' ? message.content : undefined,
      images,
      usage: {
        totalImages: images.length,
        promptTokens: json.usage?.prompt_tokens,
        completionTokens: json.usage?.completion_tokens,
        totalTokens: json.usage?.total_tokens,
        totalCostUSD: json.usage?.cost,
      },
    };
  }

  async listAvailableModels(): Promise<ImageModelInfo[]> {
    return [];
  }
}
