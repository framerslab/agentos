/**
 * @fileoverview Memory recall's reranker: the one provider `recall.rerank` names, with the bounds a turn needs. It
 * loads its model when the manager starts, scores at most `maxCandidates` memories inside `timeoutMs`, and never fails
 * a turn: a load in progress, an unavailable model, a timeout, an error, a substituted score and a back-off each leave
 * the order as it was, with the reason.
 *
 * @module agentos/cognition/memory/retrieval/recall/rerank
 */
import type { IRerankerProvider } from '../../../rag/reranking/IRerankerService.js';
import { RerankerService } from '../../../rag/reranking/RerankerService.js';
import { LlmJudgeReranker } from '../../../rag/reranking/providers/LlmJudgeReranker.js';
import {
  isLocalRerankQueueFullError,
  LOCAL_RERANK_BACKOFF_MS,
  LocalRerankWorkerError,
} from '../../../rag/reranking/providers/localRerankWorkerClient.js';
import type { MemoryRecallConfig } from '../../core/config.js';
import type { MemoryRecallReranker, RerankSkipReason } from './capture.js';
import { oncePerProcess, recallLog } from './log.js';

/**
 * The memory rerank's bounds and blend. `localTimeoutMs` and `llmTimeoutMs` are the defaults of `timeoutMs` (the judge
 * makes two phases of model calls, so it gets longer); `maxCandidates` is how many memories reach the provider, the
 * recall's best; `localMaxSequenceLength` is the default token limit per (query, memory) pair for `{ kind: 'local' }`
 * (cutting cross-encoder attention work on CPU while still fitting conversational queries and memory chunks);
 * `localMaxQueryChars` is the upper pre-IPC character bound before exact tokenizer-based query capping reserves at
 * least half the sequence window for candidate memories; after `failuresToBackOff` failures or timeouts in a row the
 * rerank is skipped for `backoffMs`; and a reranked candidate's place is
 * `blendScore × its recall score + blendRerank × its rerank score`.
 */
export const RERANK_DEFAULTS = {
  localTimeoutMs: 1500,
  llmTimeoutMs: 10_000,
  maxCandidates: 20,
  localMaxSequenceLength: 256,
  localMaxQueryChars: 2048,
  failuresToBackOff: 3,
  backoffMs: LOCAL_RERANK_BACKOFF_MS,
  blendScore: 0.7,
  blendRerank: 0.3,
} as const;

const QUERY_ELLIPSIS = ' ... ';
const MIN_LOCAL_SEQUENCE_TOKENS = 6;

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/**
 * Lightweight pre-IPC character cap for a local cross-encoder query so very large pastes are trimmed before crossing
 * the worker channel while leaving normal queries (including token-dense CJK text) intact for exact token capping in
 * `LocalCrossEncoderSession`.
 */
function localQueryCharLimit(effectiveMaxSeq: number): number {
  return Math.min(RERANK_DEFAULTS.localMaxQueryChars, effectiveMaxSeq * 4);
}

/**
 * Maximum query tokens permitted for a local cross-encoder pass: reserves 3 special tokens (`[CLS]`, `[SEP]`, `[SEP]`)
 * plus at least half of the sequence window for candidate memory text.
 */
function localMaxQueryTokens(effectiveMaxSeq: number): number {
  return Math.max(1, Math.floor((effectiveMaxSeq - 3) / 2));
}

/**
 * Bounds a long user turn before local cross-encoder tokenization so the query cannot consume the whole
 * `maxSequenceLength` budget and truncate candidate memories to zero tokens. Queries within `maxChars` are returned
 * untouched; longer queries collapse runs of whitespace and keep both head and tail on word boundaries (without
 * splitting UTF-16 surrogate pairs) so opening and closing questions both survive.
 */
