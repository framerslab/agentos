/**
 * @file agentCognitiveMemory.ts
 * Cognitive memory for GMIs built from agent options (`agent({ runtime: 'gmi' })`):
 * a {@link CognitiveMemoryManager} over an in-memory vector store, the
 * in-memory knowledge graph, an embedding manager for `memory.embedding`, a
 * working memory of its own, the persona's HEXACO traits and the persona's
 * memory settings (`cognitiveMemoryConfig`: the memory block's section shares,
 * encoding, decay, working-memory capacity, observer, reflector, graph,
 * infinite context and recall) and the agent's own `memory.recall`.
 *
 * One manager serves every session of an agent, and each session's GMI is given
 * `manager.forSession()`: the shared store with a working memory of its own, so
 * a session's active context lists only its own memories. Each GMI's memory
 * bridge passes the session's mood on every encode, retrieve and assemble call
 * and scopes recall (graph associations included) to the session's user and
 * conversation, so the manager's own mood callback is neutral. The memory graph
 * runs on the `'knowledge-graph'` backend over the same in-memory knowledge
 * graph, because the `'graphology'` backend needs graphology, an optional peer
 * dependency. The hourly timer runs only when `memory.consolidation.enabled`
 * is true. Fact replacement runs after turns unless explicitly disabled.
 * The build embeds one test text through
 * the embedding model it sets up, so a model that cannot answer, or answers with
 * another size than memory expects, fails the build instead of leaving memory empty.
 *
 * With `memory.store` the manager files into a Brain there and keeps an archive over the Brain's adapter; the caller
 * opens the Brain ({@link openAgentMemoryBrain}) and closes it once the manager has closed.
 */
import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { registerLiveMemoryManager } from '../../cognition/memory/io/liveMemoryManagers.js';
import { CognitiveMemoryManager } from '../../cognition/memory/CognitiveMemoryManager.js';
import { assertRecallConfig } from '../../cognition/memory/retrieval/recall/budget.js';
import type { CognitiveMemoryConfig, CognitiveMemoryPersonaConfig, HexacoTraits, ManagerRecallConfig, PADState } from '../../cognition/memory/core/config.js';
import {
  MAX_GRAPH_RAG_QUERY_TIMEOUT_MS,
  type MemoryGraphRagConfig,
} from '../../cognition/memory/retrieval/recall/scopedGraphRag.js';
import type { CognitiveMechanismsConfig } from '../../cognition/memory/mechanisms/types.js';
import { SqlStorageMemoryArchive } from '../../cognition/memory/archive/SqlStorageMemoryArchive.js';
import { KnowledgeGraph } from '../../cognition/memory/retrieval/graph/knowledge/KnowledgeGraph.js';
import { SqlKnowledgeGraph } from '../../cognition/memory/retrieval/store/SqlKnowledgeGraph.js';
import { Brain } from '../../cognition/memory/retrieval/store/Brain.js';
import { EmbeddingManager } from '../../cognition/rag/EmbeddingManager.js';
import { InMemoryVectorStore } from '../../cognition/rag/vector_stores/InMemoryVectorStore.js';
import { InMemoryWorkingMemory } from '../../cognition/substrate/memory/InMemoryWorkingMemory.js';
import { HEXACO_TRAIT_KEYS, normalizeHexacoTraits } from '../../cognition/substrate/personas/hexaco.js';
import type { IPersonaDefinition } from '../../cognition/substrate/personas/IPersonaDefinition.js';
import type { InMemoryVectorStoreConfig } from '../../core/config/VectorStoreConfiguration.js';
import type { IEmbeddingManager } from '../../core/embeddings/IEmbeddingManager.js';
import type { AIModelProviderManager } from '../../core/llm/providers/AIModelProviderManager.js';
import type { IProvider, ProviderEmbeddingResponse } from '../../core/llm/providers/IProvider.js';
import type { MemoryConfig } from '../types.js';
import { createProviderManager, resolveModelOption, resolveProvider, type ParsedModel, type ResolvedProvider } from '../model.js';
import { GEMINI_DEFAULT_EMBEDDING_MODEL, PROVIDER_DEFAULTS } from './provider-defaults.js';
import { getDefaultProvider } from './global-default.js';
import type { WikiStoreLease } from './wikiBrain.js';
import { createContentSafeConsole } from '../../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('agent');

/**
 * Output sizes of the embedding models agentos knows, as each returns them when
 * no `dimensions` is requested: OpenAI's (text-embedding-3 in
 * https://developers.openai.com/api/docs/guides/embeddings; all three as
 * OpenAIProvider records them for its model listing), nomic-embed-text's
 * (https://huggingface.co/nomic-ai/nomic-embed-text-v1.5) and Gemini's (the
 * sizes GeminiProvider's catalog records).
 */
