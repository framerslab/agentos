/**
 * @fileoverview Local cross-encoder reranker backed by Transformers.js.
 * Runs reranking models locally without external API calls.
 *
 * @module backend/agentos/rag/reranking/providers/LocalCrossEncoderReranker
 */

import type {
  IRerankerProvider,
  RerankerInput,
  RerankerOutput,
  RerankerRequestConfig,
  RerankerProviderConfig,
} from '../IRerankerService';
import { createLogger } from '../../../../core/logging/loggerFactory.js';
import { importOptional } from '../../../../core/utils/importOptional.js';
import {
  acquireLocalRerankWorker,
  LOCAL_RERANK_STARTUP_TIMEOUT_MS,
  localRerankTimeout,
  LocalRerankWorkerError,
  type LocalRerankCacheSettings,
  type LocalRerankWorkerClient,
} from './localRerankWorkerClient.js';

/** Transformers.js 3.x and 4.x, the preferred package (the optional dependency is 4.x). */
const TRANSFORMERS = '@huggingface/transformers';
/** Transformers.js 2.x, the fallback. */
const TRANSFORMERS_V2 = '@xenova/transformers';

/** Transformers.js as the host passes it in `providerOptions.transformers`: the module, or what its function returns. */
async function suppliedTransformers(config: LocalCrossEncoderConfig): Promise<any> {
  const supplied = config.providerOptions?.transformers;
  return typeof supplied === 'function' ? await supplied() : supplied;
}

/**
 * Transformers.js 3.x and 4.x data types. The dtype picks the suffix Transformers.js
 * appends to the weights file name: `fp32` none, `fp16` `_fp16`, `q8`
 * `_quantized`, `int8` `_int8`, `uint8` `_uint8`, `q4` `_q4`, `bnb4` `_bnb4`,
 * `q4f16` `_q4f16`.
 */
export type LocalCrossEncoderDtype = 'fp32' | 'fp16' | 'q8' | 'int8' | 'uint8' | 'q4' | 'bnb4' | 'q4f16';

/**
 * Local reranker configuration.
 */
export interface LocalCrossEncoderConfig extends RerankerProviderConfig {
  providerId: 'local';
  /**
   * Model ID from Hugging Face Hub.
   * Default: 'cross-encoder/ms-marco-MiniLM-L6-v2'
   */
  defaultModelId?: string;
  /**
   * Device hint, reported in the diagnostics. Default 'cpu'. No value
   * selects a GPU: the model is loaded without a device option, so
   * Transformers.js picks the backend.
   * - 'gpu' sets Transformers.js's ONNX WASM backend to one thread
   *   (`env.backends.onnx.wasm.numThreads = 1`), a process-wide setting
   *   that every Transformers.js model in the process shares.
   * - 'cpu' and 'auto' change nothing.
   */
  device?: 'cpu' | 'gpu' | 'auto';
  /**
   * Maximum tokens per (query, document) pair. The tokenizer cuts a longer
   * pair at this many tokens, so it loses the end of the document and its
   * closing separator token (Transformers.js truncates every pair's token
   * arrays to the length). An answer late in a long document is then never
   * read: score such documents in pieces with `pieceMaxChars`.
   * Default: 512
   */
  maxSequenceLength?: number;
  /**
   * Maximum pairs scored in one forward pass. Pairs with very different
   * token lengths go in separate passes.
   * Default: 32
   */
  batchSize?: number;
  /**
   * Maximum rerank requests waiting behind the active request(s) in Node. A full
   * queue refuses new requests with a timeout. Zero allows only the active
   * worker slot(s). Default: 4.
   */
  maxQueuedPasses?: number;
  /**
   * Number of forked Node worker processes sharing this local cross-encoder configuration.
   * Clamped to `1..32`; values below `1` or omitted run a single worker process (`1`).
   * When greater than `1` and `intraOpNumThreads` is unset, `intraOpNumThreads` is
   * partitioned across available CPU cores (`max(1, floor(max(1, cpus - 1) / effectiveWorkers))`).
   * Default: 1.
   */
  workerPoolSize?: number;
  /**
   * Per-slot startup / model initialization deadline in milliseconds for forked Node workers.
   * Default: 60_000.
   */
  startupTimeoutMs?: number;
  /**
   * Folder Transformers.js caches downloaded model files in, passed to each
   * load as `cache_dir`.
   * Default: Transformers.js's own cache (`env.cacheDir`)
   */
  cacheDir?: string;
  /**
   * Load the model's files from the cache alone (`cacheDir`, else Transformers.js's own), never the network, passed
   * to each load as `local_files_only`. A file the cache lacks fails the load. With a `revision`, Transformers.js
   * reads the files from `<cache>/<model id>/<revision>/`; without one, from `<cache>/<model id>/`.
   * Default: false (a file the cache lacks is downloaded)
   */
  localFilesOnly?: boolean;
  /**
   * The ONNX weights file to load from the model repository's `onnx/`
   * folder, for example `'model'` (full precision) or `'model_qint8_arm64'`.
   * A path in that folder or a name with the extension names the same file:
   * `'onnx/model_qint8_arm64.onnx'` and `'model_qint8_arm64.onnx'` load
   * `onnx/model_qint8_arm64.onnx` (a leading `onnx/` and a trailing `.onnx`
   * are dropped). Transformers.js 3.x and 4.x append the `dtype` suffix to it (none
   * for `fp32`).
   *
   * Default: the model's entry in {@link LOCAL_RERANKER_DEFAULT_WEIGHTS}
   * (`'model_quint8_avx2'` for the `cross-encoder` MiniLM L6 and L12 models,
   * `'model_quantized'` for the `Xenova` MiniLM L6 and L12 models), else
   * `'model'` (`onnx/model.onnx`, full precision).
   */
  modelFileName?: string;
  /**
   * Transformers.js 3.x and 4.x data type of the weights, which picks the suffix of
   * the file loaded. `'q8'` loads `onnx/<modelFileName>_quantized.onnx`, a
   * file the `cross-encoder/*` repositories do not hold: name their
   * quantized files with `modelFileName` instead.
   *
   * The provider always passes a dtype (`'fp32'` unless set). In a browser,
   * where Transformers.js 3.x and 4.x would otherwise default the WASM backend to
   * `'q8'`, the file loaded is still `onnx/<modelFileName>.onnx` unless
   * `dtype` says otherwise. Transformers.js 2.x reads no dtype: it loads
   * `onnx/<modelFileName>_quantized.onnx` for `'q8'` and
   * `onnx/<modelFileName>.onnx` for any other value.
   * Default: 'fp32' (no suffix)
   */
  dtype?: LocalCrossEncoderDtype;
  /**
   * Threads onnxruntime runs one operator on, passed to the ONNX session as
   * `session_options.intraOpNumThreads`. A host on a CPU limit (a container's
   * cpuset or CPU quota, a share of a host other processes use) sets it to
   * the number of cores it may use; `1` runs each operator on the calling
   * thread.
   *
   * Unset, the session gets no thread count and onnxruntime sizes its pool
   * itself: onnxruntime-node 1.21 sizes it to the physical cores of the
   * whole machine (on Linux pinning a thread to each core), whatever CPU
   * limit the process runs under, so inside a limit its threads contend for
   * the few cores the process has. Read by onnxruntime-node (Transformers.js
   * 3.x and 4.x on Node); onnxruntime-web and Transformers.js 2.x do not read it.
   *
   * A whole number from 1 (a fraction is rounded down); any other value
   * leaves the count to onnxruntime.
   * Default: unset
   */
  intraOpNumThreads?: number;
  /**
   * Threads onnxruntime may run independent operators on at once, passed to
   * the ONNX session as `session_options.interOpNumThreads`. onnxruntime
   * creates this pool only in its parallel execution mode, and the sessions
   * Transformers.js creates run in the default sequential mode, so the value
   * reaches the session without changing how it runs; set
   * `intraOpNumThreads` to bound the threads.
   *
   * A whole number from 1 (a fraction is rounded down); any other value
   * leaves it unset.
   * Default: unset
   */
  interOpNumThreads?: number;
  /**
   * Best-piece scoring, off unless set: the longest piece of a document, in
   * characters, scored as a pair of its own.
   *
   * A document longer than this is split into pieces of at most this many
   * characters (UTF-16 units, as `String.length` counts them; a character
   * outside the Basic Multilingual Plane is never split, so at 1 it is a
   * piece of 2): its sentences in order (a sentence ends at `.`, `!` or `?`
   * before a space, and at a line break), packed together while they fit and
   * joined by one space. A sentence longer than a piece is split between
   * words, and only a word longer than a piece is cut. A document of this
   * length or shorter is one piece, as given.
   *
   * Every piece of every document is a (query, piece) pair, scored in the
   * same batches of `batchSize` pairs, and a document's score is its best
   * piece's. The result's `content` is the whole document. Pick a length at
   * which a piece and the query fit in `maxSequenceLength` tokens. Each
   * piece is a pair, so pairs grow with a document's length: a
   * 1,024-character document at 300 is four pairs or more, a
   * 100,000-character one 334 or more. Cut documents that can run that long
   * before reranking them.
   *
   * A whole number from 1 (a fraction is rounded down); 0 or any other value
   * leaves scoring whole documents.
   * Default: unset (each document is one pair)
   */
  pieceMaxChars?: number;
}