function boundLocalRerankQuery(query: string, maxChars: number): string {
  if (query.length <= maxChars) return query;
  const compact = query.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxChars) return compact;
  if (maxChars <= QUERY_ELLIPSIS.length + 1) {
    let end = Math.max(0, maxChars);
    if (end > 0 && end < compact.length && isHighSurrogate(compact.charCodeAt(end - 1)) && isLowSurrogate(compact.charCodeAt(end))) {
      end -= 1;
    }
    return compact.slice(0, end);
  }

  const budget = maxChars - QUERY_ELLIPSIS.length;
  const headBudget = Math.ceil(budget / 2);
  const tailBudget = budget - headBudget;

  let headEnd = headBudget;
  if (headEnd < compact.length && isHighSurrogate(compact.charCodeAt(headEnd - 1)) && isLowSurrogate(compact.charCodeAt(headEnd))) {
    headEnd -= 1;
  }
  if (headEnd < compact.length && compact[headEnd] !== ' ') {
    const lastSpace = compact.lastIndexOf(' ', headEnd);
    if (lastSpace >= Math.floor(headBudget * 0.5)) headEnd = lastSpace;
  }
  const head = compact.slice(0, headEnd).trimEnd();

  let tailStart = compact.length - tailBudget;
  if (tailStart > 0 && isHighSurrogate(compact.charCodeAt(tailStart - 1)) && isLowSurrogate(compact.charCodeAt(tailStart))) {
    tailStart += 1;
  }
  if (tailStart > 0 && compact[tailStart - 1] !== ' ') {
    const nextSpace = compact.indexOf(' ', tailStart);
    if (nextSpace !== -1 && nextSpace <= tailStart + Math.floor(tailBudget * 0.5)) tailStart = nextSpace + 1;
  }
  const tail = compact.slice(tailStart).trimStart();

  return `${head}${QUERY_ELLIPSIS}${tail}`;
}

/** A `recall.rerank` setting that names a provider. */
export type RerankSetting = Exclude<NonNullable<MemoryRecallConfig['rerank']>, 'none'>;

/** What one rerank call answers. */
export interface RerankOutcome {
  /** The provider that scored, with its model, the candidates it was sent and its time; or `none` with the reason. */
  record: MemoryRecallReranker;
  /** The rerank score of each candidate scored, by id; empty when the order stands. */
  scores: Map<string, number>;
  /** Optional provider/worker stage telemetry (`queueMs`, `tokenizeMs`, `inferenceMs`, `ipcMs`, `forwardPasses`, `workerRssBytes`). */
  providerMetrics?: Record<string, unknown>;
}

/** A provider the memory reranker can drive: the local cross-encoder's `initialize`, `allReady`, and `dispose` are optional. */
export type RecallRerankProvider = IRerankerProvider & {
  initialize?: (modelId?: string) => Promise<void>;
  allReady?: () => Promise<void>;
  dispose?: () => Promise<void>;
};

/** What a {@link RecallReranker} is built over, beside its setting. */
export interface RecallRerankerDeps {
  /** Builds the provider in place of the one the setting names. For tests. */
  createProvider?: () => RecallRerankProvider;
  /** The folder the local model's files are cached in (default: Transformers.js's own cache). */
  cacheDir?: string;
  /** Load the local model from the cache alone, never the network. */
  localFilesOnly?: boolean;
}

/**
 * The LLM judge as memory rerank's provider: one `LlmJudgeReranker` per rerank over the host's `invoke`, scoring every
 * candidate it is sent. The judge makes its model calls one after another; once the rerank's `signal` (the request's
 * `params.signal`) has aborted, `invoke` is not called again, so a rerank the turn stopped waiting for starts no
 * further model call. A call already made runs to its end: `invoke` takes no abort signal.
 */
function judgeProvider(setting: Extract<RerankSetting, { kind: 'llm' }>): RecallRerankProvider {
  return {
    providerId: 'llm-judge',
    isAvailable: async () => typeof setting.invoke === 'function',
    rerank: (input, config) => {
      const signal: unknown = config.params?.signal;
      const stopped = (): boolean => signal instanceof AbortSignal && signal.aborted;
      return new LlmJudgeReranker({
        llmCallFn: (system, user, model) =>
          stopped() ? Promise.reject(new Error('Memory rerank: the turn stopped waiting for this rerank.')) : setting.invoke(system, user, model),
        scoringModel: setting.model,
        rankingModel: setting.model,
        maxPointwiseDocuments: input.documents.length,
        timeoutMs: config.timeoutMs ?? RERANK_DEFAULTS.llmTimeoutMs,
      }).rerank(input, config);
    },
  };
}