const KNOWN_EMBEDDING_DIMENSIONS: ReadonlyMap<string, number> = new Map([
  ['text-embedding-3-small', 1536],
  ['text-embedding-3-large', 3072],
  ['text-embedding-ada-002', 1536],
  ['text-embedding-v4', 1024],
  ['nomic-embed-text', 768],
  ['gemini-embedding-001', 3072],
  ['gemini-embedding-2', 3072],
]);

/**
 * Providers with no embeddings: their agentos implementation's `generateEmbeddings` always throws, or, for
 * Together AI, the provider serves no embedding model ("There are currently no embedding models offered via
 * serverless": https://docs.together.ai/docs/serverless-models, read 2026-10-25), so its probe could not answer.
 */
const PROVIDERS_WITHOUT_EMBEDDINGS: ReadonlyMap<string, string> = new Map([
  ['anthropic', 'Anthropic'],
  ['groq', 'Groq'],
  ['together', 'Together AI'],
  ['xai', 'xAI'],
  ['venice', 'Venice AI'],
  ['bf16', 'bf16.ai'],
  ['minimax', 'MiniMax'],
  ['claude-code-cli', 'The Claude Code CLI'],
  ['gemini-cli', 'The Gemini CLI'],
]);

const NEUTRAL_PAD: PADState = { valence: 0, arousal: 0, dominance: 0 };

type Env = Readonly<Record<string, string | undefined>>;

