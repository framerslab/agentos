import type { AgentOSConfig } from '../AgentOS.js';

/**
 * Where a config field is read: `agent` (the lightweight `agent()` helper on its
 * legacy runtime), `generation` (generateText and streamText), `runtime` (the full
 * AgentOS runtime) and `gmi` (`agent({ runtime: 'gmi' })` and `gmi()`).
 */
export type CapabilitySurface = 'agent' | 'generation' | 'runtime' | 'gmi';

/** How a surface handles an option. The full runtime can use other settings for the same capability. */
export type CapabilitySupport =
  | 'enforced'
  | 'set_elsewhere'
  | 'partially_enforced'
  | 'accepted_but_deferred'
  | 'runtime_only'
  | 'refused';

export const CAPABILITY_KEYS = [
  'tools',
  'memory',
  'rag',
  'discovery',
  'guardrails',
  'security',
  'permissions',
  'hitl',
  'emergent',
  'voice',
  'channels',
  'output',
  'provenance',
  'observability',
  'controls',
  'agencies',
] as const;

export type CapabilityKey = (typeof CAPABILITY_KEYS)[number];

/** The full runtime settings for each capability. Output also needs options.structuredReply on the request. */
export const RUNTIME_SETTINGS = {
  tools: ['tools'],
  memory: ['gmiManagerConfig', 'standaloneMemory', 'memoryTools'],
  rag: ['ragConfig', 'retrievalAugmentor'],
  discovery: ['turnPlanning'],
  guardrails: ['guardrailService', 'requiredGuardrails', 'extensionManifest'],
  security: [],
  permissions: ['toolPermissionManagerConfig'],
  hitl: ['toolOrchestratorConfig', 'hitlManager'],
  emergent: ['emergent'],
  voice: [],
  // The packs' adapters are loaded; the host routes their messages through a ChannelRouter.
  channels: ['extensionManifest'],
  output: ['structuredSchemas'],
  provenance: ['extensionManifest'],
  observability: ['observability'],
  controls: [],
  agencies: ['agencies'],
} as const satisfies Record<CapabilityKey, ReadonlyArray<keyof AgentOSConfig>>;

/** Support for each option on the four surfaces. */
export const BASE_AGENT_CONFIG_CAPABILITY_CONTRACT = {
  tools: { agent: 'enforced', generation: 'enforced', runtime: 'enforced', gmi: 'enforced' },
  // The default runtime reads the working callback; store settings remain deferred.
  memory: { agent: 'partially_enforced', generation: 'runtime_only', runtime: 'set_elsewhere', gmi: 'enforced' },
  // gmi() retrieves through `rag.retrievalAugmentor` with `rag.topK`; the declarative fields build nothing on any surface.
  rag: { agent: 'accepted_but_deferred', generation: 'runtime_only', runtime: 'set_elsewhere', gmi: 'partially_enforced' },
  discovery: { agent: 'accepted_but_deferred', generation: 'runtime_only', runtime: 'set_elsewhere', gmi: 'accepted_but_deferred' },
  // gmi() runs the guardrails its extension packs register, and a call's `guards`, at the input, tool-call and output
  // stages; `guardrails` names guards those packs must have registered, and is deferred when the agent has no packs.
  guardrails: { agent: 'accepted_but_deferred', generation: 'partially_enforced', runtime: 'set_elsewhere', gmi: 'partially_enforced' },
  // Nothing in AgentOS reads `security` or `permissions` (see SecurityTier and
  // PermissionsConfig in types.ts), so no surface enforces either option.
  // GenerateTextOptions and AgentOSConfig do not declare them. The full runtime
  // checks tool permissions through `toolPermissionManagerConfig`.
  security: { agent: 'accepted_but_deferred', generation: 'accepted_but_deferred', runtime: 'accepted_but_deferred', gmi: 'accepted_but_deferred' },
  permissions: { agent: 'accepted_but_deferred', generation: 'accepted_but_deferred', runtime: 'set_elsewhere', gmi: 'accepted_but_deferred' },
  hitl: { agent: 'accepted_but_deferred', generation: 'runtime_only', runtime: 'set_elsewhere', gmi: 'accepted_but_deferred' },
  emergent: { agent: 'accepted_but_deferred', generation: 'runtime_only', runtime: 'enforced', gmi: 'accepted_but_deferred' },
  // Only agent({ voice: { enabled: true, session } }).voiceSession constructs the configured runtime. gmi() refuses
  // `voice` and `channels` with an AgentOptionUnsupportedError that names the runtime that applies each.
  voice: { agent: 'partially_enforced', generation: 'accepted_but_deferred', runtime: 'accepted_but_deferred', gmi: 'refused' },
  channels: { agent: 'accepted_but_deferred', generation: 'runtime_only', runtime: 'set_elsewhere', gmi: 'refused' },
  output: { agent: 'accepted_but_deferred', generation: 'runtime_only', runtime: 'set_elsewhere', gmi: 'accepted_but_deferred' },
  provenance: { agent: 'accepted_but_deferred', generation: 'runtime_only', runtime: 'set_elsewhere', gmi: 'accepted_but_deferred' },
  observability: { agent: 'partially_enforced', generation: 'partially_enforced', runtime: 'enforced', gmi: 'partially_enforced' },
  controls: { agent: 'partially_enforced', generation: 'accepted_but_deferred', runtime: 'accepted_but_deferred', gmi: 'partially_enforced' },
  // A GMI that gmi() or agent({ runtime: 'gmi' }) builds launches teams through launch_agency. On the full runtime
  // AgentOSConfig.agencies with `launch: true` registers it, for the personas granted agency:launch, and checks its
  // bounds whenever it is set. agent() on its legacy runtime throws on `launch` and applies none of the other fields;
  // generateText and streamText launch nothing.
  agencies: { agent: 'accepted_but_deferred', generation: 'runtime_only', runtime: 'enforced', gmi: 'enforced' },
} as const satisfies Record<CapabilityKey, Record<CapabilitySurface, CapabilitySupport>>;

export function getCapabilitySupport(
  surface: CapabilitySurface,
  key: CapabilityKey,
): CapabilitySupport {
  return BASE_AGENT_CONFIG_CAPABILITY_CONTRACT[key][surface];
}
