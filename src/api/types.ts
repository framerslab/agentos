/**
 * @file types.ts
 * Shared configuration types for the AgentOS high-level Agency API.
 *
 * Defines `BaseAgentConfig` — the unified configuration shape accepted by both
 * `agent()` and `agency()` — together with all supporting sub-config interfaces,
 * event types, callback maps, and the discriminated `AgencyStreamPart` union.
 */

import type { AdaptableToolInput } from './runtime/toolAdapter.js';
import type { SpendBudget, SpendBudgetOptions } from './runtime/spendBudget.js';
import type { SavedPass } from './runtime/savedRun.js';
import type { ICheckpointStore } from '../orchestration/checkpoint/ICheckpointStore.js';
import type { FallbackProviderEntry, FallbackSignal, GenerateTextOptions, HostLLMPolicy } from './generateText.js';
import type { IModelRouter, ModelRouteParams } from '../core/llm/routing/IModelRouter.js';
import type { CognitionConfig, CognitionProfile } from './runtime/gmiCognition.js';
import type { StorageAdapter } from '@framers/sql-storage-adapter';
import type { MemoryRecallConfig } from '../cognition/memory/core/config.js';
import type { ExtractionSetting } from '../cognition/memory/extraction/policy.js';

export type { MemoryRecallConfig };

// ---------------------------------------------------------------------------
// Scalar union literals
// ---------------------------------------------------------------------------

/**
 * Named security tier, ordered from least to most restrictive: `"dangerous"`,
 * `"permissive"`, `"balanced"`, `"strict"`, `"paranoid"`.
 *
 * `security.tier` and `guardrails.tier` accept one. AgentOS ties no policy to
 * any tier and enforces none: no tool, filesystem, network, shell or approval
 * rule changes with the tier. A host that wants tiers maps each one to its own
 * policy, such as a list of guardrail packs.
 */
export type SecurityTier = 'dangerous' | 'permissive' | 'balanced' | 'strict' | 'paranoid';

/**
 * Memory subsystem classification that controls where and how facts are stored.
 *
 * - `"episodic"` — time-ordered conversation events (what happened when).
 * - `"semantic"` — factual knowledge and entity attributes.
 * - `"procedural"` — learned skills and step-by-step procedures.
 * - `"prospective"` — future intentions and pending reminders.
 * - `"relational"` — social/relationship state, trust markers, and shared anchors.
 */
export type MemoryType =
  | 'episodic'
  | 'semantic'
  | 'procedural'
  | 'prospective'
  | 'relational';

/**
 * High-level orchestration strategy for multi-agent runs.
 *
 * - `"sequential"` — agents are called one after another; output of each feeds the next.
 * - `"parallel"` — all agents are invoked concurrently; results are merged.
 * - `"debate"` — agents iteratively argue and refine a shared answer.
 * - `"review-loop"` — one agent produces output, another reviews and requests revisions.
 * - `"hierarchical"` — a coordinator agent dispatches sub-tasks to specialist agents.
 * - `"graph"` — explicit dependency DAG; agents run when all `dependsOn` predecessors complete.
 * - `"panel"` — every seat answers the same prompt on its own model; healthy seats are counted against a quorum and a chair synthesizes (see AgencyOptions.modelPool, chair, panel).
 */
export type AgencyStrategy =
  | 'sequential'
  | 'parallel'
  | 'debate'
  | 'review-loop'
  | 'hierarchical'
  | 'graph'
  | 'panel';

// ---------------------------------------------------------------------------
// Sub-config interfaces
// ---------------------------------------------------------------------------

/**
 * Fine-grained memory configuration.  Pass `true` to `BaseAgentConfig.memory` to
 * enable defaults, or supply this object for explicit control.
 */
export interface MemoryConfig {
  /**
   * Reserved for the conversational extraction pipeline. It has no effect in
   * this release: the agent's memory is built and behaves the same whatever
   * value it holds.
   *
   * @internal
   */
  extraction?: ExtractionSetting;

  /** When `true` in a multi-agent context, all agents share the same memory store. */
  shared?: boolean;
  /** Which memory subsystems to activate. */
  types?: MemoryType[];
  /**
   * Buffer configuration, or a block read once before each default-runtime
   * session send and prepended to its system text. Callback failures warn and
   * skip the block. The callback does not create a memory store.
   */
  working?: {
    /** Whether the working-memory buffer is active. */
    enabled: boolean;
    /** Maximum tokens held in the working-memory window. */
    maxTokens?: number;
    /** Eviction / summarisation strategy identifier. */
    strategy?: string;
  } | (() => string | Promise<string>);
  /**
   * Hourly consolidation and post-turn fact replacement on the GMI runtime.
   * On the GMI path (`agent({ runtime: 'gmi' })`), `enabled: true` starts the memory
   * manager's hourly consolidation cycle and `interval` is not applied (docs/GMI.md,
   * "GMIs from agent()"). `souledAgent()` refuses `enabled: true` on that path. Its mind files only
   * conversation traces. The cycle reads the agent's own user scope and skips conversations for
   * summaries. Only fact replacement can revisit them, and it already runs after turns when enabled.
   */
  consolidation?: {
    /** Whether to start the hourly timer. This does not control fact replacement. */
    enabled: boolean;
    /** Cron-style or ISO-duration interval between consolidation passes (e.g. `"PT1H"`). */
    interval?: string;
    /** A new statement can replace an older name, spouse, home, employer or school. */
    asyncSupersession?: {
      /** Set to false to stop new replacements. Facts already replaced stay replaced. Defaults to true. */
      enabled: boolean;
    };
  };
  /**
   * Embedding model for cognitive memory on the GMI path (`agent({ runtime: 'gmi' })`).
   * Default: the global default provider (`setDefaultProvider`) when agentos has an
   * embedding model for it, else the first of OpenAI, Gemini and Ollama whose
   * OPENAI_API_KEY, GEMINI_API_KEY or OLLAMA_BASE_URL is set, with that provider's
   * default embedding model. Anthropic, Groq, Together AI, xAI, MiniMax and the Claude Code and
   * Gemini CLIs have no embedding models in agentos. `dimension` is required for a model whose
   * dimension agentos does not know. `souledAgent()` takes no default on that path: it does not
   * open unless `provider` is named, nor with a `model` whose `provider:` prefix names another provider.
   */
  embedding?: { provider: string; model?: string; dimension?: number };
  /**
   * Durable memory on the GMI path (`gmi()`, `agent({ runtime: 'gmi' })`): a SQLite file agentos opens, or a host's
   * storage adapter, which agentos never closes. The agent's memory files into a Brain there, under the brain id
   * `brainId`, else `learning.agentKey`, else the soul's id, an archive over the same adapter keeps a gist's original, and the agent's
   * learning store runs on the same adapter. A file is closed by `agent.close()` and opened again by the next session
   * or host call that needs it. One process serves a SQLite file; several processes share a Postgres database, each
   * through an adapter of its own, opened with `typeParsers: { int8: 'number' }`: the store refuses a PostgreSQL adapter
   * that reads BIGINT as text, since a trace's counts and times would load as strings.
   * Needs the learning option on and a key that names the agent's brain: `learning.agentKey`, or, with a soul, the
   * soul's id (its `agentId`, else the slug of its `name`). A `learning.agentKey` you set wins. For durable memory
   * without learning, set `learning: { mode: 'off' }` with a soul that has an id, or `learning: { agentKey, mode: 'off' }`.
   * Without it, memory lives in the process.
   */
  store?: { path: string } | { adapter: StorageAdapter; brainId?: string };
  /**
   * On the GMI path, whether the memory manager keeps each trace's stability,
   * access count, reinforcement interval and next reinforcement time across a
   * restart where its store is durable (`CognitiveMemoryConfig.persistAccessState`).
   * Default `true`; `false` writes and loads them as before, for one release of
   * before-and-after measurement.
   */
  persistAccessState?: boolean;
  /**
   * On the GMI path, enables Layer 1 entity-graph Anderson spreading activation
   * (`CognitiveMemoryConfig.enableGraphActivation`, zero LLM cost). When `true`,
   * traces automatically extract heuristic entities at encode/hydrate time, build
   * scoped `co_occurs` relations in the knowledge graph, and add the sixth
   * `graphActivation` signal (weight 0.10) to retrieval scoring.
   *
   * @default false
   */
  graphActivation?: boolean;
  /**
   * On the GMI path, enables Layer 2 per-scope GraphRAG retrieval
   * (`CognitiveMemoryConfig.graphRag`), stacking cleanly on top of Layer 1
   * (`IMemoryGraph` + `graphActivation`) and `recall.retrieval: 'hybrid'`.
   * Pass `true` for zero-LLM-cost per-scope entity/relationship + community
   * retrieval, or a {@link import('../cognition/memory/retrieval/recall/scopedGraphRag.js').MemoryGraphRagConfig}
   * object to supply an optional LLM invoker and tuning weights.
   *
   * @default false
   */
  graphRag?: boolean | import('../cognition/memory/retrieval/recall/scopedGraphRag.js').MemoryGraphRagConfig;
  /**
   * Recall settings for cognitive memory on the GMI path (`gmi()`, `agent({ runtime: 'gmi' })`):
   * `budget.totalTokens` sizes the memory block (default 6400, preamble included), `capture` sets what a turn
   * records about its recall (default `'metadata'`), `retrieval` sets how a turn finds its memories (default
   * `'dense'`, by meaning; `'hybrid'` adds the turn's exact words and recency, fused into one Relevant Memories
   * section), `order` sets the order the dense leg ranks and cuts its candidates in (default `'cognitive'`, the
   * six-signal score; `'relevance'` ranks on similarity alone with a neutral mood), and `rerank` reranks the
   * recalled memories (default `'none'`; `{ kind: 'local' }` scores with a
   * cross-encoder in the process, `{ kind: 'llm' }` with the host's own model call, which receives the candidates;
   * no remote reranking service is offered for memories). On the GMI path `memoryProviderOptions.tokenBudget` does
   * not size the block. On the default runtime, and on the GMI path with memory off, only `budget.totalTokens` is
   * read: it is the `tokenBudget` handed to `memoryProvider.getContext` when `memoryProviderOptions.tokenBudget` is
   * unset; two different values, `capture`, `retrieval`, `order` or `rerank` are refused at construction.
   */
  recall?: MemoryRecallConfig;
}

/**
 * Retrieval-Augmented Generation configuration.
 *
 * `gmi()` and `agent({ runtime: 'gmi' })` retrieve through `retrievalAugmentor`, the augmentor the host built (the
 * one the full runtime takes as `AgentOSConfig.retrievalAugmentor`), with `topK`. The other fields describe a store
 * and its documents; no runtime builds a retrieval pipeline from them, and a runtime that receives them without an
 * augmentor names `rag` in its construction warning.
 */
export interface RagConfig {
  /**
   * The retrieval augmentor the agent's GMIs retrieve with, on the GMI path: before a turn's first model call the GMI
   * asks it for the context of the turn's text (`retrieveContext`, with `topK`), and the prompt carries what it
   * returns. The host builds it, ingests its documents and shuts it down; the agent shares it between its sessions
   * and never shuts it down. `agent()` on its default runtime and `agency()` do not retrieve.
   */
  retrievalAugmentor?: import('../cognition/rag/IRetrievalAugmentor.js').IRetrievalAugmentor;
  /** Vector store provider and embedding model selection. */
  vectorStore?: {
    /** Provider identifier (e.g. `"pinecone"`, `"weaviate"`, `"in-memory"`). */
    provider: string;
    /** Embedding model used to encode documents and queries. */
    embeddingModel?: string;
  };
  /** Document sources to index on startup. */
  documents?: Array<{
    /** Absolute or relative path to a local file. */
    path?: string;
    /** Remote URL to fetch and index. */
    url?: string;
    /** Loader identifier (e.g. `"pdf"`, `"markdown"`, `"html"`). */
    loader?: string;
  }>;
  /** Graph-based RAG extension (e.g. Microsoft GraphRAG). */
  graphRag?: {
    /** Whether graph-enhanced retrieval is active. */
    enabled: boolean;
    /** Graph store provider identifier. */
    provider?: string;
  };
  /** Enable multimodal document indexing alongside text. */
  multimodal?: {
    /** Index and retrieve image content. */
    images?: boolean;
    /** Index and retrieve audio transcripts. */
    audio?: boolean;
  };
  /** Default number of chunks to retrieve per query. */
  topK?: number;
  /** Minimum cosine-similarity score to include a chunk (0–1). */
  minScore?: number;
  /** Per-agent retrieval overrides in multi-agent contexts. */
  agentAccess?: Record<
    string,
    {
      /** Override `topK` for this specific agent. */
      topK?: number;
      /** Restrict this agent to a subset of named collections. */
      collections?: string[];
    }
  >;
}

