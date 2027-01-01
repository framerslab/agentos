/** Node transport for the local cross-encoder. Imported by the provider in every runtime. */
import type { ChildProcess } from 'node:child_process';
import type { Socket } from 'node:net';
import { createLogger } from '../../../../core/logging/loggerFactory.js';
import { importOptional } from '../../../../core/utils/importOptional.js';
import type { RerankerDiagnostics } from '../IRerankerService.js';
import type { LocalCrossEncoderConfig } from './LocalCrossEncoderReranker.js';

/** Maximum delay before another call may start a replacement for a failed worker. @internal */
export const LOCAL_RERANK_BACKOFF_MS = 60_000;
/** Default per-slot worker startup / model initialization deadline (ms). @internal */
export const LOCAL_RERANK_STARTUP_TIMEOUT_MS = 60_000;
/** Minimum hard kill timeout after a caller abandons an in-flight worker request. @internal */
export const LOCAL_RERANK_MIN_WEDGED_KILL_MS = 5_000;
const WORKER_SHUTDOWN_GRACE_MS = 1_000;
const WORKER_IDLE_GRACE_MS = 1_000;
const BASE_SLOT_RESPAWN_DELAY_MS = 1_000;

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
  maxSequenceLength?: number;
  batchSize?: number;
  pieceMaxChars?: number;
  maxQueryTokens?: number;
}

/** The worker returns only indices, scores and diagnostics. @internal */
export interface LocalRerankWorkerScores {
  scores: Array<{ index: number; relevanceScore: number }>;
  diagnostics?: RerankerDiagnostics;
  /** Elapsed scoring time measured inside the child worker (ms), used to compute `ipcMs`. */
  workerElapsedMs?: number;
}

/** Messages from a worker, with failures described without request text. @internal */
export type LocalRerankWorkerMessage =
  | { kind: 'ready' }
  | { kind: 'load_failed' }
  | { kind: 'result'; id: number; value: LocalRerankWorkerScores }
  | { kind: 'error'; id: number };

/** An unavailable worker, a failed model load or an unexpected worker exit. @internal */
export class LocalRerankWorkerError extends Error {
  constructor(readonly reason: 'worker_unavailable' | 'load_failed' | 'worker_exit') {
    super({
      worker_unavailable: 'Local cross-encoder worker could not start',
      load_failed: 'Local cross-encoder worker could not load the model',
      worker_exit: 'Local cross-encoder worker exited',
    }[reason]);
    this.name = 'LocalRerankWorkerError';
  }
}

const queueFullErrors = new WeakSet<object>();

/** A deadline or queue overflow on the local inference path. @internal */
export function localRerankTimeout(reason: 'timeout' | 'queue_full' = 'timeout'): DOMException {
  const error = new DOMException(
    reason === 'queue_full' ? 'Local cross-encoder worker queue is full' : 'Local cross-encoder request timed out',
    'TimeoutError',
  );
  if (reason === 'queue_full') queueFullErrors.add(error);
  return error;
}

/** Whether `error` is a queue-full admission rejection from the shared local reranker worker. @internal */
export function isLocalRerankQueueFullError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && queueFullErrors.has(error);
}

interface QueuedRequest {
  message: LocalRerankWorkerRequest;
  enqueuedAt: number;
  timeoutMs?: number;
  finish: (error?: unknown, scores?: LocalRerankWorkerScores) => void;
  settled: boolean;
  surviveBackoff?: boolean;
  onAbandoned?: () => void;
}

interface ActiveSlotRequest {
  request: QueuedRequest;
  dispatchedAt: number;
}

interface WorkerSlot {
  readonly index: number;
  worker?: ChildProcess;
  startup?: Promise<ChildProcess>;
  cancelStartup?: (error: LocalRerankWorkerError) => void;
  warm: boolean;
  active?: ActiveSlotRequest;
  wedgedTimer?: ReturnType<typeof setTimeout>;
  failures: number;
  backoffUntil: number;
  lastError?: LocalRerankWorkerError;
}

const roundMs = (ms: number): number => Math.max(0, Math.round(ms * 100) / 100);

const sessions = new Map<string, LocalRerankWorkerClient>();