/**
 * The local cross-encoder as memory rerank's provider. Its module is imported the first time the reranker asks for it
 * (the load `start()` begins), not when this module loads, so a host that never names `{ kind: 'local' }` does not
 * load it at run time. A bundler still takes that module in, since the specifier is a literal; what keeps
 * Transformers.js out of a host's bundle is the provider loading it by a specifier that is not a literal
 * (`importOptional`). Each call is the provider's own.
 */
function localProvider(setting: Extract<RerankSetting, { kind: 'local' }>, deps: RecallRerankerDeps): RecallRerankProvider {
  let loaded: Promise<RecallRerankProvider> | undefined;
  const provider = (): Promise<RecallRerankProvider> =>
    (loaded ??= import('../../../rag/reranking/providers/LocalCrossEncoderReranker.js').then(
      ({ LocalCrossEncoderReranker }) =>
        new LocalCrossEncoderReranker({
          providerId: 'local',
          defaultModelId: setting.model,
          revision: setting.revision,
          maxQueuedPasses: setting.maxQueuedPasses,
          maxSequenceLength: setting.maxSequenceLength ?? RERANK_DEFAULTS.localMaxSequenceLength,
          batchSize: setting.batchSize ?? undefined,
          intraOpNumThreads: setting.intraOpNumThreads ?? undefined,
          interOpNumThreads: setting.interOpNumThreads ?? undefined,
          workerPoolSize: setting.workerPoolSize ?? undefined,
          modelFileName: setting.modelFileName?.trim() || undefined,
          dtype: setting.dtype ?? undefined,
          ...(deps.cacheDir ? { cacheDir: deps.cacheDir } : {}),
          ...(deps.localFilesOnly ? { localFilesOnly: true } : {}),
        }),
    ));
  return {
    providerId: 'local',
    isAvailable: async () => (await provider()).isAvailable(),
    initialize: async (modelId) => (await provider()).initialize?.(modelId),
    allReady: async () => (await provider()).allReady?.(),
    rerank: async (input, config) => (await provider()).rerank(input, config),
    // Nothing to release when the provider was never loaded.
    dispose: async () => {
      if (loaded) await (await loaded).dispose?.();
    },
  };
}

/** Whether a load failed because Transformers.js is missing or too old to load a model. */
function isMissingDependency(error: unknown): boolean {
  return error instanceof Error && /Transformers\.js is not installed|installed Transformers\.js has no/.test(error.message);
}

/**
 * Memory recall's reranker: one provider, the one `recall.rerank` names, in a `RerankerService` of its own, so no
 * other provider is ever reached.
 *
 * `{ kind: 'local' }` is a cross-encoder run in this process (`LocalCrossEncoderReranker`) at the pinned `revision`:
 * the query and the memories never leave the process. `{ kind: 'llm' }` is the LLM judge (`LlmJudgeReranker`) over
 * the host's `invoke`, which sends the query and the first 200 characters of each candidate to whatever model the
 * host calls.
 *
 * `start()` begins the local model's load; turns before it settles run unreranked (`loading`). On Node a failed
 * worker can be replaced on demand after the back-off. A call is bounded by `timeoutMs`; its late answer is
 * dropped, and the judge starts no further model call for it. A provider
 * that put a score in for one it could not compute (`providerMetrics.scoringFailures`, `listwiseFailed`) is read as failed. After
 * {@link RERANK_DEFAULTS}`.failuresToBackOff` failures or timeouts in a row the provider is not called for
 * `backoffMs`. `rerank()` never throws.
 */