/**
 * The local cross-encoder models AgentOS lists (Hugging Face model ids), each under a licence read at its
 * repository: apache-2.0, apache-2.0, mit. The provider loads any other id a host passes; checking that model's
 * licence is then the host's.
 */
export const LOCAL_RERANKER_MODELS = [
  'cross-encoder/ms-marco-MiniLM-L6-v2', // apache-2.0. The default: fast, good quality
  'cross-encoder/ms-marco-MiniLM-L12-v2', // apache-2.0. Better quality, slower
  'BAAI/bge-reranker-base', // mit
] as const;

export type LocalRerankerModel = (typeof LOCAL_RERANKER_MODELS)[number];

/**
 * The weights file loaded for a model when the config names neither
 * `modelFileName` nor `dtype`. A model not listed here loads `onnx/model.onnx`
 * (full precision).
 *
 * `cross-encoder/ms-marco-MiniLM-L6-v2` (and its earlier id,
 * `cross-encoder/ms-marco-MiniLM-L-6-v2`, which Hugging Face redirects to it) loads the repository's 8-bit
 * dynamically quantized `onnx/model_quint8_avx2.onnx` (22 MB, against 87 MB
 * for `onnx/model.onnx`). It ranks as the full-precision file does on a
 * query with one answering text in 20, and scores a batch in about half the
 * time on a 2-vCPU x86 host. It loads and runs on ARM hosts too; the
 * repository's `onnx/model_qint8_arm64.onnx` (the same bytes as
 * `model_qint8_avx512`) is the file quantized for ARM, which
 * `modelFileName` can name. Both `cross-encoder` MiniLM L12 IDs select their repository's
 * `onnx/model_quint8_avx2.onnx` by default as well. `Xenova/ms-marco-MiniLM-L-6-v2` and
 * `Xenova/ms-marco-MiniLM-L-12-v2` ship 8-bit quantized weights at `onnx/model_quantized.onnx`
 * and select `'model_quantized'` by default.
 */
export const LOCAL_RERANKER_DEFAULT_WEIGHTS: Readonly<Record<string, string>> = Object.freeze({
  'cross-encoder/ms-marco-MiniLM-L-6-v2': 'model_quint8_avx2',
  'cross-encoder/ms-marco-MiniLM-L6-v2': 'model_quint8_avx2',
  'cross-encoder/ms-marco-MiniLM-L-12-v2': 'model_quint8_avx2',
  'cross-encoder/ms-marco-MiniLM-L12-v2': 'model_quint8_avx2',
  'Xenova/ms-marco-MiniLM-L-6-v2': 'model_quantized',
  'Xenova/ms-marco-MiniLM-L-12-v2': 'model_quantized',
});

/** Labels that name the relevant class of a model with two or more logits. */
const POSITIVE_LABELS = new Set(['label_1', 'positive', '1', 'relevant', 'true', 'yes', 'entailment']);

/** The DTYPE suffix Transformers.js 3.x and 4.x append to a weights file name. */
const DTYPE_SUFFIX: Record<LocalCrossEncoderDtype, string> = {
  fp32: '',
  fp16: '_fp16',
  q8: '_quantized',
  int8: '_int8',
  uint8: '_uint8',
  q4: '_q4',
  bnb4: '_bnb4',
  q4f16: '_q4f16',
};

const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

/** `value` rounded down when it is a finite number of at least 1, else `undefined`. */
const positiveInteger = (value: number | undefined): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined;

const roundMetricMs = (ms: number): number => Math.max(0, Math.round(ms * 100) / 100);

/**
 * Resolves effective worker pool size and per-worker ONNX `intraOpNumThreads` from the host's CPU budget.
 * Leaves `effectiveIntraOpThreads` `undefined` when `requestedPoolSize` is `1` (or unset) and no explicit
 * `intraOpNumThreads` was supplied so single-worker ONNX sessions keep their default behavior.
 */
export function resolveLocalRerankPoolBudget(
  requestedPoolSize: number | undefined,
  explicitIntraOpThreads: number | undefined,
  detectedCpus?: number,
): { effectiveWorkers: number; effectiveIntraOpThreads: number | undefined } {
  const rawPool = positiveInteger(requestedPoolSize);
  const requested = rawPool !== undefined ? Math.min(32, rawPool) : 1;
  const explicitIntra = positiveInteger(explicitIntraOpThreads);
  if (requested <= 1) {
    return { effectiveWorkers: 1, effectiveIntraOpThreads: explicitIntra };
  }
  const cpus =
    typeof detectedCpus === 'number' && Number.isFinite(detectedCpus) && detectedCpus >= 1
      ? Math.floor(detectedCpus)
      : 2;
  const budget = Math.max(1, cpus - 1);
  const effectiveWorkers = Math.max(1, Math.min(requested, Math.max(2, cpus)));
  const effectiveIntraOpThreads =
    explicitIntra ?? Math.max(1, Math.floor(budget / effectiveWorkers));
  return { effectiveWorkers, effectiveIntraOpThreads };
}