/**
 * Capability discovery configuration.
 * Controls whether and how the agent self-discovers tools and extensions at
 * runtime via the `CapabilityDiscoveryEngine`.
 */
export interface DiscoveryConfig {
  /** Whether runtime capability discovery is enabled. */
  enabled: boolean;
  /**
   * Filter by capability kind.
   * @example `['tool', 'skill', 'extension']`
   */
  kinds?: string[];
  /**
   * Discovery aggressiveness profile.
   * - `"aggressive"` — maximise recall; may surface lower-relevance capabilities.
   * - `"balanced"` — default trade-off between precision and recall.
   * - `"precision"` — only surface high-confidence matches.
   */
  profile?: 'aggressive' | 'balanced' | 'precision';
}

/**
 * Structured guardrail configuration: separate input and output guardrail id
 * lists, plus a security tier. A plain `string[]` passed to
 * `BaseAgentConfig.guardrails` is a shorthand for the output list.
 *
 * `agency()` evaluates none of these ids: it reports each one through
 * `on.guardrailResult` with `enforced: false` and passes the text on
 * unchanged. `agent()` on its default runtime does not apply them either, and
 * logs a warning when any is set. `gmi()` and `agent({ runtime: 'gmi' })` with
 * `extensions` read each id as a guard the agent's extension packs must have
 * registered, at the stage its list names: the guard then runs closed with a
 * deadline, and a missing one fails the agent's first turn. Without
 * `extensions` no pack can supply a guard, and the ids are named in the
 * construction warning.
 */
export interface GuardrailsConfig {
  /** Guardrail ids for each prompt `agency()` receives; reported as not enforced. */
  input?: string[];
  /** Guardrail ids for each final answer `agency()` returns; reported as not enforced. */
  output?: string[];
  /** Security tier. Not enforced (see {@link SecurityTier}). */
  tier?: SecurityTier;
}

/**
 * Tool and resource permission fields. AgentOS enforces none of them:
 * `agent()`, `agency()` and its strategies do not apply them. To gate tools,
 * use `hitl.approvals.beforeTool` on `agency()` or an
 * `onBeforeToolExecution` hook.
 */
export interface PermissionsConfig {
  /** Tools the agent is meant to call: `"all"`, or an allow-list of tool names. Not enforced. */
  tools?: 'all' | string[];
  /** Whether the agent is meant to make outbound network requests. Not enforced. */
  network?: boolean;
  /** Whether the agent is meant to read or write files. Not enforced. */
  filesystem?: boolean;
  /** Whether the agent is meant to spawn subprocesses. Not enforced. */
  spawn?: boolean;
  /** Tool names meant to need a human approval before they run. Not enforced: `hitl.approvals.beforeTool` gates tools. */
  requireApproval?: string[];
}

/**
 * Human-in-the-loop (HITL) configuration.
 * Gates specific lifecycle events behind an async approval handler before
 * the agent proceeds.
 */
export interface HitlConfig {
  /**
   * Declarative approval triggers.  All are opt-in; omitting a field means
   * no pause at that lifecycle point.
   */
  approvals?: {
    /**
     * Tool names whose invocations require approval before execution; `'*'`
     * covers every tool. Enforced on every tool loop of a config seat, a
     * pre-built seat that forwards per-call options, a spawned specialist and
     * a nested agency, after `onBeforeToolExecution` has run. A rejection skips
     * the tool and the run goes on; a handler error (a throw, a decision whose
     * `approved` is not a boolean, a failure after the handler answered), or
     * a timeout under `onTimeout: 'error'`, skips that tool and every later
     * one unasked, and rejects the call once the strategy settles, after the
     * run's usage is counted; the model is told only that the approval
     * handler failed. A strategy that fails after it does not replace that
     * error: the strategy's error goes to `on.error`, and with no result
     * returned, that run adds no usage.
     */
    beforeTool?: string[];
    /** Agent names whose invocations require approval before execution. */
    beforeAgent?: string[];
    /** Whether emergent agent creation requires approval. */
    beforeEmergent?: boolean;
    /** Whether returning the final answer requires approval. */
    beforeReturn?: boolean;
    /**
     * Reserved. No strategy asks for a strategy-override approval, so it
     * pauses nothing; like the other triggers, setting it makes `agency()`
     * require a `handler`.
     */
    beforeStrategyOverride?: boolean;
  };
  /**
   * Custom async handler invoked for every approval request.
   * On a `beforeTool` or `beforeReturn` request, the `onTimeout` policy
   * decides when it does not resolve within `timeoutMs`. A `beforeAgent` or
   * `beforeEmergent` request awaits it with no timer.
   */
  handler?: (request: ApprovalRequest) => Promise<ApprovalDecision>;
  /**
   * Maximum milliseconds to wait for the handler on a `beforeTool` or
   * `beforeReturn` request. Defaults to `30_000`.
   */
  timeoutMs?: number;
  /**
   * Policy applied when the handler does not respond within `timeoutMs`
   * (`beforeTool` and `beforeReturn` requests only).
   * - `"reject"` — treat as denied; the action is blocked.
   * - `"approve"` — treat as approved: the post-approval check still runs
   *   (unless `guardrailOverride` is `false`) and can veto the action.
   * - `"error"` — the request fails with an `AgencyConfigError`, and the
   *   call rejects with it (on `beforeTool`, once the strategy settles).
   */
  onTimeout?: 'reject' | 'approve' | 'error';

  /**
   * Run the post-approval check AFTER HITL approval to catch destructive actions.
   *
   * When enabled (default), even after the HITL handler (auto-approve, LLM
   * judge, or human) approves a `beforeTool`, `beforeAgent` or
   * `beforeReturn` request, `agency()` runs the built-in checks named by
   * {@link postApprovalGuardrails} over the tool call's name and arguments,
   * the agent's name and input, or the final text. These are fixed pattern
   * checks inside `agency()`, not guardrail packs. The agent's input is
   * checked as the strategy passes it, other agents' output included under
   * the sequential, graph, review-loop and debate strategies and at the
   * panel's chair, and as the agent receives it, with the approval's
   * `modifications.instructions` that every strategy appends, so
   * instructions a check blocks override the approval. Where the strategy
   * writes more text after the task or after another agent's output, the
   * task and each output are checked on their own too. The final text is
   * checked as the strategy produced it and, when the approval's
   * `modifications.output` replaces it, as the replacement, after the
   * agency's output guardrails have read it; a replacement does not clear a
   * strategy text a check blocks. If a check matches, the approval is
   * overridden: the tool call is skipped, the agent does not run, or the
   * final output is rejected. A `beforeEmergent` approval is not checked.
   *
   * Set to `false` to disable this safety net and give full autonomy to the
   * HITL handler's decision.
   *
   * @default true
   */
  guardrailOverride?: boolean;

  /**
   * Ids of the built-in post-approval checks to run.
   *
   * Only evaluated when {@link guardrailOverride} is not `false`, after the
   * HITL handler approves a `beforeTool`, `beforeAgent` or `beforeReturn`
   * request. Two ids have a check: `code-safety` (destructive commands and
   * statements such as `rm -rf /` and `DROP TABLE`) and `pii-redaction`
   * (unredacted SSNs and card numbers). Any other id passes without a check;
   * the guardrail packs registered with a runtime are not consulted.
   *
   * @default ['pii-redaction', 'code-safety']
   */
  postApprovalGuardrails?: string[];
}

/**
 * Emergent agent configuration.
 * Controls whether the orchestrator may synthesise new specialist agents
 * at runtime to handle tasks not covered by the statically defined roster.
 */
export interface EmergentConfig {
  /** Whether runtime agent synthesis is enabled. */
  enabled: boolean;
  /**
   * Intended scope of synthesised agents: `"session"`, `"agent"` or
   * `"shared"`. `agency()` does not read it: the hierarchical strategy keeps
   * the specialists the manager spawns in the roster of that call alone, and
   * the next call starts from the configured roster, whatever this field
   * names.
   */
  tier?: 'session' | 'agent' | 'shared';
  /** When `true`, a separate judge agent evaluates emergent agents before use. */
  judge?: boolean;
  /**
   * Planner-side configuration for hierarchical strategies that may spawn
   * specialists at runtime. Only consumed when `enabled` is `true` AND the
   * agency strategy is `'hierarchical'`. See {@link EmergentPlannerConfig}.
   */
  planner?: EmergentPlannerConfig;
}

/**
 * Configuration for the `spawn_specialist` tool exposed to hierarchical
 * managers when emergent agent synthesis is enabled. Lets the host bound
 * the manager's freedom to grow the roster mid-run.
 */
export interface EmergentPlannerConfig {
  /**
   * Maximum number of specialists the manager may successfully synthesise
   * per single agency run. Hard cap — `spawn_specialist` calls past this
   * return an error to the manager. Defaults to `5`.
   */
  maxSpecialists?: number;
  /**
   * When `true`, the `spawn_specialist` tool requires a `justification`
   * argument explaining why an existing roster agent cannot handle the
   * task. The justification is carried in the details of the
   * `beforeEmergent` approval request (`checkBeforeEmergentSpawn` in
   * `src/api/runtime/strategies/shared.ts`); the `emergentForge` callback's
   * `ForgeEvent` has no field for it. Defaults to `false`.
   */
  requireJustification?: boolean;
  /**
   * Maximum number of judge LLM calls the spawn pipeline may issue per
   * single agency run. When `judge: true` is set on `EmergentConfig`, every
   * `spawn_specialist` invocation that survives forge validation pays for
   * one judge call; this cap bounds that overhead independently of
   * `maxSpecialists` (rejected spawns also count, since the judge ran).
   *
   * Defaults to `maxSpecialists * 2` when omitted, so a roster of 3
   * synthesised specialists tolerates up to 6 judge calls (3 successful
   * spawns + 3 rejected ones). Set this lower to bound costs more strictly
   * when the manager is suspected of probing the spawn surface.
   *
   * Has no effect when `judge: false`.
   */
  maxJudgeCalls?: number;
  /**
   * Model identifier the judge calls when `EmergentConfig.judge` is `true`.
   * Defaults to a small, cheap model appropriate for the agency's
   * provider:
   * - `openai`     → `gpt-6-luna`
   * - `anthropic`  → `claude-haiku-5-5`
   * - `gemini`     → `gemini-3.8-flash`
   * - `groq`       → `llama-3.3-70b-versatile`
   * - other        → falls back to the agency-level model
   *
   * Override when you want a more capable judge or the small-model
   * default does not exist for your provider.
   */
  judgeModel?: string;
}

/**
 * Voice interface configuration.
 * Activates real-time audio I/O via a streaming or telephony transport.
 */