/** The embedding model cognitive memory uses, with its output size. */
interface EmbeddingTarget extends ParsedModel {
  dimension: number;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** An Error carrying the error it reports as `cause`. */
function errorWithCause(message: string, cause: unknown): Error {
  return Object.assign(new Error(message), { cause });
}

function refuseProviderWithoutEmbeddings(providerId: string): void {
  const label = PROVIDERS_WITHOUT_EMBEDDINGS.get(providerId.toLowerCase());
  if (label) {
    throw new Error(
      `gmi(): ${label} has no embedding models in agentos; set memory.embedding to a provider that has them, such as openai or ollama.`,
    );
  }
}

/** The size of a model in {@link KNOWN_EMBEDDING_DIMENSIONS}, also under a vendor prefix (`openai/...`) or an Ollama tag (`...:latest`). */
function knownDimension(modelId: string): number | undefined {
  const exact = KNOWN_EMBEDDING_DIMENSIONS.get(modelId);
  if (exact !== undefined) return exact;
  const base = modelId.slice(modelId.lastIndexOf('/') + 1).split(':')[0];
  return KNOWN_EMBEDDING_DIMENSIONS.get(base);
}

/** `memory.embedding.dimension`, refused when it is set and is not a positive integer. */
function checkedDimension(memory: MemoryConfig): number | undefined {
  const declared = memory.embedding?.dimension;
  if (declared !== undefined && !(Number.isInteger(declared) && declared > 0)) {
    throw new Error(`gmi(): memory.embedding.dimension must be a positive integer; got ${String(declared)}.`);
  }
  return declared;
}

/** The default embedding model agentos has for `providerId`: the shared provider defaults', or Gemini's (embedText's). */
function defaultEmbeddingModelOf(providerId: string): string | undefined {
  return providerId === 'gemini' ? GEMINI_DEFAULT_EMBEDDING_MODEL : PROVIDER_DEFAULTS[providerId]?.embedding;
}

/** The providers memory picks by itself, OpenAI first, each with the variable that configures it. */
const EMBEDDING_DETECTION_ORDER: ReadonlyArray<{ provider: string; envKey: string }> = [
  { provider: 'openai', envKey: 'OPENAI_API_KEY' },
  { provider: 'gemini', envKey: 'GEMINI_API_KEY' },
  { provider: 'ollama', envKey: 'OLLAMA_BASE_URL' },
];

/**
 * The embedding provider, and the model when one is named, memory uses when
 * `memory.embedding` names no provider: the global default provider
 * (`setDefaultProvider`) when agentos has an embedding model for it, with the
 * default's own model when that is an embedding model; else the first of
 * OpenAI, Gemini and Ollama whose key (Ollama: base URL) is set.
 */
function defaultEmbeddingChoice(env: Env): { provider: string; model?: string } | undefined {
  const globalDefault = getDefaultProvider();
  if (globalDefault?.provider && defaultEmbeddingModelOf(globalDefault.provider)) {
    const model = globalDefault.model && /embed/i.test(globalDefault.model) ? globalDefault.model : undefined;
    return { provider: globalDefault.provider, ...(model ? { model } : {}) };
  }
  const detected = EMBEDDING_DETECTION_ORDER.find(({ envKey }) => env[envKey]);
  return detected ? { provider: detected.provider } : undefined;
}

/**
 * Resolves the embedding model from `memory.embedding`, or, when it names no
 * provider, from the global default provider and the environment (see
 * {@link defaultEmbeddingChoice}). Only checks which provider is configured;
 * its credentials are resolved when the memory is built.
 */
function resolveEmbeddingTarget(memory: MemoryConfig, env: Env): EmbeddingTarget {
  const choice: { provider: string; model?: string } | undefined = memory.embedding?.provider
    ? { provider: memory.embedding.provider }
    : defaultEmbeddingChoice(env);
  if (!choice) {
    throw new Error(
      'gmi(): cognitive memory needs an embedding model. Set memory.embedding: { provider, model }, a default provider that has embedding models (setDefaultProvider), or OPENAI_API_KEY, GEMINI_API_KEY or OLLAMA_BASE_URL.',
    );
  }
  const requested = choice.provider;
  refuseProviderWithoutEmbeddings(requested);

  // Gemini has no embedding model in the shared provider defaults; embedText's default applies.
  const modelName = memory.embedding?.model ?? choice.model ?? (requested === 'gemini' ? GEMINI_DEFAULT_EMBEDDING_MODEL : undefined);
  let model: ParsedModel;
  try {
    model = resolveModelOption({ provider: requested, model: modelName }, 'embedding');
  } catch (error) {
    throw errorWithCause(`gmi(): memory.embedding: ${messageOf(error)}`, error);
  }
  // A `provider:model` id names its own provider, which may be one that cannot embed.
  refuseProviderWithoutEmbeddings(model.providerId);

  const declared = checkedDimension(memory);
  const dimension = declared ?? knownDimension(model.modelId);
  if (dimension === undefined) {
    throw new Error(
      `gmi(): set memory.embedding.dimension for the embedding model '${model.modelId}'; agentos does not know its output size.`,
    );
  }
  return { ...model, dimension };
}

/**
 * Checks, when the agent is built, that cognitive memory has an embedding model
 * it can use, so a missing or unusable one fails before the first send. Reads
 * the global default provider and the environment only to pick the provider when
 * `memory.embedding` names none; credentials are read when the memory is built.
 *
 * @param memory - The agent's memory config.
 * @param env - The environment to read OPENAI_API_KEY, GEMINI_API_KEY and OLLAMA_BASE_URL from (defaults to `process.env`).
 * @throws {Error} Naming `memory.embedding` when no provider is set or detected, when the
 *   provider has no embeddings (Anthropic, Groq, Together AI, xAI, MiniMax, the Claude Code and Gemini CLIs), when the
 *   model does not resolve, or when the model's output size is unknown and
 *   `memory.embedding.dimension` is unset or not a positive integer.
 */
export function assertEmbeddingAvailable(memory: MemoryConfig, env: Env = process.env): void {
  resolveEmbeddingTarget(memory, env);
}

/**
 * The provider and model cognitive memory's embedding calls go to, resolved as the memory resolves them when it is
 * built: a model's own `provider:` prefix, and the provider default and environment when `memory.embedding` names no
 * provider.
 *
 * @internal
 * @throws {Error} As {@link assertEmbeddingAvailable} does.
 */
export function embeddingRouteOf(memory: MemoryConfig, env: Env = process.env): { provider: string; model: string } {
  const target = resolveEmbeddingTarget(memory, env);
  return { provider: target.providerId, model: target.modelId };
}

/**
 * The checks on `memory.embedding` that read no environment, for `gmi()` to run
 * when the agent is built: with a provider set, that it has embeddings, that the
 * model resolves on it, that a declared dimension is a positive integer, and that
 * the model's output size is known or declared. With no provider set, the
 * provider is picked from the environment when the memory is first built, and
 * only a declared dimension is checked here.
 *
 * @param memory - The agent's memory config.
 * @throws {Error} Naming `memory.embedding`, as {@link assertEmbeddingAvailable} does.
 */
export function assertEmbeddingConfig(memory: MemoryConfig): void {
  if (memory.embedding?.provider) {
    resolveEmbeddingTarget(memory, {});
    return;
  }
  checkedDimension(memory);
}

/**
 * Checks `memory.store` at construction: `{ path }` with a non-blank path, or `{ adapter, brainId? }` with a storage
 * adapter and a non-blank brain id when it names one; the learning option on; and a key that names the brain,
 * `learning.agentKey`, else the soul's id.
 *
 * @param store - `memory.store` as the agent's options give it.
 * @param learningOn - Whether the agent's `learning` option is on.
 * @param agentKey - `learning.agentKey`, else the soul's id.
 * @param hasSoul - Whether the agent has a soul: the missing-key error then tells the host to set the soul's `agentId`.
 * @throws {Error} Naming the option.
 */
export function assertMemoryStore(store: unknown, learningOn: boolean, agentKey: string | null | undefined, hasSoul = false): void {
  const isObject = !!store && typeof store === 'object';
  const hasPath = isObject && 'path' in (store as object);
  const hasAdapter = isObject && 'adapter' in (store as object);
  if (hasPath === hasAdapter) throw new Error('gmi(): memory.store must be { path } or { adapter, brainId? }.');
  if (hasPath) {
    const { path: filePath } = store as { path: unknown };
    if (typeof filePath !== 'string' || filePath.trim() === '') throw new Error('gmi(): memory.store.path must be a non-blank file path.');
  } else {
    const { adapter, brainId } = store as { adapter: unknown; brainId?: unknown };
    const methods = ['run', 'get', 'all', 'exec', 'transaction'];
    if (!adapter || typeof adapter !== 'object' || methods.some((name) => typeof (adapter as Record<string, unknown>)[name] !== 'function')) {
      throw new Error('gmi(): memory.store.adapter must be a StorageAdapter of @framers/sql-storage-adapter.');
    }
    if (brainId !== undefined && (typeof brainId !== 'string' || brainId.trim() === '')) {
      throw new Error('gmi(): memory.store.brainId must be a non-blank string.');
    }
  }
  if (!learningOn) {
    throw new Error("gmi(): memory.store needs the learning option on; for durable memory without learning, set learning: { agentKey, mode: 'off' }.");
  }
  if (typeof agentKey !== 'string' || agentKey.trim() === '') {
    throw new Error(
      "gmi(): memory.store needs learning.agentKey, the stable id of the agent's brain and its learners; two agents on one store would otherwise be one agent to the learning layer." +
        (hasSoul ? " This agent's soul has no agentId and no name: set agentId in SOUL.md's front matter, and the soul's id names the brain." : ''),
    );
  }
}

/**
 * Refuses a PostgreSQL adapter that reads BIGINT as text, before a Brain opens on it: the Brain's integer columns are
 * BIGINT there, and read as text a trace's retrieval count and times load as strings and an access appends to the
 * count. Runs one statement, on a PostgreSQL adapter alone; any other adapter is let through.
 *
 * @param adapter - The adapter a Brain is about to open on.
 * @param what - Who holds the adapter, the start of the refusal's message (`its PostgreSQL adapter`).
 * @throws {Error} `<what> reads BIGINT as text; ...`, naming `typeParsers: { int8: 'number' }`.
 */
export async function assertBigintReadsAsNumbers(adapter: StorageAdapter, what: string): Promise<void> {
  if (!String(adapter.kind).includes('postgres')) return;
  const probe = await adapter.get<{ n: unknown }>('SELECT CAST(1 AS BIGINT) AS n');
  if (typeof probe?.n !== 'number') {
    throw new Error(
      `${what} reads BIGINT as text; open the adapter with typeParsers: { int8: 'number' }, as Brain.openPostgres opens its own, so a trace's counts and times load as numbers`,
    );
  }
}

/** The Brain behind `memory.store`, and how to let go of it. */
export interface AgentMemoryBrain {
  brain: Brain;
  /** Closes a Brain agentos opened on a file; a host's adapter is left open. */
  close(): Promise<void>;
}

/**
 * Opens the Brain behind `memory.store`: on a SQLite file, a Brain agentos closes; on a host's adapter, one it never
 * closes, since closing a Brain closes its adapter. The brain id is the store's `brainId`, else the agent's key. A
 * PostgreSQL adapter must read BIGINT as numbers (`typeParsers: { int8: 'number' }`, as `Brain.openPostgres` opens
 * its own): the Brain's integer columns are BIGINT there, and read as text a trace's retrieval count and times load
 * as strings and an access appends to the count. One that reads BIGINT as text is refused before the Brain opens.
 *
 * @param store - `memory.store`, checked by {@link assertMemoryStore}.
 * @param agentKey - `learning.agentKey`, else the soul's id.
 * @param lease - The wiki store lease when both Brains share one opened adapter.
 * @throws {Error} Naming `memory.store`, when the store does not open or its PostgreSQL adapter reads BIGINT as text.
 */
export async function openAgentMemoryBrain(
  store: NonNullable<MemoryConfig['store']>,
  agentKey: string,
  lease?: WikiStoreLease,
): Promise<AgentMemoryBrain> {
  try {
    if (lease) {
      const brain = lease.cognitiveBrain;
      if (!brain) throw new Error('the wiki store lease has no cognitive Brain');
      await assertBigintReadsAsNumbers(lease.adapter, 'its PostgreSQL adapter');
      return { brain, close: async () => undefined };
    }
    if ('path' in store) {
      const brain = await Brain.openSqlite(store.path, { brainId: agentKey });
      return { brain, close: () => brain.close() };
    }
    await assertBigintReadsAsNumbers(store.adapter, 'its PostgreSQL adapter');
    const brain = await Brain.openWithAdapter(store.adapter, { brainId: store.brainId?.trim() || agentKey });
    return { brain, close: async () => undefined };
  } catch (error) {
    throw errorWithCause(`gmi(): memory.store did not open: ${messageOf(error)}`, error);
  }
}

export interface AgentCognitiveMemoryOptions {
  /**
   * The agent's persona: its id is the memory's owner (`agentId`), its traits shape encoding, and its
   * `cognitiveMemoryConfig` tunes the manager: `tokenBudget` sets the memory block's section shares (a 0 share turns
   * its section off), and `encoding`, `decay`, `workingMemoryCapacity`, `observer`, `reflector`, `graph`,
   * `infiniteContext` and `recall` reach the manager's config under the same names (`recall` under the agent's own
   * `memory.recall`).
   */
  persona: IPersonaDefinition;
  memory: MemoryConfig;
  /** The memory mechanisms to run; none when undefined. */
  mechanisms?: CognitiveMechanismsConfig;
  /**
   * An embedding manager to use instead of one built from `memory.embedding`
   * (tests, and hosts that own one). The caller keeps ownership: `close()` does not shut it down.
   */
  embeddingManager?: IEmbeddingManager;
  /**
   * The Brain memory files into (`memory.store`, from {@link openAgentMemoryBrain}): the memory hydrates from it and
   * writes each trace to it, and an archive over its adapter keeps a gist's original. The caller closes it, after the
   * memory's `close()`.
   */
  brain?: Brain;
  /**
   * Which of the Brain's rows the manager loads, reads and files (`CognitiveMemoryConfig.rows`): `'mind'` for a souled
   * agent's mind, which files its conversation traces with a filing and reads those alone.
   *
   * @default 'all'
   * @internal
   */
  rows?: 'all' | 'mind';
  /**
   * When the manager loads the Brain's rows (`CognitiveMemoryConfig.hydration`): `'scopes'` loads a scope when a caller
   * asks for it, and never the brain's newest rows at the first read.
   *
   * @default 'brain'
   * @internal
   */
  hydration?: 'brain' | 'scopes';
  /** Optional provider of per-user relationship deltas for consolidation persona drift. */
  getRelationshipDeltas?: CognitiveMemoryConfig['getRelationshipDeltas'];
}

export interface AgentCognitiveMemory {
  manager: CognitiveMemoryManager;
  /**
   * Shuts the manager down and releases the vector store and the embedding
   * manager this builder created. Later calls return the first call's promise.
   */
  close(): Promise<void>;
}

/**
 * A copy of `value` without the keys set to `undefined` or `null`, so a default under such a key is kept; `{}` for a
 * `value` that is itself `undefined` or `null`. JSON has no `undefined`, so a persona read from a file writes an
 * unset key as `null`.
 */
function definedEntries<T extends object>(value: T | null | undefined): Partial<T> {
  if (value == null) return {};
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry != null)) as Partial<T>;
}