/** A weights file name as Transformers.js takes it: no leading `onnx/` folder and no `.onnx` extension. */
const bareWeightsName = (name: string): string => name.replace(/^(?:\.\/)?onnx\//, '').replace(/\.onnx$/i, '');

/**
 * A sentence's end: `.`, `!` or `?` (with any closing quotes or brackets after
 * it) and the spaces that follow. A line break ends a sentence too.
 */
const SENTENCE_END = /([.!?]["'\u2019\u201D)\]]*)\s+/g;

/** `text` split into its sentences, at each sentence end and line break. */
const sentencesOf = (text: string): string[] => text.replace(SENTENCE_END, '$1\n').split(/[\r\n]+/);

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/**
 * Surrogate-safe head+tail character trim used as a fallback when a stub tokenizer lacks `encode`/`decode`.
 * Never inserts extra whitespace so whitespace-splitting test stubs preserve token count.
 */
function trimCharsHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return '';
  const headBudget = Math.ceil(maxChars / 2);
  const tailBudget = maxChars - headBudget;
  let headEnd = headBudget;
  if (headEnd > 0 && headEnd < text.length && isHighSurrogate(text.charCodeAt(headEnd - 1)) && isLowSurrogate(text.charCodeAt(headEnd))) {
    headEnd -= 1;
  }
  let tailStart = text.length - tailBudget;
  if (tailStart > 0 && tailStart < text.length && isHighSurrogate(text.charCodeAt(tailStart - 1)) && isLowSurrogate(text.charCodeAt(tailStart))) {
    tailStart += 1;
  }
  return tailBudget > 0 ? `${text.slice(0, headEnd)}${text.slice(tailStart)}` : text.slice(0, headEnd);
}

/**
 * `word` cut into parts of at most `maxChars` UTF-16 units, never inside a
 * surrogate pair (a character outside the Basic Multilingual Plane): a cut
 * that would split one moves before it, or, when the part holds only the
 * pair's first half (`maxChars` 1), after it.
 */
function cutWord(word: string, maxChars: number): string[] {
  const parts: string[] = [];
  for (let start = 0; start < word.length; ) {
    let end = Math.min(start + maxChars, word.length);
    if (end < word.length && isHighSurrogate(word.charCodeAt(end - 1)) && isLowSurrogate(word.charCodeAt(end))) {
      end = end - start > 1 ? end - 1 : end + 1;
    }
    parts.push(word.slice(start, end));
    start = end;
  }
  return parts;
}

/**
 * Dispose `model` if it has a `dispose()`, swallowing a throw or a rejection.
 * It runs for a model whose load already failed: the caller holds that load's
 * error, the provider has no logger, and a session that fails to release is
 * nothing the caller can act on, so a disposal error is dropped on purpose.
 */
const disposeQuietly = (model: any): Promise<void> =>
  Promise.resolve()
    .then(() => (typeof model?.dispose === 'function' ? model.dispose() : undefined))
    .then(
      () => undefined,
      () => undefined,
    );

/**
 * The pieces `pieceMaxChars` scores: `text` itself when it has at most
 * `maxChars` characters, else its sentences packed in order into pieces of at
 * most `maxChars` characters, joined by one space. A sentence longer than a
 * piece is packed word by word, and a word longer than a piece is cut.
 */
function splitIntoPieces(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const pieces: string[] = [];
  let current = '';
  const flush = (): void => {
    if (current) pieces.push(current);
    current = '';
  };
  const append = (unit: string): void => {
    if (current && current.length + 1 + unit.length <= maxChars) {
      current += ` ${unit}`;
    } else {
      flush();
      current = unit;
    }
  };
  for (const sentence of sentencesOf(text)) {
    const words = sentence.split(/\s+/).filter((word) => word.length > 0);
    if (words.length === 0) continue;
    const joined = words.join(' ');
    if (joined.length <= maxChars) {
      append(joined);
      continue;
    }
    for (const word of words) {
      if (word.length <= maxChars) {
        append(word);
        continue;
      }
      flush();
      const parts = cutWord(word, maxChars);
      // A loop, not a spread: a very long word can be more parts than a call takes arguments.
      for (let k = 0; k < parts.length - 1; k++) pieces.push(parts[k]);
      current = parts[parts.length - 1];
    }
  }
  flush();
  // A text of whitespace alone has no words; it is still one (empty) piece.
  return pieces.length > 0 ? pieces : [''];
}

/**
 * The (document index, text) pairs to score, in order: one per document, or
 * one per piece of it with `pieceMaxChars`. Made one document at a time, so
 * no more than one document's pieces exist before they are scored.
 */
function* pairsOf(
  documents: ReadonlyArray<{ content: string }>,
  pieceMaxChars: number | undefined,
): Generator<{ owner: number; text: string }> {
  for (let owner = 0; owner < documents.length; owner++) {
    const content = documents[owner].content;
    for (const text of pieceMaxChars ? splitIntoPieces(content, pieceMaxChars) : [content]) yield { owner, text };
  }
}

/** A loaded model with its tokenizer, and the reranks using it. */
interface LoadedCrossEncoder {
  modelId: string;
  /** The weights file loaded, as `onnx/<name>.onnx`. */
  modelFile: string;
  /** Whether the loaded Transformers.js runtime is 2.x (`@xenova/transformers`). */
  version2: boolean;
  tokenizer: any;
  model: any;
  /** The class index read as relevance for a model with two or more logits. */
  positiveIndex: number;
  /** Reranks scoring with this model right now. */
  active: number;
  /** Replaced or unloaded: disposed once `active` falls to 0. */
  retired: boolean;
  disposed: boolean;
}

/**
 * Local cross-encoder reranker.
 *
 * Runs cross-encoder models in process through Transformers.js
 * (`@huggingface/transformers`, else `@xenova/transformers` 2.x), with
 * `AutoTokenizer` and `AutoModelForSequenceClassification`. Scoring sends
 * nothing over the network: the query and documents stay in the process.
 *
 * The provider imports Transformers.js by a specifier a bundler does not
 * follow, which resolves in Node and on a page with an import map. A bundled
 * browser page passes it in `providerOptions.transformers`, as the module or
 * a function that imports it (`() => import('@huggingface/transformers')`),
 * so the page's bundler takes the package in; the provider then uses only
 * that, and tells 2.x from 3.x and 4.x by the module's `env.version`.
 *
 * The reranker takes up to `batchSize` (query, document) pairs at a time and
 * groups them by truncated token length. Each group is padded to its own
 * longest pair and scored in one forward pass. With `pieceMaxChars`, a long
 * document is split into pieces, every piece is a pair, and the document
 * scores its best piece's score. A model with one logit (the `cross-encoder/*` and
 * `BAAI/bge-reranker-*` models) scores a pair with the sigmoid of that
 * logit; a model with two or more logits scores it with the softmax
 * probability of its relevant class (a label `LABEL_1`, `POSITIVE`,
 * `relevant` and the like in `id2label`, else class 1). Scores sit between 0
 * and 1 and keep the order of the logits, so they compare within one model,
 * not across models.
 *
 * What loads: the model's tokenizer files and one ONNX weights file, picked
 * by `modelFileName` and `dtype` (by default
 * `onnx/model_quint8_avx2.onnx` for the `cross-encoder` MiniLM L6 and L12 models,
 * `onnx/model_quantized.onnx` for the `Xenova` MiniLM L6 and L12 models, and
 * `onnx/model.onnx` for unlisted models; see {@link LOCAL_RERANKER_DEFAULT_WEIGHTS}). Transformers.js
 * fetches them on the first load and reads them from its cache (`cacheDir`)
 * after that; `revision` pins the commit of the model's repository they come
 * from, and `localFilesOnly` loads from the cache alone. The model loads once, for the model of the first `rerank()` or
 * `initialize()`; call `initialize(modelId)` to load another. The ONNX
 * session gets `intraOpNumThreads` and `interOpNumThreads` when they are set;
 * a host on a CPU limit sets `intraOpNumThreads` to its cores.
 *
 * @internal
 * @example
 * ```typescript
 * const reranker = new LocalCrossEncoderReranker({
 *   providerId: 'local',
 *   defaultModelId: 'cross-encoder/ms-marco-MiniLM-L6-v2',
 *   batchSize: 32,
 * });
 *
 * await reranker.initialize(); // Downloads the model files if not cached
 *
 * const result = await reranker.rerank(
 *   { query: 'machine learning', documents: [...] },
 *   { providerId: 'local', modelId: 'cross-encoder/ms-marco-MiniLM-L6-v2' }
 * );
 * ```
 */
export class LocalCrossEncoderSession implements IRerankerProvider {
  public readonly providerId = 'local' as const;

  protected readonly config: LocalCrossEncoderConfig;
  /** The model reranks use; a rerank holds on to the one it started with. */
  private loaded: LoadedCrossEncoder | null = null;
  /** The tail of the queue that loads and unloads run in, one at a time. */
  private loadQueue: Promise<void> | null = null;
  /** The disposal of a model that a failed load left loading; the next queued task waits for it. */
  private lateModelCleanup: Promise<void> | null = null;

  constructor(config: LocalCrossEncoderConfig, private readonly cacheSettings?: LocalRerankCacheSettings) {
    const rawPoolSize = positiveInteger(config.workerPoolSize);
    this.config = {
      ...config,
      defaultModelId: config.defaultModelId ?? 'cross-encoder/ms-marco-MiniLM-L6-v2',
      device: config.device ?? 'cpu',
      maxSequenceLength: positiveInteger(config.maxSequenceLength) ?? 512,
      // A batch size that is not a positive number (0, NaN) falls back to the default.
      batchSize: positiveInteger(config.batchSize) ?? 32,
      // A thread count or piece length that is not a positive number is left unset.
      intraOpNumThreads: positiveInteger(config.intraOpNumThreads),
      interOpNumThreads: positiveInteger(config.interOpNumThreads),
      pieceMaxChars: positiveInteger(config.pieceMaxChars),
      workerPoolSize: rawPoolSize !== undefined ? Math.min(32, rawPoolSize) : undefined,
    };
  }

  /**
   * Load the tokenizer and model.
   * Call this before first use or let rerank() load them on its first call.
   * With a `modelId` other than the loaded one, loads that model instead.
   * With no `modelId`, the model is `defaultModelId`: a reranker holding
   * another model (from `initialize(otherModelId)` or the `modelId` of its
   * first `rerank()`) loads the default model in its place.
   *
   * A load that fails throws as soon as the tokenizer or the model fails,
   * and leaves the model that was loaded before it, if any. A model that
   * loads after its tokenizer failed finishes loading in the background, and
   * the provider then calls its `dispose()`, dropping any error the disposal
   * throws; the next load, unload or retry waits for that, so two loads never
   * overlap. A failed load is not remembered: with no model loaded, the next
   * `rerank()` tries the load once more. When `initialize(otherModelId)`
   * fails while a model is loaded, reranks go on with the loaded model;
   * call `initialize(otherModelId)` again to retry the replacement.
   *
   * Loads run one at a time, in the order they were asked for, so concurrent
   * calls for different models never load at once and the last call's model
   * is the one left loaded. A rerank already running keeps scoring with the
   * model it started with; a model replaced while reranks use it is disposed
   * when the last of them finishes.
   */
  public async initialize(modelId?: string): Promise<void> {
    const target = modelId || this.config.defaultModelId!;
    if (!this.loadQueue && this.loaded?.modelId === target) {
      return;
    }
    await this.enqueue(async () => {
      if (this.loaded?.modelId === target) return;
      await this._doInitialize(target);
    });
  }

  /** Wait for an already-loaded (or loading) host model, loading `defaultModelId` only if none is present. */
  protected async ensureHostModelReady(): Promise<void> {
    if (this.loadQueue) {
      await this.loadQueue;
    }
    if (!this.loaded) {
      await this.initialize();
    }
  }

  /**
   * Run `task` after every load or unload queued before it; a failed task does not stop the next. The caller
   * gets the task's own outcome at once, but the next task waits, too, for the disposal of any model the
   * task's failed load left loading, so two model loads never overlap.
   */
  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = (this.loadQueue ?? Promise.resolve()).catch(() => undefined).then(task);
    const tail: Promise<void> = run
      .catch(() => undefined)
      .then(() => {
        const cleanup = this.lateModelCleanup;
        this.lateModelCleanup = null;
        return cleanup ?? undefined;
      });
    this.loadQueue = tail;
    const clear = (): void => {
      if (this.loadQueue === tail) this.loadQueue = null;
    };
    tail.then(clear, clear);
    return run;
  }

  /** Mark `entry` replaced; dispose its model now if no rerank uses it, else when the last one finishes. */
  private async retire(entry: LoadedCrossEncoder): Promise<void> {
    entry.retired = true;
    if (entry.active === 0) await this.disposeEntry(entry);
  }

  private async disposeEntry(entry: LoadedCrossEncoder): Promise<void> {
    if (entry.disposed) return;
    entry.disposed = true;
    if (typeof entry.model?.dispose === 'function') {
      await entry.model.dispose();
    }
  }

  /** The weights file and dtype for `modelId`: the config's, else the model's default. */
  protected weightsFor(modelId: string): { modelFileName: string; dtype: LocalCrossEncoderDtype } {
    if (this.config.modelFileName !== undefined || this.config.dtype !== undefined) {
      return {
        modelFileName: bareWeightsName(this.config.modelFileName ?? 'model'),
        dtype: this.config.dtype ?? 'fp32',
      };
    }
    return { modelFileName: LOCAL_RERANKER_DEFAULT_WEIGHTS[modelId] ?? 'model', dtype: 'fp32' };
  }

  private async _doInitialize(modelId: string): Promise<void> {
    let transformers: any;
    /** Transformers.js 2.x (`@xenova/transformers`), which reads `quantized` and not `dtype`. */
    let version2 = false;
    try {
      // The module the host passes, as a bundled browser page does; its env.version tells 2.x from 3.x and 4.x.
      // Otherwise loaded at run time by a specifier a bundler does not follow, so a host bundles this module without
      // them. Prefer `@huggingface/transformers` (Transformers.js v3+) but support `@xenova/transformers` for
      // back-compat.
      if (this.config.providerOptions?.transformers !== undefined) {
        transformers = await suppliedTransformers(this.config);
        if (!transformers) throw new Error('providerOptions.transformers gave no module');
        version2 = String(transformers.env?.version ?? '').startsWith('2.');
      } else {
        transformers = await (async () => {
          try {
            return await importOptional(TRANSFORMERS);
          } catch {
            version2 = true;
            return await importOptional(TRANSFORMERS_V2);
          }
        })();
      }
    } catch {
      throw new Error(
        'LocalCrossEncoderReranker: Transformers.js is not installed. ' +
          'Install it with: pnpm add @huggingface/transformers (preferred) ' +
          'or pnpm add @xenova/transformers',
      );
    }

    const { AutoTokenizer, AutoModelForSequenceClassification, env } = transformers;
    if (!AutoTokenizer?.from_pretrained || !AutoModelForSequenceClassification?.from_pretrained) {
      throw new Error(
        'LocalCrossEncoderReranker: the installed Transformers.js has no AutoTokenizer or ' +
          'AutoModelForSequenceClassification; install @huggingface/transformers 4.x.',
      );
    }

    if (this.cacheSettings && env) Object.assign(env, this.cacheSettings);

    // Configure device
    if (this.config.device === 'gpu' && env?.backends?.onnx?.wasm) {
      env.backends.onnx.wasm.numThreads = 1;
    }

    const { modelFileName, dtype } = this.weightsFor(modelId);
    // What both loads share: the cache folder, the pinned revision, and whether a file the cache lacks may be fetched.
    const cacheOptions = {
      ...(this.config.cacheDir ? { cache_dir: this.config.cacheDir } : {}),
      ...(this.config.revision ? { revision: this.config.revision } : {}),
      ...(this.config.localFilesOnly ? { local_files_only: true } : {}),
    };

    // onnxruntime-node reads these session options; left out, onnxruntime sizes its thread pool for the machine.
    const sessionOptions: { intraOpNumThreads?: number; interOpNumThreads?: number } = {};
    if (this.config.intraOpNumThreads !== undefined) sessionOptions.intraOpNumThreads = this.config.intraOpNumThreads;
    if (this.config.interOpNumThreads !== undefined) sessionOptions.interOpNumThreads = this.config.interOpNumThreads;

    const tokenizerLoad: Promise<any> = AutoTokenizer.from_pretrained(modelId, cacheOptions);
    const modelLoad: Promise<any> = AutoModelForSequenceClassification.from_pretrained(modelId, {
      ...cacheOptions,
      // Transformers.js 3.x and 4.x: the file is onnx/<model_file_name><dtype suffix>.onnx.
      model_file_name: modelFileName,
      dtype,
      // Transformers.js 2.x (@xenova/transformers) reads `quantized` instead of `dtype`.
      quantized: dtype === 'q8',
      ...(Object.keys(sessionOptions).length > 0 ? { session_options: sessionOptions } : {}),
    });
    let tokenizer: any;
    let model: any;
    try {
      [tokenizer, model] = await Promise.all([tokenizerLoad, modelLoad]);
    } catch (error) {
      // The load fails as soon as either half fails. A model that loaded, or loads later, has its dispose() called
      // when its load ends, and the next queued load waits for that (see enqueue); the caller gets the load's
      // error now, whatever the disposal does.
      this.lateModelCleanup = modelLoad.then(disposeQuietly, () => undefined);
      throw error;
    }

    const previous = this.loaded;
    this.loaded = {
      modelId,
      // The file the installed Transformers.js loads by its own naming rule: 2.x adds `_quantized` or nothing.
      modelFile: version2
        ? `onnx/${modelFileName}${dtype === 'q8' ? '_quantized' : ''}.onnx`
        : `onnx/${modelFileName}${DTYPE_SUFFIX[dtype] ?? ''}.onnx`,
      version2,
      tokenizer,
      model,
      positiveIndex: this.findPositiveIndex(model?.config?.id2label),
      active: 0,
      retired: false,
      disposed: false,
    };
    if (previous && previous.model !== model) {
      await this.retire(previous);
    }
  }

  /** The class index of the relevant label in `id2label`, else 1. */
  private findPositiveIndex(id2label: Record<string, string> | undefined): number {
    if (id2label && typeof id2label === 'object') {
      for (const [index, label] of Object.entries(id2label)) {
        if (typeof label === 'string' && POSITIVE_LABELS.has(label.toLowerCase())) {
          const i = Number(index);
          if (Number.isInteger(i) && i >= 0) return i;
        }
      }
    }
    return 1;
  }

  /**
   * Check if the local reranker is available.
   */
  public async isAvailable(): Promise<boolean> {
    if (this.config.providerOptions?.transformers !== undefined) {
      try {
        return Boolean(await suppliedTransformers(this.config));
      } catch {
        return false;
      }
    }
    try {
      // Check if transformers.js is available
      await importOptional(TRANSFORMERS);
      return true;
    } catch {
      try {
        await importOptional(TRANSFORMERS_V2);
        return true;
      } catch {
        return false;
      }
    }
  }

  /**
   * Get supported local reranker models.
   */
  public getSupportedModels(): string[] {
    return [...LOCAL_RERANKER_MODELS];
  }

  /** Group a window of pairs by truncated token length, with indices in that window. */
  private groupByTokenLength(
    loaded: LoadedCrossEncoder,
    query: string,
    texts: string[],
    maxSequenceLength: number,
  ): { groups: number[][]; tokenizeMs: number } {
    const indices = texts.map((_, index) => index);
    // An injected tokenizer can supply only the callable interface used for scoring.
    if (texts.length < 2 || typeof loaded.tokenizer.encode !== 'function') {
      return { groups: [indices], tokenizeMs: 0 };
    }
    // Skip redundant pre-tokenization on small uniform batches (such as a 6-item selective probe)
    // when pair character lengths cannot span a >=2x padded token-length cliff.
    if (texts.length <= 8) {
      let minChars = Number.POSITIVE_INFINITY;
      let maxChars = 0;
      for (let i = 0; i < texts.length; i++) {
        const len = query.length + texts[i].length;
        if (len < minChars) minChars = len;
        if (len > maxChars) maxChars = len;
      }
      if (maxChars <= 256 || maxChars < 4 * Math.max(16, minChars)) {
        return { groups: [indices], tokenizeMs: 0 };
      }
    }
    const tokStart = performance.now();
    const inputIds: unknown = loaded.tokenizer(new Array(texts.length).fill(query), {
      text_pair: texts,
      padding: false,
      truncation: true,
      max_length: maxSequenceLength,
      return_tensor: false,
    })?.input_ids;
    const tokenizeMs = Math.max(0, performance.now() - tokStart);
    if (!Array.isArray(inputIds) || inputIds.length !== texts.length || !inputIds.every(Array.isArray)) {
      return { groups: [indices], tokenizeMs };
    }

    const lengths = inputIds.map((ids) => ids.length);
    indices.sort((a, b) => lengths[a] - lengths[b]);
    const groups: number[][] = [];
    let group: number[] = [];
    for (const index of indices) {
      // Split at a twofold difference in length so nearby lengths can still share a pass.
      if (group.length > 0 && lengths[index] >= 2 * Math.max(1, lengths[group[0]])) {
        groups.push(group);
        group = [];
      }
      group.push(index);
    }
    groups.push(group);
    return { groups, tokenizeMs };
  }

  /** Scores for one batch of documents: one forward pass over the (query, document) pairs. */
  private async scoreBatch(
    loaded: LoadedCrossEncoder,
    query: string,
    documents: string[],
    maxSequenceLength: number,
  ): Promise<{ scores: number[]; tokenizeMs: number; inferenceMs: number }> {
    // Transformers.js takes the second text of each pair as the `text_pair` option.
    const tokStart = performance.now();
    const inputs = loaded.tokenizer(new Array(documents.length).fill(query), {
      text_pair: documents,
      padding: true,
      truncation: true,
      max_length: maxSequenceLength,
    });
    const tokenizeMs = Math.max(0, performance.now() - tokStart);
    const infStart = performance.now();
    const output = await loaded.model(inputs);
    const inferenceMs = Math.max(0, performance.now() - infStart);
    const logits = output?.logits;
    const data: ArrayLike<number> | undefined = logits?.data;
    const dims: number[] = Array.isArray(logits?.dims) ? logits.dims : [];
    const classes = dims.length > 1 ? dims[dims.length - 1] : 1;
    if (!data || classes < 1 || data.length !== documents.length * classes) {
      throw new Error(
        `LocalCrossEncoderReranker: the model returned logits of shape [${dims.join(', ')}] ` +
          `for ${documents.length} pairs`,
      );
    }

    // A NaN or infinite logit has no rank: throw, so callers keep the order they had.
    for (let k = 0; k < data.length; k++) {
      if (!Number.isFinite(Number(data[k]))) {
        throw new Error(
          `LocalCrossEncoderReranker: the model returned a non-finite logit (${Number(data[k])}) ` +
            `for pair ${Math.floor(k / classes)} of ${documents.length}`,
        );
      }
    }

    const scores: number[] = [];
    for (let i = 0; i < documents.length; i++) {
      if (classes === 1) {
        scores.push(sigmoid(Number(data[i])));
        continue;
      }
      const row = Array.from({ length: classes }, (_, k) => Number(data[i * classes + k]));
      const max = Math.max(...row);
      const exps = row.map((x) => Math.exp(x - max));
      const sum = exps.reduce((a, b) => a + b, 0);
      const positive = loaded.positiveIndex < classes ? loaded.positiveIndex : classes - 1;
      scores.push(exps[positive] / sum);
    }
    return { scores, tokenizeMs, inferenceMs };
  }

  /**
   * Rerank documents using a local cross-encoder model.
   *
   * Throws when Transformers.js or the model cannot be loaded, a forward
   * pass fails, or the model returns a NaN or infinite logit.
   * `RerankerService.rerankChain()` and `RetrievalAugmentor` then keep the
   * order they had; `RerankerService.rerank()` and `rerankChunks()` log the
   * error and throw it on, so their caller keeps its order only if it
   * catches.
   *
   * Every batch of one call is scored by the model loaded when the call
   * began, even if `initialize()` loads another model meanwhile.
   *
   * With `pieceMaxChars`, each document longer than it is scored as its
   * pieces: every piece of every document is a pair in the same batches, and
   * a document's `relevanceScore` is its best piece's score.
   */
  /**
   * Bounds `query` to at most `maxQueryTokens` tokens using the loaded tokenizer so token-dense queries (such as CJK,
   * emoji, or symbol-heavy text) cannot consume the entire `maxSequenceLength` window and crowd out candidate
   * passages. Preserves both head and tail tokens when trimming; falls back to a conservative 1-char-per-token
   * head+tail trim when a stub tokenizer lacks `encode`/`decode`.
   */
  private boundQueryToTokens(loaded: LoadedCrossEncoder, query: string, maxQueryTokens: number): string {
    if (!query || maxQueryTokens < 1) return query;
    const tokenizer = loaded.tokenizer;
    if (typeof tokenizer?.encode === 'function' && typeof tokenizer?.decode === 'function') {
      const encodeNoSpecials = (text: string): unknown =>
        loaded.version2
          ? tokenizer.encode(text, null, { add_special_tokens: false })
          : tokenizer.encode(text, { add_special_tokens: false });
      try {
        const rawIds = encodeNoSpecials(query);
        if (Array.isArray(rawIds)) {
          if (rawIds.length <= maxQueryTokens) return query;
          let budget = maxQueryTokens;
          for (let attempt = 0; attempt < 4 && budget >= 1; attempt++) {
            const headCount = Math.ceil(budget / 2);
            const tailCount = budget - headCount;
            const headPart = String(tokenizer.decode(rawIds.slice(0, headCount), { skip_special_tokens: true })).trim();
            const tailPart =
              tailCount > 0
                ? String(tokenizer.decode(rawIds.slice(rawIds.length - tailCount), { skip_special_tokens: true })).trim()
                : '';
            const candidate = headPart && tailPart ? `${headPart} ${tailPart}` : headPart || tailPart;
            const reEncoded = encodeNoSpecials(candidate);
            if (!Array.isArray(reEncoded) || reEncoded.length <= maxQueryTokens) {
              return candidate;
            }
            const overflow = reEncoded.length - maxQueryTokens;
            budget = Math.max(1, budget - Math.max(1, overflow));
          }
          return String(tokenizer.decode(rawIds.slice(0, Math.max(1, budget)), { skip_special_tokens: true })).trim();
        }
      } catch {
        // A stub tokenizer whose encode/decode signature differs falls back to the conservative character bound below.
      }
    }
    return trimCharsHeadTail(query, maxQueryTokens);
  }

  public async rerank(
    input: RerankerInput,
    config: RerankerRequestConfig,
  ): Promise<RerankerOutput> {
    const rawMaxQueryTokens = config.params?.maxQueryTokens;
    const maxQueryTokens = typeof rawMaxQueryTokens === 'number' ? positiveInteger(rawMaxQueryTokens) : undefined;
    return this.scorePass(input, config, maxQueryTokens !== undefined ? { maxQueryTokens } : undefined);
  }

  /**
   * Score documents with optional per-pass overrides (used by the shared Node worker so providers sharing a loaded
   * model can apply their own `maxSequenceLength`, `batchSize`, `pieceMaxChars`, and `maxQueryTokens`).
   *
   * @internal
   */
  public async scorePass(
    input: RerankerInput,
    config: RerankerRequestConfig,
    passOptions?: { maxSequenceLength?: number; batchSize?: number; pieceMaxChars?: number; maxQueryTokens?: number },
  ): Promise<RerankerOutput> {
    const startTime = Date.now();

    // Lazy initialization: load the request's model only when none is loaded.
    if (!this.loaded) {
      await this.initialize(config.modelId || this.config.defaultModelId!);
    }
    const loaded = this.loaded;
    if (!loaded) {
      throw new Error('LocalCrossEncoderReranker: the model was unloaded before scoring began');
    }
    const modelId = loaded.modelId;

    const maxSequenceLength = positiveInteger(passOptions?.maxSequenceLength) ?? this.config.maxSequenceLength!;
    const batchSize = positiveInteger(passOptions?.batchSize) ?? this.config.batchSize!;
    const pieceMaxChars =
      passOptions && 'pieceMaxChars' in passOptions
        ? positiveInteger(passOptions.pieceMaxChars)
        : this.config.pieceMaxChars;
    const maxQueryTokens = positiveInteger(passOptions?.maxQueryTokens);
    let totalTokenizeMs = 0;
    let totalInferenceMs = 0;
    const queryBoundStart = performance.now();
    const effectiveQuery =
      maxQueryTokens !== undefined
        ? this.boundQueryToTokens(loaded, input.query, maxQueryTokens)
        : input.query;
    if (maxQueryTokens !== undefined) {
      totalTokenizeMs += Math.max(0, performance.now() - queryBoundStart);
    }
    // A document's score is the best of its pairs' scores; every document has at least one pair.
    const scores: number[] = new Array(input.documents.length).fill(Number.NEGATIVE_INFINITY);
    let forwardPasses = 0;
    let pairsScored = 0;
    // The window being filled: pair k's text and the index of its document. Pairs are made as windows fill,
    // so a long document's pieces never all sit in memory with every other document's.
    let texts: string[] = [];
    let owners: number[] = [];
    const scorePending = async (): Promise<void> => {
      const grouped = this.groupByTokenLength(loaded, effectiveQuery, texts, maxSequenceLength);
      totalTokenizeMs += grouped.tokenizeMs;
      for (const group of grouped.groups) {
        const batchOut = await this.scoreBatch(
          loaded,
          effectiveQuery,
          group.map((index) => texts[index]),
          maxSequenceLength,
        );
        totalTokenizeMs += batchOut.tokenizeMs;
        totalInferenceMs += batchOut.inferenceMs;
        batchOut.scores.forEach((score, j) => {
          const owner = owners[group[j]];
          if (score > scores[owner]) scores[owner] = score;
        });
        forwardPasses++;
      }
      pairsScored += texts.length;
      texts = [];
      owners = [];
    };
    loaded.active++;
    try {
      for (const { owner, text } of pairsOf(input.documents, pieceMaxChars)) {
        texts.push(text);
        owners.push(owner);
        if (texts.length === batchSize) await scorePending();
      }
      if (texts.length > 0) await scorePending();
    } finally {
      loaded.active--;
      if (loaded.retired && loaded.active === 0) {
        await this.disposeEntry(loaded);
      }
    }

    const latencyMs = Date.now() - startTime;

    // Combine scores with documents and sort by score descending
    const scoredDocs = input.documents.map((doc, idx) => ({
      id: doc.id,
      content: doc.content,
      relevanceScore: scores[idx],
      originalScore: doc.originalScore,
      metadata: doc.metadata,
    }));

    scoredDocs.sort((a, b) => b.relevanceScore - a.relevanceScore);

    // Apply topN if specified
    const results = config.topN ? scoredDocs.slice(0, config.topN) : scoredDocs;
    const workerRssBytes =
      typeof process !== 'undefined' && typeof process?.memoryUsage === 'function'
        ? process.memoryUsage().rss
        : undefined;

    return {
      results,
      diagnostics: {
        modelId,
        providerId: this.providerId,
        latencyMs,
        documentsProcessed: input.documents.length,
        providerMetrics: {
          batchSize,
          forwardPasses,
          pairsScored,
          queueMs: 0,
          tokenizeMs: roundMetricMs(totalTokenizeMs),
          inferenceMs: roundMetricMs(totalInferenceMs),
          ipcMs: 0,
          ...(workerRssBytes !== undefined ? { workerRssBytes } : {}),
          ...(pieceMaxChars ? { pieceMaxChars } : {}),
          modelFile: loaded.modelFile,
          device: this.config.device,
        },
      },
    };
  }

  /**
   * Unload the model from memory.
   * Call this when you're done with the reranker to free resources.
   * Runs after any load already queued; reranks already running finish on
   * the model first, and it is disposed when the last of them ends.
   */
  public async dispose(): Promise<void> {
    await this.enqueue(async () => {
      const entry = this.loaded;
      this.loaded = null;
      if (entry) await this.retire(entry);
    });
  }
}

const useNodeWorker = typeof process !== 'undefined' && !!process.versions?.node &&
  !process.versions.bun && !process.versions.deno;
const DEFAULT_MAX_QUEUED_PASSES = 4;
const CACHE_SETTINGS = [
  'cacheDir', 'localModelPath', 'allowRemoteModels', 'allowLocalModels',
  'useFSCache', 'useFS', 'remoteHost', 'remotePathTemplate', 'useCustomCache',
] as const;

interface LocalRerankLease {
  modelId: string;
  session: Promise<LocalRerankWorkerClient | undefined>;
  calls: Set<Promise<RerankerOutput>>;
  host?: LocalCrossEncoderSession;
  superseded?: boolean;
}

let warnedWorkerUnavailable = false;

/** Stop waiting at the caller's deadline or signal, leaving the underlying work to settle. */
async function waitForLocalRerank<T>(
  work: Promise<T>,
  timeoutMs: number | undefined,
  signal?: AbortSignal,
): Promise<T> {
  if (timeoutMs === undefined && !signal) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      work.then(resolve, reject);
      abort = () => reject(signal?.reason);
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener('abort', abort, { once: true });
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => reject(localRerankTimeout()), Math.max(1, Math.min(timeoutMs, 2_147_483_647)));
      }
    });
  } finally {
    if (abort) signal?.removeEventListener('abort', abort);
    if (timer) clearTimeout(timer);
  }
}