export class RecallReranker {
  public readonly kind: 'local' | 'llm';
  private readonly service: RerankerService;
  private readonly provider: RecallRerankProvider;
  private state: 'idle' | 'loading' | 'ready' | 'unavailable' = 'idle';
  private settled: Promise<void> = Promise.resolve();
  private loading: Promise<void> = Promise.resolve();
  private resolveReady?: () => void;
  private disposed = false;
  private failures = 0;
  private backoffUntil = 0;
  /**
   * The reranks running now: each one's signal, aborted at its deadline or when the reranker is stopped, and what
   * settles it when the reranker is stopped.
   */
  private readonly running = new Map<AbortController, () => void>();

  /**
   * @param setting - The `recall.rerank` setting, already checked (`assertRecallConfig`).
   * @param deps - The local model's cache folder, or a provider to use in the named one's place.
   */
  constructor(
    private readonly setting: RerankSetting,
    deps: RecallRerankerDeps = {},
  ) {
    this.kind = setting.kind;
    this.provider =
      deps.createProvider?.() ??
      (setting.kind === 'local' ? localProvider(setting, deps) : judgeProvider(setting));
    this.service = new RerankerService({
      config: { providers: [{ providerId: this.provider.providerId, defaultModelId: setting.model }], defaultProviderId: this.provider.providerId },
    });
    this.service.registerProvider(this.provider);
  }

  /**
   * Starts the local model's load; the judge has nothing to load and is ready at once. Called when the manager
   * initialises, never inside a turn, and a turn never waits for it. Never throws, and its load never rejects.
   */
  start(): void {
    if (this.state !== 'idle' || this.disposed) return;
    if (this.kind === 'llm') {
      this.state = 'ready';
      return;
    }
    this.state = 'loading';
    const unavailable = (reason: 'missing_dependency' | 'load_failed'): void => {
      if (this.disposed) return;
      this.state = 'unavailable';
      this.logUnavailable(reason);
    };
    this.settled = new Promise<void>((resolve) => { this.resolveReady = resolve; });
    this.loading = (async () => {
      try {
        const available = await this.provider.isAvailable();
        if (this.disposed) return;
        if (!available) {
          unavailable('missing_dependency');
          return;
        }
        await this.provider.initialize?.(this.setting.model);
        if (this.state === 'loading') this.state = 'ready';
      } catch (error) {
        if (error instanceof LocalRerankWorkerError && !this.disposed) {
          this.logUnavailable('load_failed');
          this.state = 'ready';
        } else {
          unavailable(isMissingDependency(error) ? 'missing_dependency' : 'load_failed');
        }
      }
    })().finally(() => {
      this.resolveReady?.();
      this.resolveReady = undefined;
    });
  }

  private logUnavailable(reason: 'missing_dependency' | 'load_failed'): void {
    oncePerProcess(`rerank_unavailable:${reason}`, () =>
      recallLog.warn('memory.recall.rerank_unavailable', { provider: 'local', reason }),
    );
  }

  /** Resolves when the first worker's load settles or this reranker is stopped. For deploy warm-up and tests. */
  ready(): Promise<void> {
    return this.settled;
  }

  /** Resolves once every worker in a configured multi-worker pool has settled startup. */
  async allReady(): Promise<void> {
    await this.settled;
    if (this.state === 'ready' && !this.disposed) {
      try {
        await this.provider.allReady?.();
      } catch {
        // Secondary worker warm-up failures are isolated inside the pool.
      }
    }
  }

  /** Maximum number of top candidates passed to the reranker provider per call. */
  get maxCandidates(): number {
    return this.setting.maxCandidates ?? RERANK_DEFAULTS.maxCandidates;
  }

  /**
   * Whether a rerank call right now will invoke the provider instead of short-circuiting as loading, unavailable,
   * disposed, or in failure back-off. Lets recall skip widening retrieval when no rerank pass will run.
   */
  canAttemptRerank(): boolean {
    if (this.setting.kind === 'local') {
      const effectiveMaxSeq = this.setting.maxSequenceLength ?? RERANK_DEFAULTS.localMaxSequenceLength;
      if (effectiveMaxSeq < MIN_LOCAL_SEQUENCE_TOKENS) return false;
    }
    return this.state === 'ready' && !this.disposed && Date.now() >= this.backoffUntil;
  }

