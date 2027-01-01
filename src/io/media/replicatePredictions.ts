/** Replicate prediction requests and polling. @internal */
import { pollJob, RequestLimitError, withLimit } from '../../core/providers/jobPoll.js';
import { timeLimitMs } from '../../core/utils/timeLimit.js';

/** Replicate's API root. */
export const REPLICATE_API_URL = 'https://api.replicate.com/v1';

/** A bare 64-character version id. */
export const REPLICATE_VERSION_ID = /^[0-9a-f]{64}$/;

/** A prediction as returned by the create or poll endpoint. */
export interface ReplicatePrediction {
  id?: string;
  status?: string;
  version?: string;
  output?: unknown;
  error?: string;
  metrics?: Record<string, unknown>;
  urls?: { get?: string };
}

/** A final status or a missing status ends polling. The provider decides which outcomes it accepts. */
export function replicateHasEnded(prediction: ReplicatePrediction): boolean {
  return !prediction.status || ['succeeded', 'failed', 'canceled'].includes(prediction.status);
}

/** How a model is named in a request and in the returned result. */
export interface ReplicateRoute {
  path: string;
  version?: string;
  reportedModel: string;
}

/** Send explicit or pinned versions to the predictions endpoint and other names to the model endpoint. */
export function replicateRoute(
  model: string,
  known?: { versions?: Readonly<Record<string, string>>; aliases?: Readonly<Record<string, string>> },
): ReplicateRoute {
  if (REPLICATE_VERSION_ID.test(model) || model.includes(':')) {
    return { path: '/predictions', version: model, reportedModel: model };
  }
  const name = known?.aliases?.[model] ?? model;
  const pinned = known?.versions?.[name];
  if (pinned) {
    return { path: '/predictions', version: `${name}:${pinned}`, reportedModel: name };
  }
  return { path: `/models/${name}/predictions`, reportedModel: name };
}

/** Each provider supplies its own errors for a refusal or an expired limit. */
export interface ReplicateErrors {
  create: (status: number, body: string) => Error;
  poll: (status: number, body: string) => Error;
  timeout: (ms: number) => Error;
}

interface ReplicateCall {
  apiKey: string;
  /** Authorization scheme. Defaults to Token. */
  scheme?: 'Token' | 'Bearer';
  timeoutMs: number;
  errors: ReplicateErrors;
  signal?: AbortSignal;
}

/** A single prediction submission on the route chosen by the provider. */
export interface ReplicateCreate extends ReplicateCall {
  baseURL: string;
  path: string;
  body: Record<string, unknown>;
  /** Omit this to send no Prefer header. */
  waitSeconds?: number;
}

/** How to wait for a prediction with the same key that created it. */
export interface ReplicatePoll extends ReplicateCall {
  pollIntervalMs: number;
  /** Wait one interval before the first poll. */
  pauseBeforeFirstPoll?: boolean;
  /** Use the latest answer's URL and stop when it supplies none. Otherwise keep polling the original URL. */
  followUrl?: boolean;
}

/** Creates a prediction once. The answer has the requested wait plus at least five minutes to begin, and its body as long again. */
export async function createReplicatePrediction(request: ReplicateCreate): Promise<ReplicatePrediction> {
  const { waitSeconds, timeoutMs, signal, errors } = request;
  const limitMs = (waitSeconds ?? 0) * 1000 + Math.max(timeLimitMs(timeoutMs, 0), 300_000);
  try {
    return await withLimit<ReplicatePrediction>(limitMs, signal, async (limit, answered) => {
      const response = await fetch(`${request.baseURL}${request.path}`, {
        method: 'POST',
        headers: {
          Authorization: `${request.scheme ?? 'Token'} ${request.apiKey}`,
          'Content-Type': 'application/json',
          ...(waitSeconds === undefined ? {} : { Prefer: `wait=${waitSeconds}` }),
        },
        body: JSON.stringify(request.body),
        signal: limit,
      });
      answered();
      if (!response.ok) return errors.create(response.status, await response.text().catch(() => ''));
      return (await response.json()) as ReplicatePrediction;
    });
  } catch (error) {
    throw error instanceof RequestLimitError ? errors.timeout(error.limitMs) : error;
  }
}

/** Polls a prediction's read URL until it ends. */
export async function pollReplicatePrediction(url: string, options: ReplicatePoll): Promise<ReplicatePrediction> {
  const { pollIntervalMs, timeoutMs, signal, errors } = options;
  let next = url;
  return pollJob<ReplicatePrediction>({
    send: (limit) => fetch(next, {
      headers: { Authorization: `${options.scheme ?? 'Token'} ${options.apiKey}` },
      signal: limit,
    }),
    ended: (prediction) => {
      if (options.followUrl) {
        if (!prediction.urls?.get) return true;
        next = prediction.urls.get;
      }
      return replicateHasEnded(prediction);
    },
    refused: errors.poll,
    timedOut: () => errors.timeout(timeoutMs),
    pollIntervalMs,
    pauseFirst: options.pauseBeforeFirstPoll,
    timeoutMs,
    signal,
  });
}

/** Creates a prediction and polls while it is running and has a URL to read. */
export async function runReplicatePrediction(request: ReplicateCreate & ReplicatePoll): Promise<ReplicatePrediction> {
  const prediction = await createReplicatePrediction(request);
  if (replicateHasEnded(prediction) || !prediction.urls?.get) return prediction;
  return pollReplicatePrediction(prediction.urls.get, request);
}