/** Share a model pool and bounded FIFO between providers with matching canonical options. @internal */
export function acquireLocalRerankWorker(options: LocalRerankWorkerOptions): LocalRerankWorkerClient {
  const key = JSON.stringify(options);
  let session = sessions.get(key);
  if (!session) {
    const created = new LocalRerankWorkerClient(options, () => {
      if (sessions.get(key) === created) sessions.delete(key);
    });
    sessions.set(key, created);
    session = created;
  }
  session.retain();
  return session;
}

/** Maintains a bounded FIFO queue and 1..N forked worker slots on the caller's thread. @internal */
export class LocalRerankWorkerClient {
  private readonly poolSize: number;
  private readonly startupTimeoutMs: number;
  private readonly slots: WorkerSlot[];
  private users = 0;
  private nextId = 0;
  private entryPromise?: Promise<URL>;
  private closing?: Promise<unknown>;
  private closeEpoch = 0;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private backoffTimer?: ReturnType<typeof setTimeout>;
  private failure?: { error: LocalRerankWorkerError; until: number };
  private readonly waiting: QueuedRequest[] = [];

  constructor(
    private readonly options: LocalRerankWorkerOptions,
    private readonly remove: () => void,
  ) {
    const rawPool = options.config.workerPoolSize;
    this.poolSize =
      typeof rawPool === 'number' && Number.isFinite(rawPool) && rawPool >= 1
        ? Math.min(32, Math.floor(rawPool))
        : 1;
    const rawStartupTimeout = options.config.startupTimeoutMs;
    this.startupTimeoutMs =
      typeof rawStartupTimeout === 'number' &&
      Number.isFinite(rawStartupTimeout) &&
      rawStartupTimeout >= 1
        ? Math.min(2_147_483_647, Math.floor(rawStartupTimeout))
        : LOCAL_RERANK_STARTUP_TIMEOUT_MS;
    this.slots = Array.from({ length: this.poolSize }, (_, index) => ({
      index,
      warm: false,
      failures: 0,
      backoffUntil: 0,
    }));
  }

  retain(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    this.users += 1;
  }

  release(): Promise<unknown> | undefined {
    this.users -= 1;
    this.checkIdle();
    return this.closing;
  }

  /** Resolves as soon as at least one worker in the pool is warm. */
  async ready(): Promise<void> {
    if (this.failure && Date.now() < this.failure.until && !this.hasAnyWarmSlot()) {
      throw this.failure.error;
    }
    const now = Date.now();
    const alreadyWarm = this.hasAnyWarmSlot();
    const startups: Array<Promise<ChildProcess>> = [];
    for (const slot of this.slots) {
      if (slot.warm && slot.worker) continue;
      if (slot.startup) {
        if (this.users > 0) {
          slot.worker?.ref?.();
          slot.worker?.channel?.ref?.();
        }
        startups.push(slot.startup);
      } else if (now >= slot.backoffUntil) {
        const p = this.ensureSlotStarted(slot);
        // Prevent unhandled rejections on secondary slot startups when ready() resolves on the first worker.
        p.catch(() => undefined);
        startups.push(p);
      }
    }
    if (alreadyWarm) return;
    if (startups.length === 0) {
      throw (
        this.failure?.error ??
        this.earliestBackoffError() ??
        new LocalRerankWorkerError('load_failed')
      );
    }
    await new Promise<void>((resolve, reject) => {
      let remaining = startups.length;
      let firstError: unknown;
      for (const p of startups) {
        p.then(
          () => resolve(),
          (err: unknown) => {
            firstError ??= err;
            remaining -= 1;
            if (remaining === 0) reject(firstError);
          },
        );
      }
    });
  }