/** A local cross-encoder. On Node it uses a shared worker when the host can run it. */
export class LocalCrossEncoderReranker extends LocalCrossEncoderSession {
  private readonly runInWorker: boolean;
  private readonly maxQueuedPasses: number;
  private current?: LocalRerankLease;
  private changes: Promise<void> = Promise.resolve();
  private pendingDisposals = 0;

  constructor(config: LocalCrossEncoderConfig) {
    super(config);
    // A host-supplied module or callable belongs to the calling runtime.
    this.runInWorker = useNodeWorker && config.providerOptions?.transformers === undefined;
    const bound = config.maxQueuedPasses;
    this.maxQueuedPasses = bound !== undefined && Number.isSafeInteger(bound) && bound >= 0
      ? bound : DEFAULT_MAX_QUEUED_PASSES;
  }

  /** Load a model, sharing the load with other providers using the same model and options. */
  public override async initialize(modelId?: string): Promise<void> {
    if (!this.runInWorker) return super.initialize(modelId);
    const target = modelId || this.config.defaultModelId!;
    return this.change(async () => {
      const previous = this.current;
      const next = previous?.modelId === target ? previous : this.lease(target);
      if (!previous) this.current = next;
      try {
        const session = await next.session;
        if (session && !next.host) {
          await session.ready().catch((error: unknown) => {
            if (!(error instanceof LocalRerankWorkerError) || error.reason !== 'worker_unavailable') throw error;
            return this.initializeInHost(next, true);
          });
        } else {
          await this.initializeInHost(next);
        }
      } catch (error) {
        if (previous && next !== previous) void this.release(next);
        throw error;
      }
      this.current = next;
      if (previous && next !== previous) {
        previous.superseded = true;
        void this.release(previous);
      }
    });
  }