export interface VoiceConfig {
  /** Whether voice mode is active. */
  enabled: boolean;
  /**
   * Underlying transport mechanism.
   * - `"streaming"` — WebSocket / WebRTC real-time audio.
   * - `"telephony"` — PSTN / SIP integration via a telephony provider.
   */
  transport?: 'streaming' | 'telephony';
  /** Speech-to-text provider identifier (e.g. `"deepgram"`, `"whisper"`). */
  stt?: string;
  /** Text-to-speech provider identifier (e.g. `"elevenlabs"`, `"openai-tts"`). */
  tts?: string;
  /** Voice ID or name to use for TTS synthesis. */
  ttsVoice?: string;
  /** Endpointing strategy identifier for turn detection. */
  endpointing?: string;
  /** Barge-in (interruption) strategy identifier. */
  bargeIn?: string;
  /** Whether multi-speaker diarization is enabled. */
  diarization?: boolean;
  /** BCP-47 language tag for STT and TTS (e.g. `"en-US"`). */
  language?: string;
  /** Provider-specific telephony options passed through opaquely. */
  telephony?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Avatar presentation
// ---------------------------------------------------------------------------

/** Runtime rendering mode for avatar presentation. */
export type AvatarRuntimeMode =
  | 'static_portrait'
  | 'sprite_sheet'
  | 'rive_rig'
  | 'live2d_rig'
  | 'spine_rig'
  | 'video_loop'
  | 'phaser_sprite_actor';

/** Required and optional visual anchor assets (URLs). */
export interface AvatarAnchorAssets {
  /** Primary neutral portrait — required. */
  neutralPortrait: string;
  /** Expression variant sheet. */
  expressionSheet?: string;
  /** Full-body reference. */
  fullBody?: string;
  /** Additional portrait angles/expressions. */
  additionalPortraits?: string[];
}

/** Same character projected into a different visual style. */
export interface AvatarStyleProjection {
  /** Style name: 'photoreal', 'anime', 'pixel', 'geometric', etc. */
  style: string;
  /** Anchor assets in this style. */
  anchors: AvatarAnchorAssets;
}

/** Thresholds for detecting identity drift across regenerations. */
export interface AvatarDriftGuard {
  faceSimilarity?: number;
  silhouetteSimilarity?: number;
  paletteSimilarity?: number;
}

/** State inputs that drive avatar animation — populated by AgentOS systems. */
export interface AvatarBindingInputs {
  /** Whether the agent is currently speaking (from VoicePipeline). */
  speaking?: boolean;
  /** Discrete emotion label (from MoodEngine PAD mapping). */
  emotion?: string;
  /** Emotion intensity 0-1 (from MoodEngine). */
  intensity?: number;
  /** Stress level 0-1 (from MoodEngine). */
  stress?: number;
  /** Anger level 0-1 (from MoodEngine). */
  anger?: number;
  /** Affection level 0-1 (from RelationshipEngine). */
  affection?: number;
  /** Trust level 0-1 (from RelationshipEngine). */
  trust?: number;
  /** Relationship warmth 0-1 (from RelationshipEngine). */
  relationshipWarmth?: number;
  /** Continuous PAD coordinate driving mood metrics and media resolution. */
  pad?: import('../io/avatar/moodMedia.js').MoodPadPoint;
  /** Active visual asset resolved from the avatar's mood-to-media manifest. */
  activeMedia?: import('../io/avatar/moodMedia.js').ResolvedMoodMedia;
}

/** Rive-specific artboard and state machine configuration. */
export interface AvatarRiveProfile {
  /** Rive file URL. */
  src: string;
  /** Artboard name within the Rive file. */
  artboard: string;
  /** State machine name. */
  stateMachine: string;
  /** Maps AvatarBindingInputs keys to Rive input names. */
  emotionInputMap?: Record<string, string>;
  /** Lip sync mode. */
  lipSyncMode?: 'none' | 'simple_open_close' | 'volume_reactive' | 'phoneme_groups';
}

/** Sprite sheet animation configuration. */
export interface AvatarSpriteProfile {
  /** Sprite sheet image URL. */
  sheetUrl: string;
  /** Width of each frame in pixels. */
  frameWidth: number;
  /** Height of each frame in pixels. */
  frameHeight: number;
  /** Named animations mapped to frame index arrays. */
  animations: Record<string, number[]>;
  /** Frames per second. */
  fps?: number;
}

/** Identity descriptors used to generate avatar images. */
export interface AvatarIdentityDescriptor {
  /** Character display name rendered on portraits. */
  displayName: string;
  /** Rough age bracket for body/face proportions. */
  ageBand: 'child' | 'teen' | 'young_adult' | 'adult' | 'elder';
  /** Free-text body shape hint (e.g. "athletic", "stocky"). */
  bodyType?: string;
  /** Detailed face description for the image generator prompt. */
  faceDescriptor: string;
  /** Hair colour, style, and length. */
  hairDescriptor?: string;
  /** Skin tone / texture descriptor. */
  skinDescriptor?: string;
  /** Scars, tattoos, birthmarks, prosthetics, etc. */
  distinguishingFeatures?: string;
  /** Art style notes (e.g. "anime cel-shaded", "photorealistic"). */
  styleNotes?: string;
}

/** Complete avatar identity with generated assets and face embedding. */
export interface AvatarIdentityPackage {
  /** Unique identifier for this package instance. */
  id: string;
  /** Character this identity belongs to. */
  characterId: string;
  /** Source identity descriptors used to generate images. */
  identity: AvatarIdentityDescriptor;
  /** Canonical anchor images for identity consistency. */
  anchors: {
    /** Neutral-expression portrait used as the drift-guard reference. */
    neutralPortrait: string;
    /** Emotion → image URL map (e.g. "happy" → url). */
    expressionSheet?: Record<string, string>;
    /** Emotion → animated emote URL map. */
    animatedEmotes?: Record<string, string>;
    /** Full-body reference image. */
    fullBody?: string;
    /** Extra angle reference images. */
    additionalAngles?: string[];
  };
  /** Structured mood-to-image/video media manifest normalized from anchors and pipeline outputs. */
  moodMedia?: import('../io/avatar/moodMedia.js').MoodMediaManifest;
  /** 512-dim face embedding extracted from the neutral portrait. */
  faceEmbedding?: number[];
  /** Drift detection thresholds for regeneration gating. */
  driftGuard: {
    /** Minimum cosine similarity to anchor embedding. */
    faceSimilarity: number;
    /** Whether to reject images below the similarity threshold. */
    rejectBelowThreshold: boolean;
    /** Maximum attempts per image (draws in all, the first included) when its face drifts too far. */
    maxRegenerationAttempts: number;
  };
  /** Image generation parameters for reproducibility. */
  generationConfig: {
    /** Model identifier (e.g. "flux-schnell"). */
    baseModel: string;
    /** Provider (e.g. "replicate", "stability"). */
    provider: string;
    /** Random seed for reproducible output. */
    seed?: number;
    /** Negative prompt to avoid unwanted artefacts. */
    negativePrompt?: string;
    /** Named style preset (provider-specific). */
    stylePreset?: string;
  };
  /** ISO-8601 creation timestamp. */
  createdAt: string;
  /** ISO-8601 last-updated timestamp. */
  updatedAt: string;
}

/** Avatar configuration — optional on BaseAgentConfig. */
export interface AvatarConfig {
  /** Enable avatar presentation. */
  enabled: boolean;
  /** Which rendering mode the consuming app should use. */
  runtimeMode: AvatarRuntimeMode;
  /** Canonical identity assets (URLs). */
  anchors: AvatarAnchorAssets;
  /** Same character in alternate visual styles. */
  styleProjections?: AvatarStyleProjection[];
  /** Identity consistency thresholds. */
  driftGuard?: AvatarDriftGuard;
  /** Rive-specific config (when runtimeMode is 'rive_rig'). */
  riveProfile?: AvatarRiveProfile;
  /** Sprite sheet config (when runtimeMode is 'sprite_sheet'). */
  spriteProfile?: AvatarSpriteProfile;
  /** Generated identity package with anchor images and face embedding. */
  identityPackage?: AvatarIdentityPackage;
  /** Explicit mood-to-image/video media manifest (takes precedence over anchors if supplied). */
  moodMedia?: import('../io/avatar/moodMedia.js').MoodMediaManifest;
}

/**
 * Provenance and audit-trail configuration for the public {@link agency} API.
 * Records a cryptographic chain of custody for every agent action.
 *
 * Note: the internal `SignedEventLedger` config (at
 * `src/safety/provenance/types.ts`) has a different shape (signature mode,
 * hash algorithm, key source, anchor target). The agency-level config below
 * is intentionally narrower; the runtime translates it into the internal
 * config when it instantiates the ledger.
 */
export interface AgencyProvenanceConfig {
  /** Whether provenance recording is active. */
  enabled: boolean;
  /** Append each record to a hash chain for tamper detection. */
  hashChain?: boolean;
  /** Flags controlling which events are included in the provenance log. */
  record?: Record<string, boolean>;
  /**
   * Export format for the provenance ledger.
   * - `"jsonl"` — newline-delimited JSON written to a local file.
   * - `"otlp"` — OpenTelemetry Protocol export to a collector.
   * - `"solana"` — on-chain anchor commitment via the Wunderland SOL integration.
   */
  export?: 'jsonl' | 'otlp' | 'solana';
}

/**
 * @deprecated Use {@link AgencyProvenanceConfig}. Kept as an alias so existing
 * callers continue to compile; will be removed in a future major version.
 */
export type ProvenanceConfig = AgencyProvenanceConfig;

/**
 * Observability and telemetry configuration.
 */
export interface ObservabilityConfig {
  /** Minimum log severity to emit. */
  logLevel?: 'silent' | 'error' | 'info' | 'debug';
  /** Whether to emit structured trace events for every agent lifecycle step. */
  traceEvents?: boolean;
  /** Durable usage ledger options (provider-defined; pass-through). */
  usageLedger?: unknown;
  /** OpenTelemetry integration. */
  otel?: {
    /** Whether OTEL span export is enabled. */
    enabled: boolean;
  };
}

/**
 * Resource limits applied to the entire agency run.
 * The `onLimitReached` policy determines whether a breach is fatal.
 */
export interface ResourceControls {
  /**
   * Total tokens across all agents and steps. With 'error', the next model
   * call is refused once the run has used more than this many tokens.
   * The lightweight `agent()` helper maps this to a per-call completion-token
   * cap (`maxTokens`) instead of the run total.
   */
  maxTotalTokens?: number;
  /** With 'error', stop after spending more than this many dollars. Use `budget` to check estimates before spending. */
  maxCostUSD?: number;
  /**
   * Elapsed milliseconds, checked when the run ends. The lightweight
   * `agent()` helper maps this to a per-call request timeout
   * (`requestTimeout`) instead of the whole-run budget.
   */
  maxDurationMs?: number;
  /** Maximum number of agent invocations, checked when the run ends. */
  maxAgentCalls?: number;
  /** @deprecated Unused. Set `maxSteps` on each seat. */
  maxStepsPerAgent?: number;
  /** @deprecated Unused. Set `emergent.planner.maxSpecialists` on the agency. */
  maxEmergentAgents?: number;
  /**
   * Maximum number of retries when structured output validation fails.
   *
   * When `agency({ output: someZodSchema })` is set and the LLM returns text
   * that does not parse or validate against the schema, the agency will
   * retry the generation up to this many times, each time appending an
   * error feedback hint to the prompt so the model can self-correct.
   * `agent({ responseSchema })` reads the same setting for `generate()`
   * (`agent()` does not apply `output`; it warns at construction). The
   * retry runs under `generate()` and a session's `send()`; `stream()` and a
   * session's `stream()` finalize the one run they streamed. A final
   * text that a `beforeReturn` approval replaced with a different one is not
   * retried: the replacement is returned, with `parsed` undefined when it
   * does not match. A replacement equal to the strategy's text counts as an
   * approval without modifications, and is retried as that is.
   *
   * Defaults to `1` (one extra attempt = two total calls). Set to `0` to
   * disable retries entirely.
   * Also used by `agent().generate()` with `responseSchema`, on both runtimes.
   * A session's `send()` takes its own `maxValidationRetries` on both
   * runtimes, defaulting to 0. On the GMI runtime the repairs of `generate()`
   * and of a schema send are further steps of the call's one turn.
   */
  maxValidationRetries?: number;
  /**
   * 'error' throws AgencyConfigError at a breach. The agency checks its totals
   * before starting, the run's tokens and cost before each model call and
   * all limits at the end. Calls already in flight can finish.
   * 'warn' or no policy calls `on.limitReached` and continues.
   * 'stop' behaves like 'warn' and is kept for old callers.
   */
  onLimitReached?: 'warn' | 'error' | 'stop';
}

// ---------------------------------------------------------------------------
// HITL request / decision types
// ---------------------------------------------------------------------------

/**
 * A pending approval request raised by the HITL subsystem.
 * Passed to `HitlConfig.handler` and emitted on the `approvalRequested` callback.
 */
export interface ApprovalRequest {
  /** Unique identifier for this approval request. */
  id: string;
  /**
   * What kind of action is awaiting approval.
   *
   * - `"tool"` — a tool invocation.
   * - `"agent"` — an agent invocation.
   * - `"emergent"` — synthesis of a new runtime agent.
   * - `"output"` — the final answer before returning to the caller.
   * - `"strategy-override"` — reserved; nothing raises it (see `beforeStrategyOverride`).
   */
  type: 'tool' | 'agent' | 'emergent' | 'output' | 'strategy-override';
  /** Name of the agent that triggered the approval request. */
  agent: string;
  /** Short action label (e.g. tool or agent name). */
  action: string;
  /** Human-readable description of what is being approved. */
  description: string;
  /** Structured details about the pending action (tool args, agent config, etc.). */
  details: Record<string, unknown>;
  /**
   * Run context. A `beforeReturn` (`"output"`) request fills it from the
   * result it approves: its agent calls, token total and cost, and the
   * milliseconds since the call started. With a checkpoint store, each reader
   * gets a copy of the records at the time of the request. Otherwise an
   * `"agent"` or `"emergent"` request carries zeros and a copy of the list of
   * calls completed when the request was made. Under `parallel` this list is
   * empty. A `"tool"` request carries no agent calls and zeros.
   */
  context: {
    /** Agent call records (see above for which requests carry them). */
    agentCalls: AgentCallRecord[];
    /** Total tokens of the result, on a `beforeReturn` request; `0` on the others. */
    totalTokens: number;
    /** Total cost in USD of the result, on a `beforeReturn` request; `0` on the others. */
    totalCostUSD: number;
    /** Milliseconds since the call started, on a `beforeReturn` request; `0` on the others. */
    elapsedMs: number;
  };
}

/**
 * The resolved decision returned by `HitlConfig.handler`.
 */
export interface ApprovalDecision {
  /** Whether the action was approved. */
  approved: boolean;
  /** Optional human-provided rationale for the decision. */
  reason?: string;
  /**
   * Optional changes the approver asks for, read only when `approved` is
   * `true`: `output` on a `beforeReturn` approval and `instructions` on a
   * `beforeAgent` approval. `toolArgs` is never applied.
   */
  modifications?: {
    /**
     * Not applied. The `beforeTool` approval gate approves or refuses the
     * arguments `onBeforeToolExecution` left, and it refuses an approval that
     * carries `toolArgs` (anything but `undefined` or `null`), so the call is
     * skipped rather than run with the arguments the approver meant to
     * replace. Rewrite arguments in that hook, which runs first.
     */
    toolArgs?: unknown;
    /**
     * Replaces the final text, on a `beforeReturn` approval. The replacement
     * goes through the agency's output guardrails and the post-approval check
     * first, and one the check blocks is refused as a blocked final text is.
     * It does not clear a strategy text the check blocks: the check reads
     * that text beside the replacement, since `stream()` has streamed it
     * before the approval is asked for and the call records of sequential,
     * graph and review-loop still hold it, so a replacement that sanitizes it
     * is refused too.
     * With the agency's `output` schema, `parsed` is read from the
     * replacement; one that does not match the schema is returned with
     * `parsed` undefined, and `generate()` does not run the strategy again.
     * A replacement equal to the strategy's text (the text handed back
     * unedited) counts as an approval without modifications: under
     * `generate()` a text that does not match is retried, and the approval is
     * asked for the new one; `stream()` runs no validation retry.
     * Without the schema, a replacement that changes the text leaves
     * `parsed` undefined.
     */
    output?: string;
    /**
     * Added to the input of the agent a `beforeAgent` approval lets run, under
     * every strategy. The post-approval check reads that input with them.
     */
    instructions?: string;
  };
}

// ---------------------------------------------------------------------------
// Agent call record
// ---------------------------------------------------------------------------

/**
 * A complete record of a single agent invocation within an agency run.
 * Appended to `GenerateTextResult.agentCalls` and surfaced in `ApprovalRequest.context`.
 */
export interface AgentCallRecord {
  /** Name of the agent that was invoked. */
  agent: string;
  /**
   * The text the agent was sent: the input the strategy built for it, with a
   * `beforeAgent` approval's `modifications.instructions` appended when the
   * approval carried them.
   */
  input: string;
  /** Final text output produced by the agent. */
  output: string;
  /** Ordered list of tool invocations made during this call. */
  toolCalls: Array<{
    /** Tool name. */
    name: string;
    /** Arguments supplied by the model. */
    args: unknown;
    /** Return value from the tool (present on success). */
    result?: unknown;
    /** Error message if the tool failed. */
    error?: string;
  }>;
  /** Guardrail evaluation results for this agent call. */
  guardrailResults?: Array<{
    /** Guardrail identifier. */
    id: string;
    /** Whether the guardrail check passed. */
    passed: boolean;
    /** Action taken by the guardrail (e.g. `"allow"`, `"block"`, `"redact"`). */
    action: string;
  }>;
  /** Token usage for this individual agent call. */
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    /** Cost in USD for this call, when available. */
    costUSD?: number;
    /**
     * Tokens served from the provider's prompt-prefix cache for this call.
     * Undefined when the provider does not report cache usage.
     */
    cacheReadTokens?: number;
    /**
     * Tokens written as a new prompt-prefix cache entry for this call.
     * Undefined when the provider does not report cache usage.
     */
    cacheCreationTokens?: number;
    /**
     * Of `cacheCreationTokens`, the tokens written with the provider's longer cache lifetime (Anthropic's 1 hour,
     * OpenAI's 12 hours), billed at its higher write rate. Undefined when the provider does not split its writes.
     */
    cacheCreationExtendedTokens?: number;
  };
  /** Wall-clock milliseconds for this agent call. */
  durationMs: number;
  /** Provider that answered this call, when the seat's result reported one. */
  provider?: string;
  /** Model that answered this call, when reported. */
  model?: string;
  /** The seat's finish reason, when reported. */
  finishReason?: string;
  /** The seat's failover trail, when its call allowed failover. */
  fallback?: FallbackSignal;
  /** Whether this agent was synthesised at runtime by the emergent subsystem. */
  emergent?: boolean;
}

