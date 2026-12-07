// Integration sample, not a script: this file exports run(options) for a host to call with its
// own connector, lookup, endpoint and credentials, and has nothing to run on its own
// (`pnpm example` names it as a sample and exits). docs/features/VOICE_PLATFORM.md describes the
// host's part. Its imports are package subpaths (`@framers/agentos/io/voice-platform`, ...) that
// resolve to the package's build (dist/) through the exports map, so a host in a clone of this
// repository runs `pnpm install` (or `pnpm run build`) first.

import {
  ReasoningProviderResolver,
  VoiceToolRegistry,
  captureVoiceScope,
  sealedVoiceCredentials,
  type RegisteredReasoningEndpoint,
  type ReasoningResolverOptions,
  type SealedVoiceCredential,
  type VoiceScopeContext,
} from '@framers/agentos/io/voice-platform';
import { ReasoningConfigSchema, type ReasoningConfig } from '@framers/agentos/io/voice-platform/contracts';
import { ModelAttemptBudget, type IAttemptAuthorizer } from '@framers/agentos/safety/runtime/ModelAttemptBudget';
import type { ICompoundCreditStore } from '@framers/agentos/safety/runtime/CompoundCreditStore';
import type { SealingKey } from '@framers/agentos/core/llm/auth/sealing';
/** Hosted registration references an already reserved hold and encrypted scoped credentials. */
export interface HostedEndpointExample extends Omit<ReasoningResolverOptions, 'registry'> {
  scope: VoiceScopeContext; endpoint: RegisteredReasoningEndpoint; limits: ReasoningConfig['attemptLimits']; text: string; prompt: string;
  store: ICompoundCreditStore; holdId: string; sealingKeys: readonly SealingKey[];
  credentialStore: { read(scopeId: string, credentialRef: string): Promise<SealedVoiceCredential | undefined> };
  onText?(text: string): void;
}
/** Declared protocol usage, retained independently of transport playback. */
export interface HostedEndpointExampleResult { text: string; usage: Array<{ attemptId: string; quantities: Record<string, number>; final: boolean }> }
/** Runs the same resolver with hosted egress, sealed secrets and a real every-attempt ledger authorizer. */
export async function run(options: HostedEndpointExample): Promise<HostedEndpointExampleResult> {
  const scope = captureVoiceScope({ ...options.scope, credentials: sealedVoiceCredentials(options.credentialStore, options.sealingKeys) });
  const endpoint = structuredClone(options.endpoint);
  if (scope.policy.mode !== 'hosted' || endpoint.scopeId !== scope.scopeId || !endpoint.credentialRef) throw new Error('hosted endpoint registration required');
  const hold = await options.store.withTransaction((tx) => tx.getHold(options.holdId));
  if (!hold || hold.scopeId !== scope.scopeId || hold.operationId !== scope.callId || hold.kind !== 'call' || hold.state !== 'held' || hold.expiresAt <= Date.now()) throw new Error('scoped live hold required');
  const config = ReasoningConfigSchema.parse({ provider: 'registered_endpoint', endpointRef: endpoint.endpointRef, endpointRevision: endpoint.revision,
    credentialRef: endpoint.credentialRef, modelId: endpoint.modelId, modelRevision: endpoint.modelRevision, protocol: endpoint.protocol,
    usageUnits: endpoint.usageUnits, attemptLimits: options.limits, cancellation: endpoint.cancellation, fallbacks: [] });
  const heldLimits = JSON.parse(hold.attemptLimits) as { maxAttempts: number; perAttempt: Record<string, number> };
  if (heldLimits.maxAttempts !== config.attemptLimits.maxAttempts || Object.entries(config.attemptLimits.perAttempt).some(([unit, count]) => heldLimits.perAttempt[unit] !== count)) throw new Error('hold attempt limits differ');
  const usage: HostedEndpointExampleResult['usage'] = []; const ledger = new ModelAttemptBudget({ store: options.store, holdId: options.holdId });
  const budget: IAttemptAuthorizer = { authorize: (request) => ledger.authorize(request), record: async (attemptId, quantities, final) => {
    await ledger.record(attemptId, quantities, final); usage.push({ attemptId, quantities: { ...quantities }, final });
  } };
  const resolver = new ReasoningProviderResolver({ lookup: options.lookup, connector: options.connector, countInput: options.countInput, fence: options.fence,
    registry: { get: async (scopeId, ref, revision) => scopeId === scope.scopeId && ref === endpoint.endpointRef && revision === endpoint.revision ? endpoint : undefined, local: async () => undefined } });
  const session = await resolver.resolve(scope, config, budget, options.prompt, new VoiceToolRegistry([])); let text = '';
  try {
    for await (const delta of session.sendText(options.text, { identity: scope.policy.identity, speakers: [], endpointReason: 'manual', speechDurationMs: 0, wasInterrupted: false, transcriptConfidence: 1 })) {
      text += delta; options.onText?.(delta); scope.signal.throwIfAborted();
    }
    await session.whenIdle(); return { text, usage };
  } finally { await session.dispose(); }
}