  /** Resolves as soon as at least one worker in the pool (or the host session) is ready. */
  public async ready(): Promise<void> {
    if (!this.runInWorker) {
      await this.ensureHostModelReady();
      return;
    }
    const leaseAtCall = this.current;
    const disposingBeforeCall = this.pendingDisposals > 0;
    const changesAtCall = this.changes;
    await changesAtCall;
    const current = this.current ?? (!disposingBeforeCall ? leaseAtCall : undefined);
    if (!current) {
      await this.initialize();
      return;
    }
    if (current.host) {
      await this.initializeInHost(current);
      return;
    }
    const session = await current.session;
    if (!session) {
      await this.initializeInHost(current);
      return;
    }
    await session.ready().catch((error: unknown) => {
      if (!(error instanceof LocalRerankWorkerError) || error.reason !== 'worker_unavailable') {
        throw error;
      }
      return this.initializeInHost(current, true).then(() => undefined);
    });
  }

  /** Resolves once every worker in the configured worker pool has settled startup. */
  public async allReady(): Promise<void> {
    if (!this.runInWorker) {
      await this.ready();
      return;
    }
    const leaseAtCall = this.current;
    const disposingBeforeCall = this.pendingDisposals > 0;
    const changesAtCall = this.changes;
    await changesAtCall;
    let current = this.current ?? (!disposingBeforeCall ? leaseAtCall : undefined);
    if (!current) {
      await this.initialize();
      current = this.current;
    }
    if (!current) return;
    if (current.host) {
      await this.initializeInHost(current);
      return;
    }
    const session = await current.session;
    if (!session) {
      await this.initializeInHost(current);
      return;
    }
    await session.allReady().catch((error: unknown) => {
      if (!(error instanceof LocalRerankWorkerError) || error.reason !== 'worker_unavailable') {
        throw error;
      }
      return this.initializeInHost(current, true).then(() => undefined);
    });
  }