// ---------------------------------------------------------------------------
// Callback event types
// ---------------------------------------------------------------------------

/** Emitted immediately before an agent begins processing its input. */
export interface AgentStartEvent {
  /** With a checkpoint store, the id of the run about to start or resume. */
  runId?: string;
  /** Agent name. */
  agent: string;
  /** Input text provided to the agent. */
  input: string;
  /** Unix timestamp in milliseconds. */
  timestamp: number;
}

/** Emitted after an agent has produced its final output. */
export interface AgentEndEvent {
  /** Agent name. */
  agent: string;
  /** Final text output. */
  output: string;
  /** Wall-clock duration of the agent call. */
  durationMs: number;
  /** Unix timestamp in milliseconds. */
  timestamp: number;
}

/** Emitted when the orchestrator routes control from one agent to another. */
export interface HandoffEvent {
  /** Name of the agent relinquishing control. */
  fromAgent: string;
  /** Name of the agent receiving control. */
  toAgent: string;
  /** Human-readable explanation of why the handoff occurred. */
  reason: string;
  /** Unix timestamp in milliseconds. */
  timestamp: number;
}

/** Emitted each time an agent invokes a tool. */
export interface ToolCallEvent {
  /** Agent name that issued the tool call. */
  agent: string;
  /** Tool name. */
  toolName: string;
  /** Arguments passed to the tool. */
  args: unknown;
  /** Unix timestamp in milliseconds. */
  timestamp: number;
}

/** Emitted when the emergent agent subsystem synthesises or attempts to synthesise a new agent. */
export interface ForgeEvent {
  /** Name assigned to the newly synthesised agent. */
  agentName: string;
  /** System instructions generated for the emergent agent. */
  instructions: string;
  /** Whether the forge was approved (relevant when `HitlConfig.approvals.beforeEmergent` is set). */
  approved: boolean;
  /** Unix timestamp in milliseconds. */
  timestamp: number;
}

/** Emitted after a guardrail has evaluated an input or output. */
export interface GuardrailEvent {
  /** Agent name whose content was evaluated. */
  agent: string;
  /** Guardrail identifier. */
  guardrailId: string;
  /** Whether the guardrail check passed. */
  passed: boolean;
  /**
   * Whether the guardrail was actually evaluated/enforced.
   * When `false`, the guardrail infrastructure was loaded but the individual
   * guard was not wired — the `passed` value is a default, not an evaluation result.
   */
  enforced?: boolean;
  /** Action taken by the guardrail (e.g. `"allow"`, `"block"`, `"redact"`). */
  action: string;
  /** Human-readable reason for the guardrail action. */
  reason?: string;
  /** Unix timestamp in milliseconds. */
  timestamp: number;
}

/**
 * Emitted when the post-approval check overrides an HITL approval.
 *
 * This event fires after the HITL handler (auto-approve, LLM judge, or
 * human) approved a tool call, an agent run or the final output, and a
 * built-in check named in `postApprovalGuardrails` matched and vetoed it.
 */
export interface GuardrailHitlOverrideEvent {
  /** The id of the check that triggered the override. */
  guardrailId: string;
  /** Human-readable reason for the override. */
  reason: string;
  /** What was blocked: the tool's name, `agent:<name>` for an agent run, or `return` for the final output. */
  toolName: string;
  /** Unix timestamp in milliseconds. */
  timestamp: number;
}

/** Emitted when a `ResourceControls` limit is reached. */
export interface LimitEvent {
  /** Name of the metric that was breached (e.g. `"maxTotalTokens"`). */
  metric: string;
  /** Observed value at the time of the breach. */
  value: number;
  /** Configured limit that was exceeded. */
  limit: number;
  /** Unix timestamp in milliseconds. */
  timestamp: number;
}

/**
 * Discriminated union of all structured trace events emitted by the agency run.
 * Collected in `GenerateTextResult.trace` and emitted via `AgencyCallbacks`.
 */
export type AgencyTraceEvent =
  | AgentStartEvent
  | AgentEndEvent
  | HandoffEvent
  | ToolCallEvent
  | ForgeEvent
  | GuardrailEvent
  | LimitEvent;

// ---------------------------------------------------------------------------
// Callback map
// ---------------------------------------------------------------------------

/**
 * Event callbacks registered on `BaseAgentConfig.on`. Each returns `void`.
 * An agency runs every one inside a try/catch, whichever part of a run fires
 * it (the agency, its strategy, a tool approval or a HITL check): a callback
 * that throws, or an async one whose promise rejects, is written through the
 * host's logger as `agency.callback_failed`, with the callback's name and the
 * error's listed type and code, never its message, and never
 * fails the call, changes what it returns or leaves a rejection unhandled. An
 * agency reads each one from the `on` object when the run fires it, and none
 * when it is built, so a callback set, replaced or deleted there after
 * `agency()` returns is the one that runs, and a getter there that throws is
 * written as a callback that throws is, at its event.
 */
export interface AgencyCallbacks {
  /** Called immediately before an agent starts. */
  agentStart?: (e: AgentStartEvent) => void;
  /** Called after an agent produces its final output. */
  agentEnd?: (e: AgentEndEvent) => void;
  /** Called when control is handed off between agents. */
  handoff?: (e: HandoffEvent) => void;
  /** Called when an agent invokes a tool. */
  toolCall?: (e: ToolCallEvent) => void;
  /** Called when an unhandled error occurs inside an agent. */
  error?: (e: { agent: string; error: Error; timestamp: number }) => void;
  /** Called when the emergent subsystem forges a new agent. */
  emergentForge?: (e: ForgeEvent) => void;
  /** Called after a guardrail evaluates an input or output. */
  guardrailResult?: (e: GuardrailEvent) => void;
  /** Called when a resource limit is reached. */
  limitReached?: (e: LimitEvent) => void;
  /** Called when an approval request is raised. */
  approvalRequested?: (e: ApprovalRequest) => void;
  /** Called after an approval decision is resolved. */
  approvalDecided?: (e: ApprovalDecision) => void;
  /**
   * Called when the post-approval check overrides an HITL approval: a tool
   * call, an agent run or the final output was approved, and a built-in
   * check matched and vetoed it.
   */
  guardrailHitlOverride?: (e: GuardrailHitlOverrideEvent) => void;
}

// ---------------------------------------------------------------------------
// Agency stream parts
// ---------------------------------------------------------------------------

/**
 * Discriminated union of all streaming events emitted by an `agency()` stream.
 * A superset of the base `StreamPart` type — includes all text/tool events
 * plus agency-level lifecycle events and the finalized post-processing snapshot.
 *
 * `text` parts are low-latency raw stream chunks. The finalized approved answer
 * is surfaced separately through the `final-output` part, `AgencyStreamResult.text`,
 * and `AgencyStreamResult.finalTextStream`.
 */