  /** Resolves once all worker slots in the pool have settled their startup. */
  async allReady(): Promise<void> {
    if (this.failure && Date.now() < this.failure.until && !this.hasAnyWarmSlot()) {
      throw this.failure.error;
    }
    const now = Date.now();
    const startups: Array<Promise<ChildProcess>> = [];
    for (const slot of this.slots) {
      if (slot.warm && slot.worker) continue;
      if (slot.startup) {
        if (this.users > 0) {
          slot.worker?.ref?.();
          slot.worker?.channel?.ref?.();
        }
        startups.push(slot.startup);
      } else if (now >= slot.backoffUntil) {
        const p = this.ensureSlotStarted(slot);
        p.catch(() => undefined);
        startups.push(p);
      }
    }
    if (startups.length === 0) {
      if (!this.hasAnyWarmSlot()) {
        throw (
          this.failure?.error ??
          this.earliestBackoffError() ??
          new LocalRerankWorkerError('load_failed')
        );
      }
      return;
    }
    const results = await Promise.allSettled(startups);
    if (!this.hasAnyWarmSlot()) {
      const rejected = results.find(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      throw (
        (rejected?.reason instanceof LocalRerankWorkerError ? rejected.reason : undefined) ??
        this.failure?.error ??
        new LocalRerankWorkerError('load_failed')
      );
    }
  }

  rerank(
    input: Omit<LocalRerankWorkerRequest, 'id'>,
    bound: number,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<LocalRerankWorkerScores> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (timeoutMs !== undefined && timeoutMs <= 0) return Promise.reject(localRerankTimeout());

    // Prune any already-settled entries before checking admission capacity.
    while (this.waiting.length > 0 && this.waiting[0].settled) {
      this.waiting.shift();
    }
    if (this.activeSlotCount() + this.waiting.length >= this.poolSize + bound) {
      return Promise.reject(localRerankTimeout('queue_full'));
    }

    const enqueuedAt = performance.now();
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const request: QueuedRequest = {
        message: { ...input, id: this.nextId++ },
        enqueuedAt,
        timeoutMs,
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
        const wasWaiting = index !== -1;
        if (wasWaiting) this.waiting.splice(index, 1);
        // An already posted pass still owns its slot until its matching reply arrives or the wedged timer fires.
        request.finish(reason);
        request.onAbandoned?.();
        if (wasWaiting) {
          if (this.users > 0 || this.waiting.length > 0) {
            this.dispatch();
          } else {
            if (this.backoffTimer) {
              clearTimeout(this.backoffTimer);
              this.backoffTimer = undefined;
            }
            this.checkIdle();
          }
        }
      };
      const abort = (): void => cancel(signal?.reason);
      signal?.addEventListener('abort', abort, { once: true });
      if (timeoutMs !== undefined) {
        timer = setTimeout(
          () => cancel(localRerankTimeout()),
          Math.max(1, Math.min(timeoutMs, 2_147_483_647)),
        );
      }
      this.waiting.push(request);
      this.dispatch();
    });
  }

  private hasAnyWarmSlot(): boolean {
    return this.slots.some((s) => s.warm && Boolean(s.worker));
  }

  private hasAnyStartingSlot(): boolean {
    return this.slots.some((s) => Boolean(s.startup));
  }

  private activeSlotCount(): number {
    let count = 0;
    for (const s of this.slots) {
      if (s.active) count += 1;
    }
    return count;
  }

  private hasUnsettledActiveSlot(): boolean {
    return this.slots.some((s) => Boolean(s.active && !s.active.request.settled));
  }

  private earliestBackoffError(): LocalRerankWorkerError | undefined {
    let chosen: WorkerSlot | undefined;
    for (const s of this.slots) {
      if (s.lastError && (!chosen || s.backoffUntil < chosen.backoffUntil)) {
        chosen = s;
      }
    }
    return chosen?.lastError;
  }

  private unrefSlot(slot: WorkerSlot): void {
    if (slot.active && !slot.active.request.settled) return;
    slot.worker?.unref();
    slot.worker?.channel?.unref();
    (slot.worker?.stderr as Socket | null)?.unref?.();
  }

  private terminateWorkerProcess(
    worker: ChildProcess | undefined,
    keepLoopAlive = false,
  ): Promise<void> {
    if (!worker?.pid || worker.exitCode !== null || worker.signalCode !== null) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let finished = false;
      const done = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(grace);
        resolve();
      };
      const grace = setTimeout(() => {
        try {
          worker.kill('SIGKILL');
        } catch {
          // Already exited.
        }
        done();
      }, WORKER_SHUTDOWN_GRACE_MS);
      if (!keepLoopAlive) {
        grace.unref?.();
      }
      worker.once('exit', done);
      if (worker.exitCode !== null || worker.signalCode !== null) {
        done();
        return;
      }
      if (keepLoopAlive) {
        worker.ref?.();
        worker.channel?.ref?.();
      }
      if (worker.connected) {
        worker.send('dispose', (error) => {
          if (error) {
            try {
              worker.kill();
            } catch {
              // Already exited.
            }
          }
        });
      } else {
        try {
          worker.kill('SIGKILL');
        } catch {
          // Already exited.
        }
      }
      if (!keepLoopAlive) {
        worker.unref?.();
        worker.channel?.unref?.();
        (worker.stderr as Socket | null)?.unref?.();
      }
    });
  }

  private clearSlotWedgedTimer(slot: WorkerSlot): void {
    if (slot.wedgedTimer) {
      clearTimeout(slot.wedgedTimer);
      slot.wedgedTimer = undefined;
    }
  }

  private armWedgedSlotKillTimer(slot: WorkerSlot, timeoutMs: number | undefined): void {
    if (slot.wedgedTimer || !slot.active || !slot.worker) return;
    const hardKillMs = Math.max(
      LOCAL_RERANK_MIN_WEDGED_KILL_MS,
      Math.floor((timeoutMs ?? 1_500) * 3),
    );
    const stuckWorker = slot.worker;
    slot.wedgedTimer = setTimeout(() => {
      slot.wedgedTimer = undefined;
      if (slot.worker !== stuckWorker) return;
      this.evictWedgedSlot(slot, stuckWorker);
    }, Math.min(hardKillMs, 2_147_483_647));
    slot.wedgedTimer.unref?.();
  }

  private evictWedgedSlot(slot: WorkerSlot, stuckWorker: ChildProcess): void {
    this.clearSlotWedgedTimer(slot);
    slot.worker = undefined;
    slot.startup = undefined;
    slot.warm = false;
    const abandoned = slot.active?.request;
    slot.active = undefined;
    abandoned?.finish(localRerankTimeout());
    let hasQueuedBystander = false;
    for (const req of this.waiting) {
      if (!req.settled) {
        req.surviveBackoff = true;
        hasQueuedBystander = true;
      }
    }
    const delayMs =
      hasQueuedBystander || this.poolSize > 1
        ? Math.min(
            LOCAL_RERANK_BACKOFF_MS,
            BASE_SLOT_RESPAWN_DELAY_MS * Math.pow(2, slot.failures),
          )
        : LOCAL_RERANK_BACKOFF_MS;
    slot.failures += 1;
    slot.backoffUntil = Date.now() + delayMs;
    slot.lastError = new LocalRerankWorkerError('worker_exit');
    try {
      stuckWorker.kill('SIGKILL');
    } catch {
      // Child already exited.
    }
    if (this.users > 0 || this.waiting.length > 0) {
      this.dispatch();
    } else {
      this.checkIdle();
    }
  }

  private sendToSlot(slot: WorkerSlot, request: QueuedRequest): void {
    const worker = slot.worker;
    if (!worker || !slot.warm) {
      this.waiting.unshift(request);
      return;
    }
    const dispatchedAt = performance.now();
    slot.active = { request, dispatchedAt };
    request.onAbandoned = () => {
      if (slot.active?.request === request) {
        this.armWedgedSlotKillTimer(slot, request.timeoutMs);
      }
    };
    worker.ref();
    worker.channel?.ref();
    worker.send(request.message, (error) => {
      if (error && slot.worker === worker) {
        this.handleWarmSlotExit(slot, worker);
      }
    });
    // The worker owns the text after it is posted. Keep only the request id here.
    request.message.query = '';
    request.message.texts = [];
  }

  private dispatch(): void {
    if (this.users === 0 && this.waiting.length === 0) {
      this.checkIdle();
      return;
    }

    while (this.waiting.length > 0 && this.waiting[0].settled) {
      this.waiting.shift();
    }

    if (this.waiting.length === 0) {
      if (this.backoffTimer) {
        clearTimeout(this.backoffTimer);
        this.backoffTimer = undefined;
      }
      this.checkIdle();
      return;
    }

    const now = Date.now();
    if (
      this.failure &&
      now < this.failure.until &&
      !this.hasAnyWarmSlot() &&
      !this.hasAnyStartingSlot()
    ) {
      const err = this.failure.error;
      for (const req of this.waiting.splice(0)) req.finish(err);
      this.checkIdle();
      return;
    }

    // Dispatch ONLY to already warm, idle slots — never strand a request behind a cold slot!
    while (this.waiting.length > 0) {
      const head = this.waiting[0];
      if (head.settled) {
        this.waiting.shift();
        continue;
      }
      const idleWarmSlot = this.slots.find((s) => s.warm && Boolean(s.worker) && !s.active);
      if (!idleWarmSlot) break;
      this.waiting.shift();
      this.sendToSlot(idleWarmSlot, head);
    }

    if (this.waiting.length === 0) {
      if (this.backoffTimer) {
        clearTimeout(this.backoffTimer);
        this.backoffTimer = undefined;
      }
      return;
    }

    // Requests remain queued: start eligible cold/crashed slots on demand (up to remaining queue demand).
    const checkNow = Date.now();
    let startingCount = 0;
    for (const s of this.slots) {
      if (s.startup) startingCount += 1;
    }
    let earliestRetryAt = Number.POSITIVE_INFINITY;
    for (const slot of this.slots) {
      if (slot.worker || slot.startup) continue;
      if (checkNow >= slot.backoffUntil) {
        if (startingCount < this.waiting.length) {
          startingCount += 1;
          void this.ensureSlotStarted(slot).catch(() => undefined);
        }
      } else if (slot.backoffUntil < earliestRetryAt) {
        earliestRetryAt = slot.backoffUntil;
      }
    }

    // If zero slots are warm and zero slots are starting, decide per request: preserve only
    // bystander requests that were already queued when an unrelated pass crashed (`surviveBackoff`),
    // subject to each caller's own deadline, and fail fast on new requests arriving during crash backoff.
    if (!this.hasAnyWarmSlot() && !this.hasAnyStartingSlot()) {
      const err =
        this.failure?.error ??
        this.earliestBackoffError() ??
        new LocalRerankWorkerError('worker_exit');
      if (!Number.isFinite(earliestRetryAt)) {
        for (const req of this.waiting.splice(0)) req.finish(err);
        this.checkIdle();
        return;
      }
      const survivors: QueuedRequest[] = [];
      for (const req of this.waiting.splice(0)) {
        if (!req.settled && req.surviveBackoff) {
          survivors.push(req);
        } else {
          req.finish(err);
        }
      }
      this.waiting.push(...survivors);
      if (this.waiting.length === 0) {
        if (this.backoffTimer) {
          clearTimeout(this.backoffTimer);
          this.backoffTimer = undefined;
        }
        this.checkIdle();
        return;
      }
    }

    // Schedule a wakeup when the earliest recovering slot's backoff expires.
    // Keep the timer referenced while surviving requests remain queued so standalone
    // scripts without `timeoutMs` stay alive until worker recovery settles them.
    if (Number.isFinite(earliestRetryAt) && this.waiting.length > 0 && !this.backoffTimer) {
      const waitMs = Math.max(1, earliestRetryAt - checkNow);
      this.backoffTimer = setTimeout(() => {
        this.backoffTimer = undefined;
        this.dispatch();
      }, waitMs);
    }
  }

  private completeSlotPass(slot: WorkerSlot): void {
    this.clearSlotWedgedTimer(slot);
    if (slot.active) {
      slot.active.request.onAbandoned = undefined;
    }
    slot.active = undefined;
    this.dispatch();
    if (!slot.active) {
      this.unrefSlot(slot);
      this.checkIdle();
    }
  }

  private ensureSlotStarted(slot: WorkerSlot): Promise<ChildProcess> {
    if (this.failure && Date.now() < this.failure.until && !this.hasAnyWarmSlot()) {
      return Promise.reject(this.failure.error);
    }
    if (slot.startup) return slot.startup;
    if (slot.warm && slot.worker) return Promise.resolve(slot.worker);

    this.failure = undefined;
    const epoch = this.closeEpoch;
    const startup = this.startSlotWorker(slot, epoch)
      .then((worker) => {
        if (slot.startup === startup) {
          slot.startup = undefined;
        }
        return worker;
      })
      .catch((error: unknown) => {
        if (slot.startup === startup) {
          slot.startup = undefined;
        }
        const failure =
          error instanceof LocalRerankWorkerError
            ? error
            : new LocalRerankWorkerError('load_failed');

        // If `close()` explicitly shut down the pool while this slot was starting, settle
        // awaiting callers without poisoning future startups with backoff.
        if (this.closeEpoch !== epoch) {
          throw failure;
        }

        if (!this.hasAnyWarmSlot() && !this.hasAnyStartingSlot()) {
          this.failPool(failure);
        } else {
          const delayMs = Math.min(
            LOCAL_RERANK_BACKOFF_MS,
            BASE_SLOT_RESPAWN_DELAY_MS * Math.pow(2, slot.failures),
          );
          slot.failures += 1;
          slot.backoffUntil = Date.now() + delayMs;
          slot.lastError = failure;
          if (this.users > 0 || this.waiting.length > 0) {
            this.dispatch();
          }
        }
        throw failure;
      });
    slot.startup = startup;
    return startup;
  }

  private getWorkerEntry(): Promise<URL> {
    if (this.entryPromise) return this.entryPromise;
    const promise = (async () => {
      const url = new URL(import.meta.url);
      const entry = new URL(
        url.pathname.endsWith('.ts')
          ? '../../../../../dist/cognition/rag/reranking/providers/localRerankWorker.js'
          : './localRerankWorker.js',
        url,
      );
      const { stat } = await importOptional<typeof import('node:fs/promises')>('node:fs/promises');
      if (entry.protocol !== 'file:' || !(await stat(entry)).isFile()) {
        throw new LocalRerankWorkerError('worker_unavailable');
      }
      return entry;
    })().catch((err) => {
      if (this.entryPromise === promise) {
        this.entryPromise = undefined;
      }
      throw err instanceof LocalRerankWorkerError
        ? err
        : new LocalRerankWorkerError('worker_unavailable');
    });
    this.entryPromise = promise;
    return promise;
  }

  private async startSlotWorker(slot: WorkerSlot, epoch: number): Promise<ChildProcess> {
    await this.closing;
    if (this.closeEpoch !== epoch) {
      throw new LocalRerankWorkerError('worker_exit');
    }
    if (this.failure && Date.now() < this.failure.until && !this.hasAnyWarmSlot()) {
      throw this.failure.error;
    }

    let worker: ChildProcess;
    try {
      const entry = await this.getWorkerEntry();
      if (this.closeEpoch !== epoch) {
        throw new LocalRerankWorkerError('worker_exit');
      }
      if (this.failure && Date.now() < this.failure.until && !this.hasAnyWarmSlot()) {
        throw this.failure.error;
      }
      const { fork } = await importOptional<typeof import('node:child_process')>(
        'node:child_process',
      );
      if (this.closeEpoch !== epoch) {
        throw new LocalRerankWorkerError('worker_exit');
      }
      // A separate process isolates native libraries already loaded by the host.
      worker = fork(entry, [], {
        execArgv: [],
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
    } catch (err) {
      const unavailable =
        err instanceof LocalRerankWorkerError
          ? err
          : new LocalRerankWorkerError('worker_unavailable');
      throw unavailable;
    }

    slot.worker = worker;
    return new Promise((resolve, reject) => {
      let ready = false;
      let settledStartup = false;
      let diagnostic: string | undefined;
      let stderrTail = '';
      let startupTimer: ReturnType<typeof setTimeout> | undefined;

      const clearStartupDeadline = (): void => {
        if (startupTimer) {
          clearTimeout(startupTimer);
          startupTimer = undefined;
        }
      };

      startupTimer = setTimeout(() => {
        startupTimer = undefined;
        if (ready || slot.worker !== worker) return;
        slot.worker = undefined;
        slot.warm = false;
        void this.terminateWorkerProcess(worker);
        if (!settledStartup) {
          settledStartup = true;
          slot.cancelStartup = undefined;
          reject(new LocalRerankWorkerError('load_failed'));
        }
      }, this.startupTimeoutMs);
      startupTimer.unref?.();

      slot.cancelStartup = (error: LocalRerankWorkerError) => {
        clearStartupDeadline();
        if (!settledStartup) {
          settledStartup = true;
          slot.cancelStartup = undefined;
          reject(error);
        }
      };

      worker.stderr?.on('data', (chunk: Buffer) => {
        if (ready || diagnostic) return;
        // Recognize a few runtime codes and discard all other child output.
        const output = stderrTail + chunk.toString();
        diagnostic = /\b(ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_DLOPEN_FAILED|ERR_REQUIRE_ESM)\b/.exec(
          output,
        )?.[1];
        stderrTail = output.slice(-32);
      });

      worker.once('close', (code, signal) => {
        if (!ready && worker.pid) {
          createLogger('rag.reranking.local').warn(
            'Local reranker worker exited during startup',
            { code, signal, diagnostic },
          );
        }
      });

      const died = (): void => {
        if (slot.worker !== worker) return;
        clearStartupDeadline();
        if (ready) {
          this.handleWarmSlotExit(slot, worker);
          return;
        }
        slot.worker = undefined;
        slot.warm = false;
        const error = !worker.pid
          ? new LocalRerankWorkerError('worker_unavailable')
          : new LocalRerankWorkerError('load_failed');
        if (!settledStartup) {
          settledStartup = true;
          slot.cancelStartup = undefined;
          reject(error);
        }
      };

      worker.on('error', died);
      worker.on('disconnect', died);
      worker.on('exit', died);
      worker.on('message', (message: LocalRerankWorkerMessage) => {
        if (slot.worker !== worker) return;
        if (message.kind === 'ready') {
          clearStartupDeadline();
          ready = true;
          settledStartup = true;
          slot.cancelStartup = undefined;
          slot.warm = true;
          slot.backoffUntil = 0;
          slot.lastError = undefined;
          stderrTail = '';
          (worker.stderr as Socket | null)?.unref?.();
          resolve(worker);
          this.dispatch();
          if (!slot.active) {
            this.unrefSlot(slot);
            this.checkIdle();
          }
          return;
        }
        if (message.kind === 'load_failed') {
          clearStartupDeadline();
          slot.worker = undefined;
          slot.warm = false;
          void this.terminateWorkerProcess(worker);
          if (!settledStartup) {
            settledStartup = true;
            slot.cancelStartup = undefined;
            reject(new LocalRerankWorkerError('load_failed'));
          }
          return;
        }

        const active = slot.active;
        if (!active || active.request.message.id !== message.id) return;
        const receivedAt = performance.now();
        if (message.kind === 'result') {
          slot.failures = 0;
          slot.lastError = undefined;
          const queueMs = roundMs(active.dispatchedAt - active.request.enqueuedAt);
          const roundTripMs = Math.max(0, receivedAt - active.dispatchedAt);
          const workerElapsedMs =
            typeof message.value.workerElapsedMs === 'number' &&
            Number.isFinite(message.value.workerElapsedMs)
              ? Math.max(0, message.value.workerElapsedMs)
              : roundTripMs;
          const ipcMs = roundMs(Math.max(0, roundTripMs - workerElapsedMs));
          const enrichedValue: LocalRerankWorkerScores = {
            scores: message.value.scores,
            diagnostics: message.value.diagnostics && {
              ...message.value.diagnostics,
              providerMetrics: {
                ...(message.value.diagnostics.providerMetrics ?? {}),
                queueMs,
                ipcMs,
              },
            },
          };
          active.request.finish(undefined, enrichedValue);
        } else {
          active.request.finish(new Error('Local cross-encoder scoring failed'));
        }
        this.completeSlotPass(slot);
      });

      worker.send(this.options, (error) => {
        if (error) died();
      });
    });
  }

  private handleWarmSlotExit(slot: WorkerSlot, worker: ChildProcess): void {
    if (slot.worker !== worker) return;
    this.clearSlotWedgedTimer(slot);
    slot.worker = undefined;
    slot.startup = undefined;
    slot.warm = false;

    const error = new LocalRerankWorkerError('worker_exit');
    let hasQueuedBystander = false;
    for (const req of this.waiting) {
      if (!req.settled) {
        req.surviveBackoff = true;
        hasQueuedBystander = true;
      }
    }
    const delayMs =
      hasQueuedBystander || this.poolSize > 1
        ? Math.min(
            LOCAL_RERANK_BACKOFF_MS,
            BASE_SLOT_RESPAWN_DELAY_MS * Math.pow(2, slot.failures),
          )
        : LOCAL_RERANK_BACKOFF_MS;
    slot.failures += 1;
    slot.backoffUntil = Date.now() + delayMs;
    slot.lastError = error;

    const active = slot.active;
    slot.active = undefined;
    if (active) {
      active.request.onAbandoned = undefined;
      active.request.finish(error);
    }

    if (this.users > 0 || this.waiting.length > 0) {
      this.dispatch();
    }
    this.checkIdle();
  }

  private failPool(error: LocalRerankWorkerError): void {
    this.failure = { error, until: Date.now() + LOCAL_RERANK_BACKOFF_MS };
    for (const slot of this.slots) {
      this.clearSlotWedgedTimer(slot);
      const active = slot.active;
      slot.active = undefined;
      if (active) {
        active.request.onAbandoned = undefined;
        active.request.finish(error);
      }
    }
    for (const request of this.waiting.splice(0)) {
      request.finish(error);
    }
    this.close();
  }

  private checkIdle(): void {
    if (this.hasUnsettledActiveSlot()) return;
    const hasWaiting = this.waiting.some((req) => !req.settled);
    if (!hasWaiting) {
      for (const slot of this.slots) {
        if (slot.warm && slot.worker && (!slot.active || slot.active.request.settled)) {
          this.unrefSlot(slot);
        }
      }
    }
    if (this.users !== 0 || hasWaiting) return;
    // If all providers have released the pool and any remaining `slot.active` belongs to an
    // abandoned timed-out pass, shut down immediately so `release()` returns `this.closing`
    // and reaps wedged/sibling workers without pinning the event loop open.
    if (this.activeSlotCount() > 0) {
      this.close();
      return;
    }
    for (const slot of this.slots) {
      if (slot.worker) {
        this.unrefSlot(slot);
      }
    }
    if (this.idleTimer) return;
    if (!this.hasAnyWarmSlot() && !this.hasAnyStartingSlot()) {
      this.close();
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.users === 0 && !this.hasUnsettledActiveSlot()) {
        this.close();
      }
    }, WORKER_IDLE_GRACE_MS);
    this.idleTimer.unref?.();
  }

  private close(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer);
      this.backoffTimer = undefined;
    }

    this.closeEpoch += 1;
    const pendingCancels: Array<(error: LocalRerankWorkerError) => void> = [];
    const exitPromises: Array<Promise<void>> = [];
    for (const slot of this.slots) {
      this.clearSlotWedgedTimer(slot);
      if (slot.active) {
        slot.active.request.onAbandoned = undefined;
        slot.active = undefined;
      }
      if (slot.cancelStartup) {
        pendingCancels.push(slot.cancelStartup);
        slot.cancelStartup = undefined;
      }
      const worker = slot.worker;
      slot.warm = false;
      slot.worker = undefined;
      slot.startup = undefined;
      if (worker?.pid && worker.exitCode === null && worker.signalCode === null) {
        exitPromises.push(this.terminateWorkerProcess(worker, true));
      }
    }

    if (exitPromises.length > 0) {
      const closing = Promise.all(exitPromises).then(() => {
        if (this.closing !== closing) return;
        this.closing = undefined;
        if (this.users === 0 && !this.hasAnyStartingSlot()) this.remove();
      });
      this.closing = closing;
    } else if (this.users === 0 && !this.closing) {
      this.remove();
    }

    if (pendingCancels.length > 0) {
      const cancelError = new LocalRerankWorkerError('worker_exit');
      for (const cancel of pendingCancels) {
        cancel(cancelError);
      }
    }
  }
}
