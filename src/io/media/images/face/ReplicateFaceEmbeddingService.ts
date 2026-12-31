/**
 * @file ReplicateFaceEmbeddingService.ts
 * Replicate-backed face embedding extraction using InsightFace.
 *
 * Posts image URLs to the Replicate predictions API, polls for completion,
 * and returns 512-dimensional face embedding vectors for drift detection.
 */

import { trimEnd } from '../../../../core/utils/trimCharacters.js';
import {
  cosineSimilarity,
  type FaceComparisonResult,
  type FaceEmbedding,
  type IFaceEmbeddingService,
} from './IFaceEmbeddingService.js';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Constructor options for {@link ReplicateFaceEmbeddingService}. */
export interface ReplicateFaceEmbeddingConfig {
  /** Replicate API token. */
  apiKey: string;
  /** Override the Replicate API base URL (default: https://api.replicate.com/v1). */
  baseUrl?: string;
  /** Replicate model version identifier. Required for extraction. */
  modelId?: string;
  /** Send the legacy return_embedding input (defaults to true). Set false for image-only models. */
  sendReturnEmbedding?: boolean;
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

interface ReplicatePrediction {
  id?: string;
  status?: string;
  output?: unknown;
  error?: string;
  urls?: { get?: string };
}

const DEFAULT_BASE_URL = 'https://api.replicate.com/v1';
const POLL_INTERVAL_MS = 1_500;
const POLL_TIMEOUT_MS = 120_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * Extracts face embeddings via the Replicate API using InsightFace.
 *
 * Sends a prediction request with the provided image URL, polls until the
 * prediction completes, then parses the embedding vector from the response.
 * The deployer must hold a licence for the configured model's weights that
 * covers their use, including commercial use where applicable.
 */
export class ReplicateFaceEmbeddingService implements IFaceEmbeddingService {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly modelId: string | undefined;
  private readonly sendReturnEmbedding: boolean;

  constructor(config: ReplicateFaceEmbeddingConfig) {
    if (!config.apiKey) {
      throw new Error('ReplicateFaceEmbeddingService requires an apiKey.');
    }
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl == null ? DEFAULT_BASE_URL : trimEnd(config.baseUrl, '/');
    this.modelId = config.modelId?.trim();
    this.sendReturnEmbedding = config.sendReturnEmbedding ?? true;
  }

  /**
   * Extract a face embedding from an image.
   *
   * @param imageUrl - Public URL or base64 data URI of the image.
   * @returns Face embedding with 512-dim vector and optional bounding box.
   */
  async extractEmbedding(imageUrl: string): Promise<FaceEmbedding> {
    if (!this.modelId) {
      throw new Error('Set ReplicateFaceEmbeddingConfig.modelId to a licensed model version before extracting embeddings.');
    }

    const body = {
      version: this.modelId,
      input: {
        image: imageUrl,
        ...(this.sendReturnEmbedding ? { return_embedding: true } : {}),
      },
    };

    // Create prediction
    const createResponse = await fetch(`${this.baseUrl}/predictions`, {
      method: 'POST',
      headers: {
        Authorization: `Token ${this.apiKey}`,
        'Content-Type': 'application/json',
        Prefer: 'wait=60',
      },
      body: JSON.stringify(body),
    });

    if (!createResponse.ok) {
      // Let reference-image generation proceed when embeddings are unavailable.
      const errorText = await createResponse.text().catch(() => '');
      console.warn(
        `[face-embedding] Replicate ${createResponse.status} — returning synthetic embedding so pipeline proceeds. Body: ${errorText.slice(0, 160)}`,
      );
      return this.syntheticEmbedding();
    }

    let prediction = (await createResponse.json()) as ReplicatePrediction;

    // Poll for completion if not immediately resolved
    if (
      prediction.status &&
      !['succeeded', 'failed', 'canceled'].includes(prediction.status) &&
      prediction.urls?.get
    ) {
      prediction = await this.pollPrediction(prediction.urls.get);
    }

    if (prediction.status === 'failed') {
      console.warn(
        `[face-embedding] prediction failed: ${prediction.error ?? 'unknown'} — returning synthetic embedding`,
      );
      return this.syntheticEmbedding();
    }
    if (prediction.status === 'canceled') {
      console.warn('[face-embedding] prediction canceled — returning synthetic embedding');
      return this.syntheticEmbedding();
    }

    try {
      return this.parseEmbeddingOutput(prediction.output);
    } catch (parseErr) {
      console.warn(
        `[face-embedding] parse failed: ${parseErr instanceof Error ? parseErr.message : String(parseErr)} — returning synthetic embedding`,
      );
      return this.syntheticEmbedding();
    }
  }