/** The text the build embeds once to check the embedding model. */
const PROBE_TEXT = 'cognitive memory embedding check';

/**
 * Embeds {@link PROBE_TEXT} once through the provider and model the embedding
 * manager will call, and fails when the model cannot answer (an Ollama model
 * that was never pulled, a model the provider does not serve) or answers with
 * another size than memory expects. Without this check the build succeeds and
 * memory stays empty: the embedding manager drops each failed or wrong-size
 * vector, the memory store refuses the trace, and the GMI's memory bridge only
 * records a trace warning.
 *
 * @param provider - The provider the embedding manager will call.
 * @param model - The resolved provider and model.
 * @param expected - The vector size memory expects.
 * @param declared - `memory.embedding.dimension`, when set.
 */
async function probeEmbeddingModel(
  provider: IProvider,
  model: ParsedModel,
  expected: number,
  declared: number | undefined,
): Promise<void> {
  const label = `cognitive memory's embedding model '${model.modelId}' on ${model.providerId}`;
  let response: ProviderEmbeddingResponse;
  try {
    response = await provider.generateEmbeddings(model.modelId, [PROBE_TEXT]);
  } catch (error) {
    throw errorWithCause(`gmi(): ${label} failed a test call (memory.embedding): ${messageOf(error)}`, error);
  }
  if (response?.error) {
    throw errorWithCause(`gmi(): ${label} failed a test call (memory.embedding): ${response.error.message}`, response.error);
  }
  const vector = response?.data?.[0]?.embedding;
  const size = Array.isArray(vector) ? vector.length : 0;
  if (size === 0) {
    throw new Error(`gmi(): ${label} returned no vector for a test call (memory.embedding).`);
  }
  if (size !== expected) {
    const expectation =
      declared !== undefined
        ? `memory.embedding.dimension (${declared}) declares ${declared}`
        : `agentos expects ${expected} for this model`;
    throw new Error(`gmi(): ${label} returns ${size} values, while ${expectation}; set memory.embedding.dimension to ${size}.`);
  }
}