export type AgencyStreamPart =
  | { type: 'text'; text: string; agent?: string }
  | { type: 'tool-call'; toolName: string; args: unknown; agent?: string }
  | { type: 'tool-result'; toolName: string; result: unknown; agent?: string }
  | { type: 'error'; error: Error; agent?: string }
  | { type: 'agent-start'; agent: string; input: string }
  | { type: 'agent-end'; agent: string; output: string; durationMs: number }
  | { type: 'agent-handoff'; fromAgent: string; toAgent: string; reason: string }
  | { type: 'strategy-override'; original: string; chosen: string; reason: string }
  | { type: 'emergent-forge'; agentName: string; instructions: string; approved: boolean }
  | {
      type: 'guardrail-result';
      agent: string;
      guardrailId: string;
      passed: boolean;
      action: string;
    }
  | { type: 'approval-requested'; request: ApprovalRequest }
  | { type: 'approval-decided'; requestId: string; approved: boolean }
  | {
      type: 'final-output';
      text: string;
      usage: {
        promptTokens: number;
        completionTokens: number;
        totalTokens: number;
        costUSD?: number;
        cacheReadTokens?: number;
        cacheCreationTokens?: number;
        cacheCreationExtendedTokens?: number;
      };
      agentCalls: AgentCallRecord[];
      parsed?: unknown;
      durationMs: number;
      /** The seating that served the run, when a pool seated it. */
      seating?: SeatingRecord;
      /** A panel's seat records, on a panel run. */
      seats?: PanelSeatRecord[];
      /** A panel's chair record, on a panel run with a chair. */
      chair?: PanelSeatRecord;
      /** The quorum a panel reached, on a panel run. */
      quorum?: PanelQuorumRecord;
    }
  | { type: 'permission-denied'; agent: string; action: string; reason: string };

/**
 * Internal stream result shape returned by compiled agency strategies.
 *
 * Strategy compilers may return only the live iterables plus aggregate promises.
 * The outer `agency()` wrapper can enrich this into the public
 * {@link AgencyStreamResult}.
 *
 * This type exists for strategy authors. Most external callers should consume
 * {@link AgencyStreamResult} from `agency().stream(...)` instead.
 */
export interface CompiledStrategyStreamResult {
  /** Raw live text chunks from the strategy. */
  textStream?: AsyncIterable<string>;
  /** Structured live stream parts from the strategy. */
  fullStream?: AsyncIterable<AgencyStreamPart>;
  /** Final raw text assembled by the strategy, when available. */
  text?: Promise<string>;
  /**
   * The answer `generate()` would return when it differs from the streamed text.
   * Sequential and graph stream every seat's text and resolve this promise with
   * the last seat's answer before the agency's final checks.
   */
  answer?: Promise<string>;
  /** Aggregate usage for the strategy run, when available. */
  usage?: Promise<{
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    costUSD?: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    cacheCreationExtendedTokens?: number;
  }>;
  /** Final per-agent ledger for the strategy run, when available. */
  agentCalls?: Promise<AgentCallRecord[]>;
  /**
   * The strategy's whole result, when it has more than text, usage and
   * agent calls (a panel's ledger). The agency wrapper merges it into the
   * finalized result.
   */
  result?: Promise<Record<string, unknown>>;
}

/**
 * Public stream result returned by `agency().stream(...)`.
 *
 * This exposes both low-latency raw streaming and finalized post-processing
 * results so callers can choose the right trade-off for their UI or runtime.
 *
 * Prefer:
 * - `textStream` for raw token-by-token UX
 * - `fullStream` for structured lifecycle events
 * - `text` or `finalTextStream` for the finalized approved answer
 *
 * `textStream` may differ from the finalized answer when output guardrails or
 * `beforeReturn` HITL rewrite the result. `finalTextStream` and `text` always
 * reflect the finalized post-processing output.
 *
 * @example
 * ```ts
 * const stream = team.stream('Summarize HTTP/3 rollout risks.');
 *
 * for await (const chunk of stream.textStream) {
 *   process.stdout.write(chunk); // raw live output
 * }
 *
 * for await (const approved of stream.finalTextStream) {
 *   console.log('Approved answer:', approved);
 * }
 *
 * console.log(await stream.agentCalls);
 * console.log(await stream.text);
 * ```
 *
 * @typeParam R - The finalized result type `result` resolves to: {@link PanelResult} for a `panel` agency.
 */
export interface AgencyStreamResult<R extends AgencyResult = AgencyResult> {
  /** With a checkpoint store, the run's id as soon as `stream()` returns. */
  runId?: string;
  /** Raw live text chunks from the underlying strategy. */
  textStream: AsyncIterable<string>;
  /**
   * Structured live + finalized event stream.
   *
   * This includes raw text/tool/lifecycle events and also the finalized
   * `final-output` event after post-processing completes.
   */
  fullStream: AsyncIterable<AgencyStreamPart>;
  /** Finalized scalar text after guardrails, HITL, and parsing hooks. */
  text: Promise<string>;
  /** Final aggregate usage for the streamed run. */
  usage: Promise<{
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    costUSD?: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    cacheCreationExtendedTokens?: number;
  }>;
  /** Final per-agent execution ledger for the streamed run. */
  agentCalls: Promise<AgentCallRecord[]>;
  /**
   * Final structured payload. Sequential and graph parse the last seat's
   * answer. With output guardrails or final approval, they parse the checked
   * text instead if it lacks the whole answer. Other strategies parse the finalized text.
   * A `beforeReturn` replacement takes precedence in every strategy. Resolves
   * to `undefined` without a schema or when the answer does not match it.
   * A stream runs no validation retry.
   */
  parsed: Promise<unknown>;
  /**
   * Finalized approved-only text stream.
   *
   * Unlike `textStream`, this yields only the post-guardrail/post-HITL answer.
   * For most runs it emits a single finalized chunk.
   */
  finalTextStream: AsyncIterable<string>;
  /**
   * The finalized result with its ledger, the same object `generate()` would
   * return. Optional on the interface, so an object typed as it before this
   * member existed still compiles; `AgencyInstance.stream()` returns it required.
   */
  result?: Promise<R>;
}

// ---------------------------------------------------------------------------
// Base stream result (shared surface for single-agent and multi-agent)
// ---------------------------------------------------------------------------

/**
 * Minimal stream result surface shared by both single-agent (`streamText`)
 * and multi-agent (`agency().stream()`) returns.
 *
 * Single agents return a {@link StreamTextResult} (from `streamText.ts`) which
 * has additional fields like `toolCalls`. Agencies return an
 * {@link AgencyStreamResult} which adds `agentCalls`, `parsed`, and
 * `finalTextStream`. Both are structurally assignable to this base type.
 *
 * The {@link Agent} interface uses this as the `stream()` return type so that
 * callers can swap between `agent()` and `agency()` without changing call
 * sites. Callers that need the richer surface should narrow to the concrete
 * sub-type.
 */
export interface AgentStreamResult {
  /** Async iterable yielding raw text chunks. */
  textStream: AsyncIterable<string>;
  /** Async iterable yielding all stream events (shape varies by implementation). */
  fullStream: AsyncIterable<unknown>;
  /** Resolves to the fully assembled text when the stream completes. */
  text: Promise<string>;
  /** Resolves to aggregated token usage when the stream completes. */
  usage: Promise<unknown>;
}

// ---------------------------------------------------------------------------
// Agent / Agency interfaces
// ---------------------------------------------------------------------------

/**
 * A stateful agent instance. Returned by both `agent()` and `agency()`.
 * The `agency()` variant additionally coordinates multiple underlying agents.
 *
 * The interface is intentionally minimal so that an `agency()` return value
 * is a drop-in replacement for an `agent()` return value -- callers can
 * swap between single-agent and multi-agent without changing call sites.
 *
 * @example
 * ```ts
 * // Single agent:
 * const solo = agent({ provider: 'openai', model: 'gpt-6.2-sol', instructions: 'Be helpful.' });
 * const result = await solo.generate('Hello!');
 *
 * // Multi-agent agency (same interface):
 * const team = agency({
 *   provider: 'openai',
 *   model: 'gpt-6.2-sol',
 *   agents: { a: { instructions: 'Research.' }, b: { instructions: 'Write.' } },
 * });
 * const teamResult = await team.generate('Summarise AI research.');
 *
 * // Both can be used interchangeably:
 * async function run(a: Agent) { return a.generate('Task'); }
 * await run(solo);
 * await run(team);
 * ```
 *
 * @see {@link Agency} -- type alias confirming structural equivalence.
 */
export interface Agent {
  /**
   * Generates a single reply (non-streaming).
   *
   * @param prompt - User prompt text.
   * @param opts - Optional per-call overrides.
   * @returns The complete generation result including text, usage, and tool calls.
   */
  generate(prompt: string, opts?: Record<string, unknown>): Promise<unknown>;
  /**
   * Streams a reply, returning a streaming result surface.
   *
   * Single agents return a `StreamTextResult` with `textStream`, `text`,
   * `usage`, and `toolCalls`. Agencies return an {@link AgencyStreamResult}
   * with additional `agentCalls`, `parsed`, and `finalTextStream` fields.
   * Both are assignable to {@link AgentStreamResult}.
   *
   * @param prompt - User prompt text.
   * @param opts - Optional per-call overrides.
   * @returns A streaming result with at least `textStream`, `fullStream`,
   *   `text`, and `usage`.
   */
  stream(prompt: string, opts?: Record<string, unknown>): AgentStreamResult;
  /**
   * Returns (or creates) a named conversation session.
   *
   * @param id - Optional session identifier; auto-generated when omitted.
   * @returns The session object for this ID.
   */
  session(id?: string): unknown;
  /**
   * Returns cumulative usage totals for the agent or a specific session.
   *
   * @param sessionId - Optional session filter.
   */
  usage(sessionId?: string): Promise<unknown>;
  /** Releases all in-memory state held by this agent. */
  close(): Promise<void>;
  /**
   * Starts a loopback WebSocket listener on 127.0.0.1 that exchanges JSON text:
   * `{ "text": "..." }` in, `{ "text": "..." }` out, one request at a time per
   * connection. It performs no speech recognition or synthesis; a binary frame
   * receives an `audio_not_supported` error and close code 1003. Present on
   * agency instances created with `voice: { enabled: true }`. Spoken calls use
   * `VoiceSessionFactory`.
   *
   * @param opts - Listener options; port 0, the default, picks a free port.
   * @returns Resolves to the bound port, URL, and a `close()` teardown function.
   */
  listen?(opts?: {
    port?: number;
  }): Promise<{ port: number; url: string; close: () => Promise<void> }>;
  /**
   * Connects the agent to configured channel adapters (e.g. Discord, Slack).
   * Present on agency instances only.
   */
  connect?(): Promise<void>;
  /**
   * Exports the agent's full configuration as a portable object.
   *
   * The returned {@link AgentExportConfig} (imported from `./agentExport.js`)
   * can be serialized to JSON or YAML and re-imported via `importAgent()`.
   *
   * @param metadata - Optional human-readable metadata to attach.
   * @param options - Redaction options; secrets are redacted unless `redactSecrets` is `false`.
   * @returns A portable config object.
   */
  export?(metadata?: Record<string, unknown>, options?: { redactSecrets?: boolean }): unknown;
  /**
   * Exports the agent's full configuration as a pretty-printed JSON string.
   *
   * @param metadata - Optional human-readable metadata to attach.
   * @param options - Redaction options; secrets are redacted unless `redactSecrets` is `false`.
   * @returns JSON string with 2-space indentation.
   */
  exportJSON?(metadata?: Record<string, unknown>, options?: { redactSecrets?: boolean }): string;
}

/**
 * An `Agency` is structurally identical to an `Agent` but is returned by
 * `agency()` and coordinates multiple underlying sub-agents.
 */
export type Agency = Agent;

// ---------------------------------------------------------------------------
// BaseAgentConfig — the core shared config shape
// ---------------------------------------------------------------------------