  /** Score documents, keeping their metadata on the calling thread. */
  public override rerank(input: RerankerInput, config: RerankerRequestConfig): Promise<RerankerOutput> {
    if (!this.runInWorker) return super.rerank(input, config);
    const call = this.score(input, config);
    if (this.current) this.track(this.current, call);
    return call;
  }

  private async score(input: RerankerInput, config: RerankerRequestConfig): Promise<RerankerOutput> {
    const started = performance.now();
    const timeoutMs = config.timeoutMs ?? this.config.defaultTimeoutMs;
    const remaining = (): number | undefined => {
      config.signal?.throwIfAborted();
      if (timeoutMs === undefined) return undefined;
      const remainingMs = timeoutMs - (performance.now() - started);
      if (remainingMs <= 0) throw localRerankTimeout();
      return remainingMs;
    };
    remaining();
    const modelId = config.modelId || this.config.defaultModelId!;
    const current = this.current ??= this.lease(modelId);
    const scoreInHost = (workerUnavailable = false): Promise<RerankerOutput> => {
      const remainingMs = remaining();
      if (current.superseded) throw new LocalRerankWorkerError('worker_unavailable');
      let abandoned: unknown;
      const work = (async () => {
        const host = await this.initializeInHost(current, workerUnavailable);
        if (abandoned !== undefined) throw abandoned;
        remaining();
        const output = await host.rerank(input, config);
        remaining();
        if (output.diagnostics) output.diagnostics.latencyMs = Math.round(performance.now() - started);
        return output;
      })();
      this.track(current, work);
      return waitForLocalRerank(work, remainingMs, config.signal).catch((error: unknown) => {
        abandoned = error;
        throw error;
      });
    };
    if (current.host) return scoreInHost();
    const session = await waitForLocalRerank(current.session, remaining(), config.signal);
    if (!session) return scoreInHost();
    const rawMaxQueryTokens = config.params?.maxQueryTokens;
    const maxQueryTokens = typeof rawMaxQueryTokens === 'number' ? positiveInteger(rawMaxQueryTokens) : undefined;
    let result;
    try {
      result = await session.rerank(
        {
          query: input.query,
          texts: input.documents.map(({ content }) => content),
          topN: config.topN,
          maxSequenceLength: this.config.maxSequenceLength,
          batchSize: this.config.batchSize,
          pieceMaxChars: this.config.pieceMaxChars,
          ...(maxQueryTokens !== undefined ? { maxQueryTokens } : {}),
        },
        this.maxQueuedPasses,
        remaining(),
        config.signal,
      );
    } catch (error) {
      if (!(error instanceof LocalRerankWorkerError) || error.reason !== 'worker_unavailable') throw error;
      return scoreInHost(true);
    }
    return {
      results: result.scores.map(({ index, relevanceScore }) => {
        const { id, content, originalScore, metadata } = input.documents[index];
        return { id, content, originalScore, metadata, relevanceScore };
      }),
      diagnostics: result.diagnostics && {
        ...result.diagnostics,
        latencyMs: Math.round(performance.now() - started),
      },
    };
  }