/** The embedding manager built for `memory.embedding`, its vectors' size, and the provider and model it embeds with. */
interface BuiltEmbedding {
  manager: IEmbeddingManager;
  dimension: number;
  /** What the manager embeds with; absent for an embedding manager the caller passed, which names none. */
  label?: { provider: string; model: string };
}

async function buildEmbeddingManager(memory: MemoryConfig): Promise<BuiltEmbedding> {
  const target = resolveEmbeddingTarget(memory, process.env);
  let resolved: ResolvedProvider;
  let providerManager: AIModelProviderManager;
  try {
    resolved = resolveProvider(target.providerId, target.modelId);
    providerManager = await createProviderManager(resolved);
  } catch (error) {
    // The chat model may run on the same provider with other credentials; name the memory's.
    throw errorWithCause(
      `gmi(): cognitive memory could not start its embedding provider '${target.providerId}' (memory.embedding): ${messageOf(error)}`,
      error,
    );
  }
  const provider = providerManager.getProvider(resolved.providerId);
  if (!provider) {
    throw new Error(`gmi(): cognitive memory's embedding provider '${resolved.providerId}' is not available (memory.embedding).`);
  }
  await probeEmbeddingModel(provider, resolved, target.dimension, memory.embedding?.dimension);
  const manager = new EmbeddingManager();
  await manager.initialize(
    {
      embeddingModels: [{ modelId: resolved.modelId, providerId: resolved.providerId, dimension: target.dimension, isDefault: true }],
      defaultModelId: resolved.modelId,
      enableCache: true,
    },
    providerManager,
  );
  return { manager, dimension: target.dimension, label: { provider: resolved.providerId, model: resolved.modelId } };
}