/**
 * Full shared configuration accepted across AgentOS API surfaces.
 *
 * Acceptance is intentionally broader than enforcement. The lightweight
 * `agent()` helper, low-level generation helpers, and full runtime do not wire
 * every field at the same depth. For the exact per-surface support level, see
 * the runtime capability contract.
 *
 * Each field is optional; sensible defaults are applied at runtime.  For the
 * lightweight `agent()` helper, only `model`/`provider`, `instructions`, and
 * `tools` are typically needed.  `agency()` additionally consumes orchestration,
 * session, aggregate usage, resource control, and HITL approval settings.
 * The richer fields (`rag`, `discovery`, `guardrails`, `voice`, `channels`,
 * `provenance`, etc.) remain part of the shared config surface for forward
 * compatibility, but are still more fully enforced by the deeper runtime.
 */
export interface BaseAgentConfig {
  /**
   * Model identifier. Accepted in two formats:
   * - Plain model name (e.g. `"gpt-6.2-sol"`) when `provider` is also set. Preferred.
   * - `"provider:model"` combined string (e.g. `"openai:gpt-6.2-sol"`).
   */
  model?: string;
  /**
   * Provider name (e.g. `"openai"`, `"anthropic"`, `"ollama"`).
   * Auto-detected from environment API keys when omitted.
   */
  provider?: string;
  /** Free-form system instructions prepended to the system prompt. */
  instructions?: string;
  /** Display name for the agent, injected into the system prompt. */
  name?: string;
  /**
   * The API key to send instead of the environment's, for the provider the options name. With no `provider`, no
   * `provider:` prefix on `model` and no global default that names one, a call is refused: the key is never sent to
   * a provider detected from the environment.
   */
  apiKey?: string;
  /**
   * Override the provider base URL (useful for local proxies or Ollama). An empty or whitespace-only value is
   * unset: a same-provider `setDefaultProvider()` URL, then the provider's URL variable, apply as with none. A seat
   * of an agency with a blank value takes the agency-level `baseUrl` as a seat with none does.
   */
  baseUrl?: string;
  /**
   * HEXACO-inspired personality trait overrides (0–1 scale).
   * Encoded as a human-readable trait string appended to the system prompt.
   * The SOUL.md spellings `honestyHumility` / `honesty_humility` and
   * `opennessToExperience` are accepted for `honesty` and `openness`; when
   * both spellings are given, the canonical key wins.
   */
  personality?: Partial<{
    honesty: number;
    emotionality: number;
    extraversion: number;
    agreeableness: number;
    conscientiousness: number;
    openness: number;
    honestyHumility: number;
    honesty_humility: number;
    opennessToExperience: number;
  }>;
  /**
   * Tools available to the agent on every call.
   *
   * Accepts:
   * - a named high-level tool map
   * - an `ExternalToolRegistry` (`Record`, `Map`, or iterable)
   * - a prompt-only `ToolDefinitionForLLM[]`
   */
  tools?: AdaptableToolInput;
  /** Maximum number of agentic steps (LLM calls) per invocation. Defaults to `5`. */
  maxSteps?: number;
  /**
   * Upper bound on completion tokens for each LLM call the agent makes.
   * Forwarded to the underlying `generateText` / `streamText` call on
   * every `generate()`, `stream()`, and `session.send()` invocation.
   *
   * Caps tail spend when a model misbehaves and yaps past the intended
   * output size. Omit to use the provider default — AnthropicProvider
   * defaults to 16000 (set 2026-05-17; was 4096), OpenAIProvider
   * defaults to 4096, GeminiProvider defaults to 8192. Set to ~2× the
   * agent's typical response size so normal calls finish naturally
   * and only runaway generations hit the cap.
   *
   * @example
   * ```ts
   * // Cap a roleplay agent at 1024 — short turns, fast feedback.
   * const companion = agent({
   *   provider: 'anthropic',
   *   model: 'claude-sonnet-5-5',
   *   instructions: 'Reply in character. 2-3 sentences.',
   *   maxTokens: 1024,
   * });
   *
   * // Tool-use agent emitting verbose JSON — go big so structured
   * // output doesn't truncate mid-token. Opus 4.7 supports 32000.
   * const codegen = agent({
   *   provider: 'anthropic',
   *   model: 'claude-opus-5-5',
   *   tools: { GenerateCode, RunTests, JudgeOutput },
   *   maxTokens: 16000,
   * });
   * ```
   */
  maxTokens?: number;
  /**
   * Extended-thinking switch forwarded to Claude models on every
   * `generate()` / `stream()` / session call this agent makes. Any positive
   * `budgetTokens` turns adaptive thinking on (the number itself is not
   * sent). `false` turns thinking off with the model's own off shape; Opus
   * 5.5, Fable and Mythos always think. Omitted keeps the model's default:
   * thinking on for Opus 5 and later, Sonnet 5 and later, Fable and Mythos,
   * off for older models. Other providers ignore it.
   *
   * @example
   * ```ts
   * const codegen = agent({
   *   provider: 'anthropic',
   *   model: 'claude-opus-5-5',
   *   tools: { GenerateCode, RunTests, JudgeOutput },
   *   maxTokens: 24000,
   *   thinking: { budgetTokens: 8000 },
   * });
   * ```
   */
  thinking?: { budgetTokens: number } | false;
  /**
   * Reasoning-effort control forwarded to every generate/stream/session call.
   * On effort-capable Claude models (Opus 4.5+, Sonnet 4.6, Fable/Mythos 5) the
   * provider sends `output_config.effort` (low|medium|high|xhigh|max). On
   * OpenAI reasoning models (o-series, GPT-5.x) the provider sends
   * `reasoning_effort` (chat) / `reasoning.effort` (Responses), with `max`
   * clamping to `xhigh` — OpenAI's ceiling — and a model-aware guard capping
   * `xhigh` → `high` on ids not probe-verified for xhigh (gpt-5.5/5.6 families
   * are verified). Independent of `thinking`; ignored on unsupported
   * models/values. Works per-agent in `agency()` rosters — each sub-agent may
   * pin its own depth.
   */
  effort?: string;
  /**
   * Provider-specific TOP-LEVEL request-payload parameters forwarded verbatim
   * on every generate/stream/session call via
   * `ModelCompletionOptions.customModelParams`. Providers spread these onto
   * the outgoing request body — the escape hatch for params the typed options
   * don't model, e.g. OpenRouter provider-routing preferences:
   *
   * ```ts
   * customModelParams: { provider: { sort: 'throughput' } }
   * ```
   */
  customModelParams?: Record<string, unknown>;
  /**
   * Model router for intelligent provider selection per call. When set on an
   * `agency()`, child agents inherit this router (including its `policyTier`
   * and `escalationMode`) unless they declare their own `router`.
   */
  router?: IModelRouter;
  /**
   * Host-level routing hints forwarded to the high-level generation helpers.
   * Inherited by child agents in an `agency()` unless overridden per seat.
   */
  hostPolicy?: HostLLMPolicy;
  /**
   * Content policy tier governing model selection and policy-aware fallback
   * chains (`'safe' | 'standard' | 'mature' | 'private-adult'`). Inherited by
   * child agents in an `agency()` unless overridden per seat.
   */
  policyTier?: GenerateTextOptions['policyTier'];
  /**
   * Routing hints passed to `router.selectModel()` (e.g. `contentIntent`,
   * `preferMainstream`, `requiredCapabilities`). When set on an `agency()`,
   * child agents inherit and shallow-merge these hints under their own.
   */
  routerParams?: Partial<ModelRouteParams>;
  /**
   * Memory configuration. With `runtime: 'gmi'`, `true` or a `MemoryConfig` turns
   * on cognitive memory for the agent's sessions (its `embedding`, `consolidation`,
   * `persistAccessState`, `graphActivation`, `graphRag`, `store` and `recall` fields are read) and `false` keeps it
   * off, also under `cognition: 'full'`. Without it, `agent()` reads the `working`
   * callback and `recall.budget.totalTokens` (see {@link MemoryConfig.recall}). A
   * session's message history is set by `history`, not by this field.
   */
  memory?: boolean | MemoryConfig;
  /** Retrieval-Augmented Generation configuration. With `runtime: 'gmi'`, `rag.retrievalAugmentor` is applied (see {@link RagConfig}). */
  rag?: RagConfig;
  /** Runtime capability discovery configuration. */
  discovery?: DiscoveryConfig;
  /**
   * Guardrail policy identifiers or structured config. `agency()` evaluates
   * none of them (see {@link GuardrailsConfig}), and `agent()` on its default
   * runtime does not apply them. With `runtime: 'gmi'` and `extensions`, each
   * id is a guard the agent's extension packs must have registered.
   * - `string[]` — shorthand for the output list.
   * - `GuardrailsConfig` — separate input and output lists.
   */
  guardrails?: string[] | GuardrailsConfig;
  /** Security tier. Accepted and not enforced (see {@link SecurityTier}). */
  security?: { tier: SecurityTier };
  /** Tool and resource permission fields. Accepted and not enforced (see {@link PermissionsConfig}). */
  permissions?: PermissionsConfig;
  /** Human-in-the-loop approval configuration. */
  hitl?: HitlConfig;
  /** Emergent agent synthesis configuration. */
  emergent?: EmergentConfig;
  /** Voice interface configuration. */
  voice?: VoiceConfig;
  /** Avatar visual presentation configuration. */
  avatar?: AvatarConfig;
  /**
   * Opt-in per-user and peer-agent relationship tracking configuration.
   * Disabled by default (`false` / omitted). Bare `true` aliases `'professional'`.
   */
  relationship?: import('../cognition/relationship/types.js').RelationshipOption;
  /**
   * Channel adapter configurations keyed by channel name.
   * Values are channel-specific option objects passed through opaquely.
   */
  channels?: Record<string, Record<string, unknown>>;
  /**
   * Output schema for structured generation.
   * Accepts a Zod schema at runtime; typed as `unknown` here to avoid a
   * hard dependency on the `zod` package in the types layer.
   */
  output?: unknown;
  /** Provenance and audit-trail configuration. */
  provenance?: AgencyProvenanceConfig;
  /** Observability and telemetry configuration. */
  observability?: ObservabilityConfig;
  /**
   * Event callbacks fired at various lifecycle points during the run. `agency()` fires them for its run. A gmi() agent
   * fires them only for the teams it launches with `launch_agency` (`agencies.launch`), each named
   * `launch:<agencyId>`, and for those launches' failures; its own turns fire none, and neither does `agent()` without
   * `runtime: 'gmi'`.
   */
  on?: AgencyCallbacks;
  /**
   * `agency()` checks tokens, cost, duration and agent calls when a run ends.
   * Before the next run it checks cumulative tokens and cost. It does not read
   * `maxStepsPerAgent` or `maxEmergentAgents`. The full runtime has no `controls` setting.
   * `agent()` and `gmi()` use `maxTotalTokens` as a completion cap per call when
   * `maxTokens` is unset, `maxDurationMs` as the request timeout and
   * `maxValidationRetries` for response validation.
   */
  controls?: ResourceControls;
  /**
   * Names of other agents in the agency that must complete before this agent runs.
   * Used with `strategy: 'graph'` to build an explicit dependency DAG.
   * Agents with no `dependsOn`, or an empty one, are roots and run first. `agency()` throws
   * `AgencyConfigError`, naming the agent, for a value that is not an array of names.
   * @example `dependsOn: ['researcher']` — this agent waits for `researcher` to finish.
   */
  dependsOn?: string[];

  /**
   * Cognitive mechanisms config: the eight memory mechanisms of
   * `CognitiveMemoryManager` (reconsolidation, retrieval-induced forgetting,
   * involuntary recall, feeling of knowing, temporal gist, schema encoding,
   * source-confidence decay and emotion regulation). Pass `{}` for the
   * defaults, or override fields per mechanism.
   *
   * The mechanisms run inside a `CognitiveMemoryManager` initialized with this
   * config (`CognitiveMemoryConfig.cognitiveMechanisms`). `agent()` without
   * `runtime: 'gmi'` and `agency()` construct no memory manager, so they log a
   * warning and leave this field unused; `agent({ runtime: 'gmi' })` with memory
   * on passes it to the agent's memory manager. On the full runtime, a
   * `gmiManagerConfig.cognitiveMemoryFactory` builds the manager for each GMI.
   *
   * @see {@link https://docs.agentos.sh/features/cognitive-memory | Cognitive Memory}
   */
  cognitiveMechanisms?: import('../cognition/memory/mechanisms/types.js').CognitiveMechanismsConfig;

