/** Fal queue submission, polling and result retrieval. @internal */
import { pollJob, pollOnSameKey, RequestLimitError, withLimit } from '../../core/providers/jobPoll.js';
import { timeLimitMs } from '../../core/utils/timeLimit.js';
import { trimEnd } from '../../core/utils/trimCharacters.js';

/** The fields a provider uses to describe a failed queue request. */
export interface FalQueueFailure {
  requestId: string;
  /** FAILED, or COMPLETED when the status carries an error. */
  status: string;
  error?: string;
  errorType?: string;
  /** Up to 500 characters from the result of a FAILED request. */
  detail?: string;
}

/** One request to the queue, including the key used throughout the job. */
export interface FalQueueJob {
  /** Every request goes to this origin. */
  baseURL: string;
  model: string;
  body: Record<string, unknown>;
  apiKey: string;
  kind: 'image' | 'video' | 'audio';
  pollIntervalMs: number;
  /** No poll starts after this time, counted from the first one. */
  timeoutMs: number;
  signal?: AbortSignal;
  failureMessage: (failure: FalQueueFailure) => string;
  /** Read the result URL once for the text of a FAILED request. */
  readFailureDetail?: boolean;
}

interface Submission {
  request_id: string;
  status_url?: string | null;
  response_url?: string | null;
}

interface QueueStatus {
  status: string;
  error?: unknown;
  error_type?: string;
}

/** Keep a returned path and query on the configured gateway when the origins differ. */
function onBaseURL(baseURL: string, url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const target = new URL(url);
    if (target.origin === new URL(baseURL).origin) return url;
    return `${trimEnd(baseURL, '/')}${target.pathname}${target.search}`;
  } catch {
    return undefined;
  }
}

/** Submits a job, polls its status and reads the result with the same key. */
export async function runFalQueueJob<T>(job: FalQueueJob): Promise<{ requestId: string; result: T }> {
  const { baseURL, model, kind, pollIntervalMs, timeoutMs, signal } = job;
  const tag = kind === 'audio' ? 'audio ' : '';
  const headers = { Authorization: `Key ${job.apiKey}` };
  // A slow submission or result can belong to a job the caller has already paid for.
  const limitMs = Math.max(timeLimitMs(timeoutMs, 0), 300_000);
  let submission: Submission;
  try {
    submission = await withLimit<Submission>(limitMs, signal, async (limit, answered) => {
      const response = await fetch(`${baseURL}/${model}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(job.body),
        signal: limit,
      });
      answered();
      if (!response.ok) {
        return new Error(`Fal.ai ${kind} generation submission failed (${response.status}): ${await response.text().catch(() => '')}`);
      }
      return (await response.json()) as Submission;
    });
  } catch (error) {
    if (error instanceof RequestLimitError) {
      throw new Error(`Fal.ai ${kind} generation submission timed out after ${limitMs}ms.`);
    }
    throw error;
  }
  const requestId = submission.request_id;
  if (!requestId) throw new Error(`Fal.ai ${tag}submission response missing request_id.`);

  // Prefer the queue's URLs. Rebuilding them from a full endpoint such as fal-ai/flux/dev
  // can give a 405 because the request paths use only the owner and app.
  const app = model.split('/').slice(0, 2).join('/');
  const requestBase = `${baseURL}/${app}/requests/${requestId}`;
  const statusUrl = onBaseURL(baseURL, submission.status_url) ?? `${requestBase}/status`;
  const responseUrl = onBaseURL(baseURL, submission.response_url) ?? requestBase;
  const state = await pollJob<QueueStatus>({
    send: (limit) => fetch(statusUrl, { headers, signal: limit }),
    ended: ({ status }) => status === 'COMPLETED' || status === 'FAILED',
    refused: (status, text) => new Error(`Fal.ai ${tag}status polling failed (${status}): ${text}`),
    timedOut: () => new Error(`Fal.ai ${kind} generation timed out after ${timeoutMs}ms for request ${requestId}.`),
    pollIntervalMs,
    timeoutMs,
    signal,
  });

  if (state.status === 'FAILED' || state.error) {
    let detail: string | undefined;
    if (job.readFailureDetail && state.status === 'FAILED') {
      try {
        detail = await withLimit<string>(60_000, signal, async (limit) => {
          const response = await fetch(responseUrl, { headers, signal: limit });
          return (await response.text()).slice(0, 500);
        });
      } catch {
        // The provider still has the queue's own error to report.
        signal?.throwIfAborted();
      }
    }
    throw new Error(job.failureMessage({
      requestId,
      status: state.status,
      error: state.error == null ? undefined : typeof state.error === 'string' ? state.error : JSON.stringify(state.error),
      errorType: state.error_type,
      detail,
    }));
  }

  try {
    const result = await withLimit<T>(limitMs, signal, async (limit, answered) => {
      const response = await pollOnSameKey(
        () => fetch(responseUrl, { headers, signal: limit }),
        { deadline: Date.now() + limitMs, pauseMs: pollIntervalMs, signal: limit },
      );
      answered();
      if (!response.ok) {
        return new Error(`Fal.ai ${tag}result fetch failed (${response.status}): ${await response.text().catch(() => '')}`);
      }
      return (await response.json()) as T;
    });
    return { requestId, result };
  } catch (error) {
    if (error instanceof RequestLimitError) {
      throw new Error(`Fal.ai ${tag}result fetch timed out after ${limitMs}ms for request ${requestId}.`);
    }
    throw error;
  }
}
