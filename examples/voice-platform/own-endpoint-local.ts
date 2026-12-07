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
  type RegisteredReasoningEndpoint,
  type ReasoningResolverOptions,
  type VoiceScopeContext,
} from '@framers/agentos/io/voice-platform';
import { ReasoningConfigSchema, type ReasoningConfig } from '@framers/agentos/io/voice-platform/contracts';
import { CountingAttemptBudget, type IAttemptAuthorizer } from '@framers/agentos/safety/runtime/ModelAttemptBudget';
/** Explicit local endpoint registration. The caller supplies the tokenizer and native-stop acknowledgement. */
export interface LocalEndpointExample extends Omit<ReasoningResolverOptions, 'registry'> {
  scope: VoiceScopeContext; endpoint: RegisteredReasoningEndpoint; limits: ReasoningConfig['attemptLimits'];
  text: string; prompt: string; onText?(text: string): void;
}
/** Actual usage observed by the protocol, not a fabricated zero on interruption. */
export interface LocalEndpointExampleResult { text: string; usage: Array<{ attemptId: string; quantities: Record<string, number>; final: boolean }> }
/** Runs an explicitly registered local endpoint, including private/loopback destinations under the local policy. */
export async function run(options: LocalEndpointExample): Promise<LocalEndpointExampleResult> {
  const scope = captureVoiceScope(options.scope); const endpoint = structuredClone(options.endpoint);
  if (scope.policy.mode !== 'local' || endpoint.locality !== 'local' || endpoint.scopeId !== scope.scopeId) throw new Error('explicit local endpoint required');
  const config = ReasoningConfigSchema.parse({ provider: 'registered_endpoint', endpointRef: endpoint.endpointRef, endpointRevision: endpoint.revision,
    ...(endpoint.credentialRef ? { credentialRef: endpoint.credentialRef } : {}), modelId: endpoint.modelId, modelRevision: endpoint.modelRevision,
    protocol: endpoint.protocol, usageUnits: endpoint.usageUnits, attemptLimits: options.limits, cancellation: endpoint.cancellation, fallbacks: [] });
  const usage: LocalEndpointExampleResult['usage'] = []; const counter = new CountingAttemptBudget(config.attemptLimits);
  const budget: IAttemptAuthorizer = { authorize: (request) => counter.authorize(request), record: async (attemptId, quantities, final) => {
    await counter.record(attemptId, quantities, final); usage.push({ attemptId, quantities: { ...quantities }, final });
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