  /**
   * Verify citations after `generate()` and default-runtime session calls.
   *
   * When set, `generate()` produces the answer, then fetches sources for the
   * user's input with the configured retriever and scores each atomic claim
   * of the answer against them via `CitationVerifier`. The resulting
   * `VerifiedResponse` is attached to the result's `grounding` field — no
   * separate `verifier.verify(text, sources)` call needed. On the default
   * runtime, `session.send()` also checks its reply and `session.stream()`
   * exposes a `grounding` promise that runs after its text completes.
   * Direct `stream()` and GMI session calls do not verify.
   * When the retriever returns no sources,
   * or retrieval or the verifier fails, `grounding` stays unset and the
   * answer is returned as generated.
   *
   * Pass a config object with the embedding function and the source
   * retriever the verifier should use:
   *
   * @example
   * ```ts
   * const docsAgent = agent({
   *   provider: 'openai',
   *   model: 'gpt-6.2-sol',
   *   verifyCitations: {
   *     embedFn: async (texts) => (await embeddingManager.generateEmbeddings({ texts })).embeddings,
   *     retrieve: (query) => retriever.search(query),
   *   },
   * });
   *
   * const result = await docsAgent.generate('How do I configure a guardrail?');
   * console.log(result.text);
   * console.log(result.grounding?.overallGrounded);
   * for (const claim of result.grounding?.claims ?? []) {
   *   if (claim.verdict !== 'supported') console.warn(claim.text);
   * }
   * ```
   */
  verifyCitations?: VerifyCitationsConfig;
}

/**
 * Configuration for the auto-citation-verification hook on `agent()`.
 *
 * Two wiring modes:
 *
 * 1. **Auto-wire via `retrievalAugmentor`** (preferred for any agent already
 *    using RAG): pass an `IRetrievalAugmentor` and the verifier derives both
 *    `embedFn` and `retrieve` from it: it embeds with the augmentor's
 *    `embedTexts()` and retrieves through `retrieveContext()`. `agent()`
 *    calls the augmentor only for this check, after the answer is
 *    generated.
 *
 * 2. **Manual wiring** (for non-augmentor pipelines or testing): supply
 *    `embedFn` and `retrieve` directly.
 *
 * When `retrievalAugmentor` is provided, the explicit `embedFn` and
 * `retrieve` fields are ignored.
 */
export interface VerifyCitationsConfig {
  /**
   * If set, the verifier auto-derives `embedFn` (via
   * `retrievalAugmentor.embedTexts`) and `retrieve` (via
   * `retrievalAugmentor.retrieveContext`). This is the recommended path for
   * any agent already using RAG, because it guarantees the embeddings used
   * to score claims match the embeddings used to retrieve sources.
   */
  retrievalAugmentor?: import('../cognition/rag/IRetrievalAugmentor.js').IRetrievalAugmentor;

  /**
   * Batch embedding function used by the verifier to score each atomic
   * claim against each retrieved source via cosine similarity. Required
   * unless `retrievalAugmentor` is set.
   */
  embedFn?: (texts: string[]) => Promise<number[][]>;

  /**
   * Function `generate()` calls after each answer, with the user's input as
   * the query, to fetch the sources the answer is verified against.
   * Typically wraps your vector store or retrieval pipeline. Required unless
   * `retrievalAugmentor` is set.
   */
  retrieve?: (
    query: string,
  ) => Promise<Array<import('../cognition/rag/citation/types.js').VerificationSource>>;

  /**
   * Optional retrieval options forwarded to `retrievalAugmentor.retrieveContext`
   * (topK, strategy, target data sources, etc.). Ignored when `retrieve` is
   * supplied directly.
   */
  retrievalOptions?: import('../cognition/rag/IRetrievalAugmentor.js').RagRetrievalOptions;

  /**
   * Optional cosine similarity threshold above which a claim counts as
   * `supported`. Defaults to the `CitationVerifier` default (0.6).
   */
  supportThreshold?: number;

  /**
   * Optional cosine similarity threshold below which a claim is
   * `unverifiable`. Defaults to the `CitationVerifier` default (0.3).
   */
  unverifiableThreshold?: number;

  /**
   * Optional NLI function for contradiction detection on supported claims.
   * Wire `@framers/agentos-ext-grounding-guard` here when you want stronger
   * contradiction signals than cosine similarity alone provides.
   */
  nliFn?: import('../cognition/rag/citation/types.js').CitationVerifierConfig['nliFn'];

  /**
   * Optional custom claim extractor. Defaults to sentence splitting.
   */
  extractClaims?: import('../cognition/rag/citation/types.js').CitationVerifierConfig['extractClaims'];
}

// ---------------------------------------------------------------------------
// AgencySeatConfig — a roster seat written as a config
// ---------------------------------------------------------------------------

/**
 * A roster seat of `agency()` written as a config. The agency builds the seat
 * with `agent()`, so the two options that pick an agent's engine are read on a
 * seat as `agent()` reads them. In an agency with a `modelPool`, a seat that
 * names neither `provider` nor `model` is filled from the pool on every call,
 * from the entries `from` names.
 *
 * @example
 * ```ts
 * agency({
 *   provider: 'openai',
 *   agents: {
 *     researcher: { runtime: 'gmi', instructions: 'Find relevant papers.' },
 *     writer: { instructions: 'Write a clear summary.' },
 *   },
 * });
 * ```
 */
export interface AgencySeatConfig extends BaseAgentConfig {
  /**
   * Which engine serves the seat. `'legacy'` (the default) calls the model through
   * generateText and streamText; `'gmi'` serves each of the seat's calls with a
   * Generalized Mind Instance (docs/GMI.md, "GMIs from agent()"). `agency()` throws
   * `AgencyConfigError`, naming the seat, for any other value; `null` is unset, so the
   * agency's `runtime` applies.
   */
  runtime?: 'legacy' | 'gmi';
  /**
   * GMI profile when `runtime` is `'gmi'`, validated each time a run builds the
   * seat. The strategies call a seat's `generate()` and `stream()`, which run the
   * `'light'` profile whatever this option names.
   */
  cognition?: CognitionProfile | CognitionConfig;
  /** Names of pool entries this seat may sit on, in preference order. Default: every entry, in pool order. */
  from?: string[];
  /** For a fixed seat: who trained its model, when that cannot be read from its provider and model id. */
  vendor?: string;
  /** A fixed seat's own failover chain. Replaces the default for this seat. Rejected on a pooled seat. */
  fallbackProviders?: FallbackProviderEntry[];
  /** Called when a fixed seat's call moves to a hop of its chain. Rejected on a pooled seat. */
  onFallback?: (error: Error, fallbackProvider: string) => void;
}

/**
 * What a pre-built roster member may carry for the strategies, which read it as they read a seat config's:
 * the hierarchical manager reads `description` into its roster, and the graph strategy reads `dependsOn`.
 * `sessionSeat()` sets both on the seat it returns.
 */
export interface SeatMetadata {
  /** What a hierarchical manager reads about the seat; without it the manager sees "General purpose". */
  description?: string;
  /**
   * Seats this one waits for under the graph strategy. An agency that names no strategy and is not adaptive
   * runs `graph` when any seat's `dependsOn` lists a seat; an empty list lists none. `agency()` throws
   * `AgencyConfigError`, naming the seat, for a `dependsOn` that is set and is not an array of seat names.
   */
  dependsOn?: string[];
}

// ---------------------------------------------------------------------------
// AgencyOptions — extends BaseAgentConfig with multi-agent fields
// ---------------------------------------------------------------------------

/**
 * Configuration for the `agency()` factory function.
 * Extends `BaseAgentConfig` with a required `agents` roster and optional
 * multi-agent orchestration settings.
 *
 * @example
 * ```ts
 * import { agency, hitl } from '@framers/agentos';
 *
 * const myAgency = agency({
 *   provider: 'openai',
 *   model: 'gpt-6.2-sol',
 *   strategy: 'sequential',
 *   agents: {
 *     researcher: { instructions: 'Find relevant papers.' },
 *     writer:     { instructions: 'Write a clear summary.' },
 *   },
 *   controls: { maxTotalTokens: 50_000, onLimitReached: 'warn' },
 *   hitl: {
 *     approvals: { beforeTool: ['delete-file'], beforeReturn: true },
 *     handler: hitl.autoApprove(),
 *     timeoutMs: 30_000,
 *     onTimeout: 'reject',
 *   },
 *   on: {
 *     agentStart: (e) => console.log(`[${e.agent}] started`),
 *     agentEnd: (e) => console.log(`[${e.agent}] done in ${e.durationMs}ms`),
 *   },
 * });
 * ```
 *
 * @see {@link agency} -- the factory function that consumes this configuration.
 * See `BaseAgentConfig` for the shared config surface inherited by this interface.
 */
export interface AgencyOptions extends BaseAgentConfig {
  /**
   * One budget across the agency's calls, shared by seats, manager, synthesizer,
   * specialist judge and chair. A call's own budget replaces it for that call.
   */
  budget?: SpendBudget | SpendBudgetOptions;
  /** Saves a run each time a seat completes, so `resume()` can finish it. Sequential strategy only. */
  checkpointStore?: ICheckpointStore;
  /**
   * Named roster of sub-agents.  Each value is either a seat config (the agency
   * builds it with `agent()`; see {@link AgencySeatConfig}) or a pre-built `Agent`
   * instance.
   */
  agents: Record<string, AgencySeatConfig | Agent>;
  /**
   * Every model a seat may sit on, named. A config seat that names neither
   * `provider` nor `model` is then filled from the pool per call (see
   * {@link SeatingConfig}). Declaration order is the preference order.
   */
  modelPool?: Record<string, ModelPoolEntry>;
  /** How pooled seats are filled. Requires `modelPool`. */
  seating?: SeatingConfig;
  /** `panel` only: the agent that synthesizes the seats' outputs (`from` picks its model from the pool), or `false` for no synthesis. */
  chair?: AgencySeatConfig | false;
  /** `panel` only: deadlines, a concurrency cap and the minimum text that counts as an answer. */
  panel?: PanelOptions;
  /**
   * The floor the fan-out must reach. Under `parallel`: successful seats and
   * distinct provider ids, checked after the fan-out (a seat with empty text
   * counts, `minAgents` defaults to 0, `'proceed'` is honoured with zero
   * survivors). Under `panel`: healthy seats (those that returned text),
   * distinct providers and distinct known vendors; `minAgents` defaults to 2
   * for a roster of two or more, and zero healthy seats always throws.
   * Ignored by the other strategies.
   */
  quorum?: AgencyQuorumConfig;
  /**
   * Orchestration strategy for coordinating sub-agents.
   * Defaults to `"sequential"` when omitted.
   */
  strategy?: AgencyStrategy;
  /**
   * Whether the orchestrator may override `strategy` at runtime based on
   * task complexity signals.
   */
  adaptive?: boolean;
  /**
   * Maximum number of orchestration rounds before the run is terminated.
   * Applies to iterative strategies like `"debate"` and `"review-loop"`.
   */
  maxRounds?: number;
  /**
   * The engine of every config seat that names none (a roster config, the panel's chair, a specialist the hierarchical
   * manager spawns): `'legacy'` (the default) calls the model through generateText and streamText, `'gmi'` serves each
   * of the seat's calls with a Generalized Mind Instance (docs/GMI.md, "GMIs from agent()"). A seat's own `runtime`
   * wins. Pre-built seats keep the engine they were built with, and the hierarchical manager and the parallel and
   * debate synthesizers stay on the legacy engine.
   * Any other value throws `AgencyConfigError`, here and on a seat; `null` is unset at both levels.
   * The agency itself takes no `cognition`: a strategy runs a config seat through its `generate()` or `stream()`,
   * which run the `'light'` profile; seat a persistent GMI with `sessionSeat()` to run its own profile.
   */
  runtime?: 'legacy' | 'gmi';
}

// ---------------------------------------------------------------------------
// Result extension types
// ---------------------------------------------------------------------------

/**
 * Compiled strategy interface used internally by the agency orchestrator.
 * @internal
 */