/**
 * The manager's recall settings: the persona's `cognitiveMemoryConfig.recall`, under the agent's own `memory.recall`
 * field by field, `budget.totalTokens` included (a field either leaves out or sets to `undefined` or `null` keeps the
 * other's), with the embedding model's label for the capture record. `{}` when there is nothing to set. Both settings
 * are checked first ({@link assertRecallConfig}), so neither is merged unless it is an object.
 */
function recallFor(opts: AgentCognitiveMemoryOptions, embedder: BuiltEmbedding['label']): { recall?: ManagerRecallConfig } {
  const persona = opts.persona.cognitiveMemoryConfig?.recall;
  const own = opts.memory.recall;
  const budget = { ...definedEntries(persona?.budget), ...definedEntries(own?.budget) };
  const recall: ManagerRecallConfig = {
    ...definedEntries(persona),
    ...definedEntries(own),
    ...(Object.keys(budget).length > 0 ? { budget } : {}),
    ...(embedder ? { embedder } : {}),
  };
  return Object.keys(recall).length > 0 ? { recall } : {};
}

function resolveGraphActivation(memory: MemoryConfig): boolean | undefined {
  const value: unknown = memory.graphActivation;
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new TypeError('createAgentCognitiveMemory: memory.graphActivation must be a boolean.');
  }
  return value;
}