  /** Release this provider's share of the model. In-flight work can finish before the last worker closes. */
  public override async dispose(): Promise<void> {
    if (!this.runInWorker) return super.dispose();
    this.pendingDisposals += 1;
    try {
      return await this.change(async () => {
        const current = this.current;
        this.current = undefined;
        if (current) await this.release(current);
      });
    } finally {
      this.pendingDisposals -= 1;
    }
  }

  private change(task: () => Promise<void>): Promise<void> {
    const run = this.changes.then(task);
    this.changes = run.catch(() => undefined);
    return run;
  }

  private lease(modelId: string): LocalRerankLease {
    return { modelId, session: this.acquire(modelId), calls: new Set() };
  }

  private track(lease: LocalRerankLease, call: Promise<RerankerOutput>): void {
    lease.calls.add(call);
    const finished = () => { lease.calls.delete(call); };
    void call.then(finished, finished);
  }

  private async release(lease: LocalRerankLease): Promise<void> {
    // A call waiting for the worker may start a host load before it settles.
    while (lease.calls.size) await Promise.allSettled(lease.calls);
    try {
      await (await lease.session)?.release();
    } finally {
      await lease.host?.dispose();
    }
  }

  private async initializeInHost(lease: LocalRerankLease, workerUnavailable = false): Promise<LocalCrossEncoderSession> {
    // A host load only changes the model on its own lease.
    const host = lease.host ??= new LocalCrossEncoderSession(this.config);
    await host.initialize(lease.modelId);
    if (workerUnavailable && !warnedWorkerUnavailable) {
      warnedWorkerUnavailable = true;
      createLogger('rag.reranking.local').warn('Local reranker worker unavailable; scoring in the host process');
    }
    return host;
  }