export interface CompiledStrategy {
  /**
   * Execute the compiled strategy and return the aggregated result.
   *
   * @param prompt - User prompt.
   * @param opts - Optional per-call overrides.
   * @param pass - The current sequential pass when the agency saves runs.
   */
  execute(prompt: string, opts?: Record<string, unknown>, pass?: SavedPass): Promise<unknown>;
  /**
   * Stream the compiled strategy execution.
   *
   * @param prompt - User prompt.
   * @param opts - Optional per-call overrides.
   * @param pass - The current sequential pass when the agency saves runs.
   * @returns The internal strategy stream surface consumed by the outer
   *   `agency()` wrapper.
   */
  stream(prompt: string, opts?: Record<string, unknown>, pass?: SavedPass): CompiledStrategyStreamResult;
}

// ---------------------------------------------------------------------------
// Error classes
// ---------------------------------------------------------------------------

/**
 * Thrown when an `agency()` configuration is invalid (e.g. no agents defined,
 * unknown strategy, conflicting options).
 */
export class AgencyConfigError extends Error {
  /**
   * @param message - Human-readable description of the configuration problem.
   */
  constructor(message: string) {
    super(message);
    this.name = 'AgencyConfigError';
  }
}

/**
 * Quorum requirements for a `parallel` fan-out or a `panel`.
 * @see AgencyOptions.quorum
 */
export interface AgencyQuorumConfig {
  /**
   * Minimum number of agents that must SUCCEED. Under `parallel` the default
   * is 0 (no floor); under `panel` the seats counted are the healthy ones
   * (those that returned text) and the default is 2 for a roster of two or more.
   */
  minAgents?: number;
  /**
   * Minimum number of DISTINCT providers among the successful agents
   * (default 0 = no floor). Counted from each result's resolved `provider`.
   */
  minProviders?: number;
  /**
   * `panel` only: minimum number of DISTINCT known vendors (the organization
   * that trained the model) among the healthy seats. An unknown vendor never
   * counts; a pre-built seat never counts.
   */
  minVendors?: number;
  /**
   * What a shortfall does: `'error'` (default) throws
   * {@link AgencyQuorumError} before synthesis; `'proceed'` logs a warning
   * and synthesizes anyway. Under `panel`, zero healthy seats throws whatever
   * this says.
   */
  onShortfall?: 'error' | 'proceed';
}

/**
 * Thrown by the `parallel` strategy and by `panel` when the fan-out falls
 * below the configured {@link AgencyQuorumConfig}; under `panel` it carries
 * the ledger.
 */
export class AgencyQuorumError extends Error implements PanelLedger {
  /** Every seat's record, when a panel threw. */
  seats?: PanelSeatRecord[];
  /** The seating that served the run, when a pool seated it. */
  seating?: SeatingRecord;
  /** The quorum the panel reached. */
  quorum?: PanelQuorumRecord;
  /** The usage of every call that returned before the failure. */
  usage?: AgencyResult['usage'];
  /**
   * @param message - Human-readable description of the shortfall.
   * @param ledger - A panel's seats, seating, quorum and usage at the failure.
   */
  constructor(message: string, ledger?: PanelLedger) {
    super(message);
    this.name = 'AgencyQuorumError';
    Object.assign(this, ledger);
  }
}

// ---------------------------------------------------------------------------
// Model pool, seating and panel
// ---------------------------------------------------------------------------

/** One model a seat can sit on. The record key is the entry's name. */
export interface ModelPoolEntry {
  /** One of the twelve text provider ids the provider manager builds and the resolver can resolve by name (every one but `litellm`), checked against that list and never against `PROVIDER_DEFAULTS`, which also holds media providers. */
  provider: string;
  /** A plain model id for that provider. A known `provider:` prefix is rejected. */
  model: string;
  /** Key for this entry. Falls back to a same-provider `setDefaultProvider()` key, then the provider's environment variable; never to the agency-level `apiKey`. */
  apiKey?: string;
  /** Base URL for this entry. Falls back as `apiKey` does, to a same-provider `setDefaultProvider()` URL, then the provider's URL variable; an empty or whitespace-only value at any step counts as missing. */
  baseUrl?: string;
  /** Defaults for a seat that sits here and sets none of its own. */
  effort?: BaseAgentConfig['effort'];
  /** Default thinking budget for a seat that sits here and sets none of its own. */
  thinking?: BaseAgentConfig['thinking'];
  /** Default output cap for a seat that sits here and sets none of its own. A positive integer. */
  maxTokens?: number;
  /** Relative share for the `weighted` and `round-robin` policies. A finite number greater than 0. Default 1. */
  weight?: number;
  /** Who trained the model, when it cannot be read from the provider and model id. */
  vendor?: string;
}

/** How pooled seats are filled from the pool. */
export interface SeatingConfig {
  /** Default `'preferred'`. */
  policy?: 'preferred' | 'weighted' | 'round-robin' | 'random';
  /**
   * For `'weighted'` and `'random'`: fixes the sequence of seatings this
   * instance produces, call after call. A whole number from 0 to 4294967295,
   * or a non-empty string.
   */
  seed?: number | string;
  /**
   * Keep seats on different vendors, providers or models while the pool allows it.
   * Default `'vendor'` under `panel` and `parallel`, `false` under the other strategies.
   */
  distinct?: 'vendor' | 'provider' | 'model' | false;
}

/** `panel` limits. */
export interface PanelOptions {
  /** Time a seat has, from taking its slot to answering, gate included. No default. */
  seatDeadlineMs?: number;
  /** Time the chair has. Default: `seatDeadlineMs`. */
  chairDeadlineMs?: number;
  /** How many seats the panel waits on at once. Default: all. */
  concurrency?: number;
  /** Non-whitespace characters a reply needs to count as an answer. Default 1. */
  minChars?: number;
}

/** A panel seat's outcome. */
export type PanelSeatStatus = 'ok' | 'empty' | 'error' | 'timeout' | 'rejected' | 'unseated';

/** One seat's record in a panel result. */
export interface PanelSeatRecord {
  /** The seat's name in the roster, or `'chair'`. */
  seat: string;
  status: PanelSeatStatus;
  /** Pool entry name, when the seat was filled from the pool. */
  entry?: string;
  /** The provider that answered; the assigned one when the call never returned. */
  provider?: string;
  model?: string;
  /** The model id the provider reported. */
  responseModel?: string;
  /** The provider answered from another model than the one requested. */
  substituted?: boolean;
  /** Who trained the model that answered, when known. */
  vendor?: string;
  finishReason?: string;
  /** Set on an `ok` seat whose answer was cut off: `finishReason` is `'length'`, `'tool-calls'`, `'content_filter'` or `'other'`. */
  truncated?: boolean;
  text: string;
  usage?: AgentCallRecord['usage'];
  durationMs: number;
  /** Redacted: why the seat is not `ok`, when known. */
  error?: string;
  /** Present when the seat allowed failover and it fired. */
  fallback?: FallbackSignal;
}

/** One seat's line in a seating record. */
export interface SeatingSeatRecord {
  entry?: string;
  provider?: string;
  model?: string;
  vendor?: string;
  fixed?: boolean;
  prebuilt?: boolean;
  unseated?: boolean;
  reason?: string;
}

/** Which pool entry sat in every seat for one call. */
export interface SeatingRecord {
  policy: 'preferred' | 'weighted' | 'round-robin' | 'random';
  /** As configured, or the number drawn at construction; for `'weighted'` and `'random'`. */
  seed?: number | string;
  /** The 32-bit value the draws used. */
  seedUsed?: number;
  /** This call's number on the instance, from 0. */
  call: number;
  distinct: 'vendor' | 'provider' | 'model' | false;
  /** Names of the pool entries that were available when the seats were filled. */
  available: string[];
  seats: Record<string, SeatingSeatRecord>;
  skipped: Array<{ entry: string; reason: string }>;
}

/** The quorum a panel reached. */
export interface PanelQuorumRecord {
  met: boolean;
  /** Seats that returned text. */
  healthy: number;
  /** Distinct provider ids among the healthy seats. */
  providers: string[];
  /** Distinct known vendors among the healthy seats. */
  vendors: string[];
  /** What fell short, when `met` is false. */
  shortfall?: string;
}

/** What `agency().generate()` resolves to. */
export interface AgencyResult {
  /** With a checkpoint store, the run's id. */
  runId?: string;
  text: string;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number; costUSD?: number; cacheReadTokens?: number; cacheCreationTokens?: number; cacheCreationExtendedTokens?: number };
  agentCalls: AgentCallRecord[];
  /**
   * With `output`, the value parsed from the final text or, for a sequential
   * or graph stream, the last seat's answer. If the text that passed output
   * guardrails or final approval lacks that answer, the agency parses the
   * checked text. A `beforeReturn` replacement takes precedence.
   * A mismatch gives `undefined`. Without `output`, the value
   * the strategy's result carried (an agent's own `parsed`, such as the last
   * seat's under sequential), and `undefined` after a `beforeReturn`
   * replacement that changed the text.
   */
  parsed?: unknown;
  provenanceTrail?: import('./agency-provenance.js').AgencyProvenanceTrail;
  provider?: string;
  model?: string;
  finishReason?: string;
  /** Present when a pool seated the run. */
  seating?: SeatingRecord;
  [key: string]: unknown;
}

/** What a `panel` agency's `generate()` resolves to. */
export interface PanelResult extends AgencyResult {
  seats: PanelSeatRecord[];
  chair?: PanelSeatRecord;
  quorum: PanelQuorumRecord;
}

/** The ledger a failed panel run attaches to its error. */
export interface PanelLedger {
  seats?: PanelSeatRecord[];
  seating?: SeatingRecord;
  quorum?: PanelQuorumRecord;
  /** The usage of every call that returned before the failure. */
  usage?: AgencyResult['usage'];
}

/**
 * What `agency()` returns: the {@link Agency} interface with typed results.
 * Assignable to {@link Agency}.
 *
 * @typeParam R - What `generate()` resolves to: {@link PanelResult} for a `panel` agency.
 */
export interface AgencyInstance<R extends AgencyResult = AgencyResult> extends Agency {
  /**
   * Runs what is left of a saved run by its id or its newest checkpoint's id.
   * Takes the same options as `generate()`. Present on agencies built with a checkpoint store.
   */
  resume?(runOrCheckpointId: string, opts?: Record<string, unknown>): Promise<R>;
  generate(prompt: string, opts?: Record<string, unknown>): Promise<R>;
  stream(prompt: string, opts?: Record<string, unknown>): AgencyStreamResult<R> & { result: Promise<R> };
}

/**
 * Thrown when a panel's chair fails: it threw, timed out or returned no text;
 * and when the caller's abort lands after some seats answered and the quorum
 * did not throw first (`panel aborted: <reason>`), with a chair or with
 * `chair: false`.
 * Carries the ledger. `agency()` also throws it, with no ledger, for a panel
 * whose roster names a seat `'chair'`, the name the chair's record, approval
 * requests and callbacks carry.
 */
export class AgencyPanelError extends Error implements PanelLedger {
  /** Every seat's record. */
  seats?: PanelSeatRecord[];
  /** The seating that served the run, when a pool seated it. */
  seating?: SeatingRecord;
  /** The quorum the panel reached before the chair ran. */
  quorum?: PanelQuorumRecord;
  /** The usage of every call that returned before the failure. */
  usage?: AgencyResult['usage'];
  /**
   * @param message - Human-readable description of the chair's failure.
   * @param ledger - The panel's seats, seating, quorum and usage at the failure.
   */
  constructor(message: string, ledger?: PanelLedger) {
    super(message);
    this.name = 'AgencyPanelError';
    Object.assign(this, ledger);
  }
}

/** Thrown before any model is called when a seat or the chair cannot be seated (outside `panel`, any seat; under `panel`, the chair). */
export class AgencySeatingError extends Error {
  /** The seat that could not be seated, or `'chair'`. */
  readonly seat: string;
  /** The reason, as `seating.skipped` would record it. */
  readonly reason: string;
  /**
   * @param seat - The seat's name, or `'chair'`.
   * @param reason - Why it could not be seated (`no key (ANTHROPIC_API_KEY)`, `circuit open`, ...).
   */
  constructor(seat: string, reason: string) {
    super(`Seat "${seat}" cannot be seated: ${reason}`);
    this.name = 'AgencySeatingError';
    this.seat = seat;
    this.reason = reason;
  }
}
