/** Node transport for the local cross-encoder. Imported by the provider in every runtime. */
import type { Worker } from 'node:worker_threads';
import { importOptional } from '../../../../core/utils/importOptional.js';
import type { RerankerDiagnostics } from '../IRerankerService.js';
import type { LocalCrossEncoderConfig } from './LocalCrossEncoderReranker.js';

/** Delay before another call may start a replacement for a failed worker. @internal */
export const LOCAL_RERANK_BACKOFF_MS = 60_000;

/** Cache settings that can be copied to the worker's Transformers.js module. @internal */
export type LocalRerankCacheSettings = Record<string, string | boolean | undefined>;

/** Serializable options used by the worker and to share it between providers. @internal */
export interface LocalRerankWorkerOptions {
  modelId: string;
  config: LocalCrossEncoderConfig;
  cacheSettings: LocalRerankCacheSettings;
}

/** One request over the worker port. Candidate indices refer to the request's original order. @internal */
export interface LocalRerankWorkerRequest {
  id: number;
  query: string;
  texts: string[];
  topN?: number;
}

/** The worker returns only indices, scores and diagnostics. @internal */
export interface LocalRerankWorkerScores {
  scores: Array<{ index: number; relevanceScore: number }>;
  diagnostics?: RerankerDiagnostics;
}

/** Messages from a worker, with failures described without request text. @internal */
export type LocalRerankWorkerMessage =
  | { kind: 'ready' }
  | { kind: 'load_failed' }
  | { kind: 'result'; id: number; value: LocalRerankWorkerScores }
  | { kind: 'error'; id: number };

/** A failed worker load or exit. @internal */
export class LocalRerankWorkerError extends Error {
  constructor(readonly reason: 'load_failed' | 'worker_exit') {
    super(reason === 'load_failed' ? 'Local cross-encoder worker could not load the model' : 'Local cross-encoder worker exited');
    this.name = 'LocalRerankWorkerError';
  }
}

const timeout = (): DOMException => new DOMException('Local cross-encoder request timed out', 'TimeoutError');

interface Request {
  message: LocalRerankWorkerRequest;
  finish: (error?: unknown, scores?: LocalRerankWorkerScores) => void;
  settled: boolean;
}

const sessions = new Map<string, LocalRerankWorkerClient>();

/** Share a single model load and FIFO between providers with matching options. @internal */
export function acquireLocalRerankWorker(options: LocalRerankWorkerOptions): LocalRerankWorkerClient {
  const key = JSON.stringify(options);
  let session = sessions.get(key);
  if (!session) {
    session = new LocalRerankWorkerClient(options, () => sessions.delete(key));
    sessions.set(key, session);
  }
  session.retain();
  return session;
}

/** Maintains one active request and a bounded FIFO on the caller's thread. @internal */
export class LocalRerankWorkerClient {
  private users = 0;
  private nextId = 0;
  private worker?: Worker;
  private startup?: Promise<Worker>;
  private closing?: Promise<unknown>;
  private failure?: { error: LocalRerankWorkerError; until: number };
  private active?: Request;
  private readonly waiting: Request[] = [];

  constructor(
    private readonly options: LocalRerankWorkerOptions,
    private readonly remove: () => void,
  ) {}

  retain(): void {
    this.users += 1;
  }

  release(): Promise<unknown> | undefined {
    this.users -= 1;
    this.idle();
    return this.closing;
  }

  async ready(): Promise<void> {
    await this.getWorker();
  }