  private async acquire(modelId: string): Promise<LocalRerankWorkerClient | undefined> {
    const {
      revision, device, cacheDir, localFilesOnly,
      intraOpNumThreads, interOpNumThreads, workerPoolSize, startupTimeoutMs,
    } = this.config;
    // Keep the host's Transformers.js cache and offline settings. The model
    // itself is loaded by the worker, which has its own module globals.
    const transformers = await importOptional(TRANSFORMERS).catch(() => importOptional(TRANSFORMERS_V2)).catch(() => undefined);
    if (transformers?.env?.useCustomCache === true) {
      // Cache objects and their methods belong to the host's runtime.
      return undefined;
    }
    const cacheSettings: LocalRerankCacheSettings = {};
    for (const setting of CACHE_SETTINGS) {
      const value: unknown = transformers?.env?.[setting];
      if (typeof value === 'string' || typeof value === 'boolean') cacheSettings[setting] = value;
    }
    let detectedCpus: number | undefined;
    if ((positiveInteger(workerPoolSize) ?? 1) > 1) {
      const osMod = await importOptional<typeof import('node:os')>('node:os').catch(
        () => undefined,
      );
      detectedCpus =
        typeof osMod?.availableParallelism === 'function'
          ? osMod.availableParallelism()
          : osMod?.cpus?.()?.length;
    }
    const { effectiveWorkers, effectiveIntraOpThreads } = resolveLocalRerankPoolBudget(
      workerPoolSize,
      intraOpNumThreads,
      detectedCpus,
    );
    const { modelFileName: resolvedModelFileName, dtype: resolvedDtype } =
      this.weightsFor(modelId);
    const resolvedStartupTimeoutMs = positiveInteger(startupTimeoutMs);
    return acquireLocalRerankWorker({
      modelId,
      config: {
        providerId: 'local',
        ...(revision ? { revision } : {}),
        device: device ?? 'cpu',
        ...(cacheDir ? { cacheDir } : {}),
        localFilesOnly: Boolean(localFilesOnly),
        modelFileName: resolvedModelFileName,
        dtype: resolvedDtype,
        ...(effectiveIntraOpThreads !== undefined
          ? { intraOpNumThreads: effectiveIntraOpThreads }
          : {}),
        ...(interOpNumThreads !== undefined ? { interOpNumThreads } : {}),
        workerPoolSize: effectiveWorkers,
        ...(resolvedStartupTimeoutMs !== undefined &&
        resolvedStartupTimeoutMs !== LOCAL_RERANK_STARTUP_TIMEOUT_MS
          ? { startupTimeoutMs: resolvedStartupTimeoutMs }
          : {}),
      },
      cacheSettings,
    });
  }
}