function resolveGraphRag(memory: MemoryConfig): MemoryGraphRagConfig | undefined {
  const value: unknown = memory.graphRag;
  if (value === undefined || value === false) return undefined;
  if (value === true) return { enabled: true };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('createAgentCognitiveMemory: memory.graphRag must be a boolean or { enabled, llmInvoker?, topK?, weight?, minRelevance?, includeContext?, queryTimeoutMs? }.');
  }
  const cfg = value as Record<string, unknown>;
  if (typeof cfg.enabled !== 'boolean') {
    throw new TypeError('createAgentCognitiveMemory: memory.graphRag.enabled must be a boolean.');
  }
  if (!cfg.enabled) return undefined;
  if (cfg.llmInvoker !== undefined && typeof cfg.llmInvoker !== 'function') {
    throw new TypeError('createAgentCognitiveMemory: memory.graphRag.llmInvoker must be a function.');
  }
  if (cfg.topK !== undefined && !(typeof cfg.topK === 'number' && Number.isInteger(cfg.topK) && cfg.topK >= 1)) {
    throw new TypeError('createAgentCognitiveMemory: memory.graphRag.topK must be a positive integer.');
  }
  if (cfg.weight !== undefined && !(typeof cfg.weight === 'number' && Number.isFinite(cfg.weight) && cfg.weight >= 0)) {
    throw new TypeError('createAgentCognitiveMemory: memory.graphRag.weight must be a finite number of at least 0.');
  }
  if (cfg.minRelevance !== undefined && !(typeof cfg.minRelevance === 'number' && Number.isFinite(cfg.minRelevance) && cfg.minRelevance >= 0 && cfg.minRelevance <= 1)) {
    throw new TypeError('createAgentCognitiveMemory: memory.graphRag.minRelevance must be a number from 0 to 1.');
  }
  if (cfg.includeContext !== undefined && typeof cfg.includeContext !== 'boolean') {
    throw new TypeError('createAgentCognitiveMemory: memory.graphRag.includeContext must be a boolean.');
  }
  if (
    cfg.queryTimeoutMs !== undefined &&
    !(
      typeof cfg.queryTimeoutMs === 'number' &&
      Number.isFinite(cfg.queryTimeoutMs) &&
      cfg.queryTimeoutMs > 0 &&
      cfg.queryTimeoutMs <= MAX_GRAPH_RAG_QUERY_TIMEOUT_MS
    )
  ) {
    throw new TypeError(
      `createAgentCognitiveMemory: memory.graphRag.queryTimeoutMs must be a positive finite number of at most ${MAX_GRAPH_RAG_QUERY_TIMEOUT_MS}.`,
    );
  }
  return {
    enabled: true,
    ...(cfg.llmInvoker !== undefined ? { llmInvoker: cfg.llmInvoker as MemoryGraphRagConfig['llmInvoker'] } : {}),
    ...(cfg.topK !== undefined ? { topK: cfg.topK as number } : {}),
    ...(cfg.weight !== undefined ? { weight: cfg.weight as number } : {}),
    ...(cfg.minRelevance !== undefined ? { minRelevance: cfg.minRelevance as number } : {}),
    ...(cfg.includeContext !== undefined ? { includeContext: cfg.includeContext as boolean } : {}),
    ...(cfg.queryTimeoutMs !== undefined ? { queryTimeoutMs: cfg.queryTimeoutMs as number } : {}),
  };
}

/**
 * Builds and initialises the cognitive memory manager an agent's GMIs share.
 * Set `memory.consolidation.asyncSupersession.enabled` to false to turn off fact replacement.
 *
 * @param opts - The persona, the memory config, the mechanisms and an optional embedding manager.
 * @returns The manager and a `close()` that releases it.
 * @throws {Error} When the embedding model is missing or unusable (see {@link assertEmbeddingAvailable}),
 *   when its provider has no credentials or fails to start, when a test embedding through it
 *   fails or returns another size than memory expects (skipped for an embedding manager the
 *   caller passes), or when the manager fails to initialise.
 * @throws {RecallOptionError} When the persona's `cognitiveMemoryConfig.recall` or `memory.recall` holds a value of
 *   the wrong kind, before anything is built.
 */