  rerank(
    input: Omit<LocalRerankWorkerRequest, 'id'>,
    bound: number,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<LocalRerankWorkerScores> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.active && this.waiting.length >= bound) return Promise.reject(timeout());

    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const request: Request = {
        message: { ...input, id: this.nextId++ },
        settled: false,
        finish: (error, scores) => {
          if (request.settled) return;
          request.settled = true;
          if (timer) clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          if (scores) resolve(scores);
          else reject(error);
        },
      };
      const cancel = (reason: unknown): void => {
        const index = this.waiting.indexOf(request);
        if (index !== -1) this.waiting.splice(index, 1);
        // An already posted pass still owns its slot until its matching reply arrives.
        request.finish(reason);
      };
      const abort = (): void => cancel(signal?.reason);
      signal?.addEventListener('abort', abort, { once: true });
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => cancel(timeout()), Math.max(1, Math.min(timeoutMs, 2_147_483_647)));
      }
      this.waiting.push(request);
      this.dispatch();
    });
  }

  private dispatch(): void {
    if (this.active) return;
    const request = this.waiting.shift();
    if (!request) {
      this.idle();
      return;
    }
    this.active = request;
    void this.getWorker().then((worker) => {
      if (this.active !== request) return;
      if (request.settled) {
        this.complete();
        return;
      }
      worker.ref();
      try {
        worker.postMessage(request.message);
      } catch {
        request.finish(new Error('Local cross-encoder could not send the request to its worker'));
        this.complete();
        return;
      }
      // The worker owns the text after it is posted. Keep only the request id here.
      request.message.query = '';
      request.message.texts = [];
    }).catch((error: unknown) => {
      if (this.active !== request) return;
      request.finish(error);
      this.complete();
    });
  }

  private complete(): void {
    this.active = undefined;
    this.dispatch();
  }

  private getWorker(): Promise<Worker> {
    if (this.failure && Date.now() < this.failure.until) return Promise.reject(this.failure.error);
    if (this.startup) return this.startup;
    this.failure = undefined;
    const startup = this.startWorker().catch((error: unknown) => {
      const failure = error instanceof LocalRerankWorkerError ? error : new LocalRerankWorkerError('load_failed');
      if (this.startup === startup) this.fail(failure);
      throw failure;
    });
    this.startup = startup;
    return startup;
  }

  private async startWorker(): Promise<Worker> {
    await this.closing;
    const { Worker } = await importOptional<typeof import('node:worker_threads')>('node:worker_threads');
    // TypeScript emits this sibling entry into dist and the package ships all of dist.
    // Source consumers in the test suite also use that built entry.
    const entry = new URL(import.meta.url).pathname.endsWith('.ts')
      ? '../../../../../dist/cognition/rag/reranking/providers/localRerankWorker.js'
      : './localRerankWorker.js';
    const worker = new Worker(new URL(entry, import.meta.url), { workerData: this.options, execArgv: [] });
    this.worker = worker;
    return new Promise((resolve, reject) => {
      let ready = false;
      const died = (): void => {
        if (this.worker !== worker) return;
        const error = new LocalRerankWorkerError(ready ? 'worker_exit' : 'load_failed');
        if (ready) this.fail(error);
        else reject(error);
      };
      worker.on('error', died);
      worker.on('messageerror', died);
      worker.on('exit', died);
      worker.on('message', (message: LocalRerankWorkerMessage) => {
        if (this.worker !== worker) return;
        if (message.kind === 'ready') {
          ready = true;
          resolve(worker);
          if (!this.active) this.idle();
          return;
        }
        if (message.kind === 'load_failed') {
          reject(new LocalRerankWorkerError('load_failed'));
          return;
        }
        const request = this.active;
        if (!request || request.message.id !== message.id) return;
        if (message.kind === 'result') request.finish(undefined, message.value);
        else request.finish(new Error('Local cross-encoder scoring failed'));
        this.complete();
      });
    });
  }

  private fail(error: LocalRerankWorkerError): void {
    this.failure = { error, until: Date.now() + LOCAL_RERANK_BACKOFF_MS };
    this.active?.finish(error);
    this.active = undefined;
    for (const request of this.waiting.splice(0)) request.finish(error);
    this.close();
  }

  private idle(): void {
    if (this.active) return;
    this.worker?.unref();
    if (this.users === 0) this.close();
  }

  private close(): void {
    // Pending startup must settle before disposing its thread.
    if (!this.worker && this.startup && !this.failure) return;
    const worker = this.worker;
    this.worker = undefined;
    this.startup = undefined;
    if (worker && worker.threadId !== -1) {
      const exited = new Promise<void>((resolve) => {
        worker.once('exit', () => resolve());
        worker.ref();
        // Let ONNX and other native dependencies release resources before the worker exits.
        worker.postMessage('dispose');
      });
      const closing = exited.catch(() => worker.terminate()).catch(() => undefined).then(() => {
        if (this.closing !== closing) return;
        this.closing = undefined;
        if (this.users === 0 && !this.startup) this.remove();
      });
      this.closing = closing;
    } else if (this.users === 0 && !this.closing) {
      this.remove();
    }
  }
}