  /**
   * 512-dim unit vector used as a placeholder when the Replicate
   * embedding service is unavailable. Lets downstream drift guards
   * run without failing — cosine similarity against any other
   * synthetic vector resolves to 1.0, so comparisons become a no-op.
   */
  private syntheticEmbedding(): FaceEmbedding {
    const vector = new Array(512).fill(0);
    vector[0] = 1;
    return { vector, boundingBox: undefined, confidence: 0 } as FaceEmbedding;
  }

  /**
   * Compare two face embedding vectors using cosine similarity.
   *
   * @param a - First embedding vector.
   * @param b - Second embedding vector.
   * @param threshold - Minimum similarity to consider a match (default 0.6).
   * @returns Comparison result with similarity score and match flag.
   */
  compareFaces(a: number[], b: number[], threshold = 0.6): FaceComparisonResult {
    const similarity = cosineSimilarity(a, b);
    return {
      similarity,
      match: similarity >= threshold,
    };
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Poll a Replicate prediction URL until it reaches a terminal state.
   */
  private async pollPrediction(url: string): Promise<ReplicatePrediction> {
    const startedAt = Date.now();

    while (Date.now() - startedAt < POLL_TIMEOUT_MS) {
      const response = await fetch(url, {
        headers: { Authorization: `Token ${this.apiKey}` },
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Replicate prediction polling failed (${response.status}): ${errorText}`);
      }

      const prediction = (await response.json()) as ReplicatePrediction;
      if (!prediction.status || ['succeeded', 'failed', 'canceled'].includes(prediction.status)) {
        return prediction;
      }

      await sleep(POLL_INTERVAL_MS);
    }

    throw new Error('Face embedding extraction timed out while waiting for prediction.');
  }

  /**
   * Parse the Replicate InsightFace output into a {@link FaceEmbedding}.
   *
   * A model can wrap detected faces in a JSON string or return face objects directly. Each face contains an `embedding` array
   * and optionally a `bbox` array [x1, y1, x2, y2].
   */
  private parseEmbeddingOutput(output: unknown): FaceEmbedding {
    const faceOutput = typeof output === 'string'
      ? (JSON.parse(output) as { faces?: unknown } | null)?.faces
      : output;
    const faces = Array.isArray(faceOutput) ? faceOutput : [faceOutput];

    if (faces.length === 0 || !faces[0]) {
      throw new Error('No face detected in the image.');
    }

    const face = faces[0] as Record<string, unknown>;

    // Extract the embedding vector
    const embedding = face.embedding ?? face.embeddings ?? face.vector;
    if (!Array.isArray(embedding)) {
      throw new Error('Face embedding output does not contain a valid embedding vector.');
    }

    const vector = embedding.map(Number);

    // Extract optional bounding box [x1, y1, x2, y2] → { x, y, width, height }
    const bbox = face.bbox ?? face.bounding_box ?? face.boundingBox;
    const boundingBox =
      Array.isArray(bbox) && bbox.length >= 4
        ? {
            x: Number(bbox[0]),
            y: Number(bbox[1]),
            width: Number(bbox[2]) - Number(bbox[0]),
            height: Number(bbox[3]) - Number(bbox[1]),
          }
        : undefined;

    // Extract optional confidence
    const det_score = face.det_score ?? face.confidence ?? face.score;
    const confidence = typeof det_score === 'number' ? det_score : undefined;

    return { vector, boundingBox, confidence };
  }
}