export async function createAgentCognitiveMemory(opts: AgentCognitiveMemoryOptions): Promise<AgentCognitiveMemory> {
  // The recall settings are checked before anything starts: a refused value leaves nothing to close.
  assertRecallConfig(opts.persona.cognitiveMemoryConfig?.recall, 'createAgentCognitiveMemory');
  assertRecallConfig(opts.memory.recall, 'createAgentCognitiveMemory');
  const graphActivation = resolveGraphActivation(opts.memory);
  const graphRag = resolveGraphRag(opts.memory);
  // The archive shares the Brain's adapter and its brain id, as a Brain-backed archive does. Its tables are made first,
  // so a store that cannot take them fails the build before anything else starts.
  const archive = opts.brain ? new SqlStorageMemoryArchive(opts.brain.adapter, opts.brain.features, opts.brain.brainId, { tablePrefix: opts.brain.tablePrefix }) : undefined;
  await archive?.initialize();
  const owned = opts.embeddingManager === undefined;
  const embedding: BuiltEmbedding = opts.embeddingManager
    ? { manager: opts.embeddingManager, dimension: await opts.embeddingManager.getEmbeddingDimension() }
    : await buildEmbeddingManager(opts.memory);

  const storeId = `gmi-memory-${opts.persona.id}`;
  const vectorStoreConfig: InMemoryVectorStoreConfig = {
    id: storeId,
    type: 'in_memory',
    similarityMetric: 'cosine',
    defaultEmbeddingDimension: embedding.dimension,
  };
  const vectorStore = new InMemoryVectorStore();
  await vectorStore.initialize(vectorStoreConfig);
  const knowledgeGraph = opts.brain ? new SqlKnowledgeGraph(opts.brain) : new KnowledgeGraph();
  await knowledgeGraph.initialize();
  const workingMemory = new InMemoryWorkingMemory();
  await workingMemory.initialize(storeId);

  // Canonical trait names (honestyHumility reads as honesty); 0.5 for a trait the persona leaves out.
  const declared = normalizeHexacoTraits(opts.persona.personalityTraits);
  const traits: HexacoTraits = {};
  for (const key of HEXACO_TRAIT_KEYS) traits[key] = declared[key] ?? 0.5;

  const consolidationEnabled = opts.memory.consolidation?.enabled === true;
  if (consolidationEnabled && opts.memory.consolidation?.interval) {
    console.warn(
      `[agentos] gmi(): memory.consolidation.interval ('${opts.memory.consolidation.interval}') is not applied; consolidation runs every hour.`,
    );
  }

  // The persona's memory settings. A field or key the persona leaves undefined, or sets to null as a JSON persona does,
  // keeps the default. The section shares (tokenBudget): a 0 share turns its section off.
  const personaMemory: CognitiveMemoryPersonaConfig = opts.persona.cognitiveMemoryConfig ?? {};
  const personaBudget = personaMemory.tokenBudget;
  const personaTuning: Partial<CognitiveMemoryConfig> = {};
  for (const key of ['encoding', 'decay', 'observer', 'reflector', 'infiniteContext'] as const) {
    const value = personaMemory[key];
    if (value != null) (personaTuning as Record<string, unknown>)[key] = definedEntries(value);
  }
  if (personaMemory.workingMemoryCapacity != null) personaTuning.workingMemoryCapacity = personaMemory.workingMemoryCapacity;

  const config: CognitiveMemoryConfig = {
    workingMemory,
    knowledgeGraph,
    vectorStore,
    embeddingManager: embedding.manager,
    agentId: opts.persona.id,
    traits,
    moodProvider: () => ({ ...NEUTRAL_PAD }),
    featureDetectionStrategy: 'keyword',
    ...personaTuning,
    graph: { backend: 'knowledge-graph', ...definedEntries(personaMemory.graph) },
    ...(personaBudget ? { tokenBudget: definedEntries(personaBudget) } : {}),
    ...(opts.mechanisms ? { cognitiveMechanisms: opts.mechanisms } : {}),
    consolidation: {
      enabled: consolidationEnabled,
      asyncSupersession: { enabled: opts.memory.consolidation?.asyncSupersession?.enabled !== false },
    },
    ...(opts.getRelationshipDeltas ? { getRelationshipDeltas: opts.getRelationshipDeltas } : {}),
    ...(opts.brain ? { brain: opts.brain, archive } : {}),
    ...(opts.rows === 'mind' ? { rows: 'mind' as const } : {}),
    ...(opts.hydration === 'scopes' ? { hydration: 'scopes' as const } : {}),
    ...(opts.memory.persistAccessState === false ? { persistAccessState: false } : {}),
    ...(graphActivation !== undefined ? { enableGraphActivation: graphActivation } : {}),
    ...(graphRag !== undefined ? { graphRag } : {}),
    // The block's budget and the capture (memory.recall), checked again by the manager's initialize().
    ...recallFor(opts, embedding.label),
  };
  const manager = new CognitiveMemoryManager();
  await manager.initialize(config);
  // Listed by its Brain, so a deletion run by another agent on the same store reaches what it keeps of a person.
  const unlist = opts.brain ? registerLiveMemoryManager(manager, opts.brain.coordinationToken) : undefined;

  let closing: Promise<void> | undefined;
  const built: AgentCognitiveMemory = {
    manager,
    close: () =>
      (closing ??= (async () => {
        unlist?.();
        try {
          await manager.shutdown();
        } finally {
          try {
            await vectorStore.shutdown();
          } finally {
            if (owned) await embedding.manager.shutdown?.();
          }
        }
      })()),
  };
  if (embedding.label) builtEmbeddings.set(built, { ...embedding.label });
  return built;
}

/** The provider and model each cognitive memory this module built embeds with; none for a caller's embedding manager. */
const builtEmbeddings = new WeakMap<AgentCognitiveMemory, { provider: string; model: string }>();

/**
 * The provider and model a cognitive memory {@link createAgentCognitiveMemory} built embeds with: what its build
 * resolved, whatever the default provider or the environment say after it. Undefined for one built on an embedding
 * manager the caller passed, which names none.
 *
 * @internal
 */
export function embeddingBuiltFor(memory: AgentCognitiveMemory): { provider: string; model: string } | undefined {
  const label = builtEmbeddings.get(memory);
  return label ? { ...label } : undefined;
}