  /**
   * Stops the reranker: later calls, and the calls running now, keep the order (`unavailable`); a call running now
   * settles at once, without waiting for its provider or its deadline. The judge starts no further model call for
   * them, and the local model is released once its load and the reranks using it have ended. Never rejects.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.state = 'unavailable';
    this.resolveReady?.();
    for (const [signal, stop] of this.running) {
      signal.abort();
      stop();
    }
    try {
      await this.loading;
      await this.provider.dispose?.();
    } catch {
      // A model that fails to release is nothing a turn can act on.
    }
  }

  /**
   * Scores `documents` (the recall's candidates, best first) against `query`. At most `maxCandidates` reach the
   * provider, the first ones.
   *
   * @param query - The turn's text.
   * @param documents - The candidates, each with the score it holds.
   * @returns The record and the scores; with the reason and no score when the order stands.
   */
  async rerank(
    query: string,
    documents: ReadonlyArray<{ id: string; content: string; score: number }>,
    options?: { timeoutMs?: number },
  ): Promise<RerankOutcome> {
    const kept = (reason: RerankSkipReason): RerankOutcome => ({ record: { provider: 'none', reason }, scores: new Map() });
    const skipped = (reason: 'loading' | 'timeout' | 'error'): RerankOutcome => {
      recallLog.info('memory.recall.rerank_skipped', { provider: this.kind, reason });
      return kept(reason);
    };
    if (this.state === 'unavailable') return kept('unavailable');
    if (this.state !== 'ready') return skipped('loading');
    // The back-off's one line was written when it began.
    if (Date.now() < this.backoffUntil) return kept('backoff');
    const localMaxSeq =
      this.setting.kind === 'local'
        ? (this.setting.maxSequenceLength ?? RERANK_DEFAULTS.localMaxSequenceLength)
        : undefined;
    // A sequence window under 6 tokens cannot fit [CLS], [SEP], [SEP], a query token, and candidate text.
    if (localMaxSeq !== undefined && localMaxSeq < MIN_LOCAL_SEQUENCE_TOKENS) return kept('unavailable');
    const answered = (candidates: number, ms: number): MemoryRecallReranker => ({
      provider: this.kind,
      model: this.setting.model,
      ...(this.setting.kind === 'local' ? { revision: this.setting.revision } : {}),
      candidates,
      ms,
    });
    if (documents.length === 0) return { record: answered(0, 0), scores: new Map() };

    const configuredTimeoutMs =
      this.setting.timeoutMs ??
      (this.kind === 'local' ? RERANK_DEFAULTS.localTimeoutMs : RERANK_DEFAULTS.llmTimeoutMs);
    if (options?.timeoutMs !== undefined) {
      if (
        typeof options.timeoutMs !== 'number' ||
        !Number.isFinite(options.timeoutMs) ||
        options.timeoutMs <= 0
      ) {
        return skipped('timeout');
      }
    }
    const timeoutMs =
      options?.timeoutMs !== undefined
        ? Math.min(configuredTimeoutMs, Math.max(1, Math.floor(options.timeoutMs)))
        : configuredTimeoutMs;

    const failed = (reason: 'timeout' | 'error' | 'unavailable'): RerankOutcome => {
      this.failures += 1;
      const outcome = reason === 'unavailable' ? kept(reason) : skipped(reason);
      if (this.failures >= RERANK_DEFAULTS.failuresToBackOff) {
        this.failures = 0;
        this.backoffUntil = Date.now() + RERANK_DEFAULTS.backoffMs;
        recallLog.warn('memory.recall.rerank_skipped', { provider: this.kind, reason: 'backoff' });
      }
      return outcome;
    };

    const batch = documents.slice(0, this.setting.maxCandidates ?? RERANK_DEFAULTS.maxCandidates);
    const started = performance.now();
    // Aborted at the deadline, or when the reranker is stopped, so the judge starts no further model call for a
    // rerank nobody waits for.
    const abandoned = new AbortController();
    // Settled when the reranker is stopped, so a rerank nobody can use waits neither for its provider nor its deadline.
    let stop!: () => void;
    const stopped = new Promise<'stopped'>((resolve) => {
      stop = () => resolve('stopped');
    });
    this.running.set(abandoned, stop);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // The deadline is set before the provider is called: of two timers due together, a provider's own and this one,
      // this one runs first.
      const deadline = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          abandoned.abort();
          resolve('timeout');
        }, timeoutMs);
      });
      const effectiveQuery =
        localMaxSeq !== undefined
          ? boundLocalRerankQuery(query, localQueryCharLimit(localMaxSeq))
          : query;
      const params: Record<string, unknown> = { signal: abandoned.signal };
      if (localMaxSeq !== undefined) {
        params.maxQueryTokens = localMaxQueryTokens(localMaxSeq);
      }
      const call = this.service.rerank(
        { query: effectiveQuery, documents: batch.map((d) => ({ id: d.id, content: d.content, originalScore: d.score })) },
        // Every candidate of the batch is scored: the service sends a provider at most 100 documents when told no limit.
        { timeoutMs, maxDocuments: batch.length, signal: abandoned.signal, params },
      );
      // The loser of the race must not reject unhandled.
      call.catch(() => undefined);
      const output = await Promise.race([call, deadline, stopped]);
      // Stopped while it ran (the setting changed, or the manager shut down): its answer orders nothing, and the
      // provider is not at fault.
      if (this.disposed || output === 'stopped') return kept('unavailable');
      // The provider's work is abandoned; its late answer is dropped.
      if (output === 'timeout') return failed('timeout');
      // A provider can return late before a delayed timer runs. Drop that answer too.
      if (performance.now() - started > timeoutMs) {
        abandoned.abort();
        return failed('timeout');
      }

      const metrics = (output.diagnostics?.providerMetrics ?? {}) as { scoringFailures?: unknown; listwiseFailed?: unknown };
      const unscored = typeof metrics.scoringFailures === 'number' && metrics.scoringFailures > 0 ? Math.ceil(metrics.scoringFailures) : 0;
      const substituted = unscored + (metrics.listwiseFailed === true ? 1 : 0);
      if (substituted > 0) {
        recallLog.warn('memory.recall.rerank_failed_scoring', { provider: this.kind, failures: substituted });
        return failed('error');
      }
      // Every candidate sent, each with a score that can order it: an answer that leaves one out, or scores one with
      // no finite number, orders nothing.
      const sent = new Set(batch.map((d) => d.id));
      const scores = new Map<string, number>();
      for (const result of output.results) {
        if (!sent.has(result.id)) continue;
        if (typeof result.relevanceScore !== 'number' || !Number.isFinite(result.relevanceScore)) return failed('error');
        scores.set(result.id, result.relevanceScore);
      }
      if (scores.size !== sent.size) return failed('error');
      this.failures = 0;
      const rawProviderMetrics = output.diagnostics?.providerMetrics;
      return {
        record: answered(batch.length, Math.round(performance.now() - started)),
        scores,
        ...(rawProviderMetrics && typeof rawProviderMetrics === 'object'
          ? { providerMetrics: { ...rawProviderMetrics } }
          : {}),
      };
    } catch (error) {
      if (this.disposed) return kept('unavailable');
      if (error instanceof LocalRerankWorkerError && error.reason === 'load_failed') {
        this.logUnavailable('load_failed');
        return failed('unavailable');
      }
      // Queue-full rejections on a shared Node worker reflect transient admission load, not a broken model:
      // keep the recall order with reason 'timeout' without tripping the 60-second failure back-off.
      if (isLocalRerankQueueFullError(error)) {
        return skipped('timeout');
      }
      return failed(error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'error');
    } finally {
      if (timer) clearTimeout(timer);
      this.running.delete(abandoned);
    }
  }
}
