/**
 * @module api/runtime/callRoute
 *
 * Where a call is sent: the provider and model it names, or the ones its router picks, on credentials that are for that
 * provider. `generateText()`, `streamText()` and the GMI's completion gateway ask the router here, so it is told the
 * same about a call by each, and its answer is read the same way.
 */
import { createContentSafeConsole } from '../../core/logging/contentSafeConsole.js';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry.js';
import { applyRoutedSelection, mergeRequestParams, type GenerateTextOptions } from '../generateText.js';
import { resolveModelOption, resolveProvider } from '../model.js';
import { hostPolicyToRouteParams, mergeRequiredCapabilities } from './hostPolicy.js';
import { providerHealthKey } from './providerHealthKey.js';
import { toolInputNames } from './toolAdapter.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('model_router');

/** The options of a call that say where it goes. */
type RoutedOptions = Pick<GenerateTextOptions, 'router' | 'routerParams' | 'hostPolicy' | 'policyTier' | 'apiKey' | 'baseUrl'>;

/** The provider and model a call runs on, and what its router changes about it. */
export interface PickedModel {
  providerId: string;
  modelId: string;
  /**
   * Whether this is the provider the call named, the one its own key and base URL are for. A router that picks another
   * sends the call there on that provider's own credentials, as a fallback leg runs.
   */
  ownProvider: boolean;
  /** The router takes the tools off the call. */
  omitTools: boolean;
  /** Request fields the router adds, under the caller's own. */
  requestParams?: Record<string, unknown>;
}

/**
 * The model a call names, or the one its router picks. A router that answers with nothing leaves the call as it is, and
 * so does one that throws, which is logged.
 *
 * @param named - The provider and model the call names.
 * @param opts - The call's router, its hints and its policy.
 * @param hintsOf - What the call itself tells the router, where `routerParams` does not. Read only when there is one.
 * @returns The pick at once when the call has no router: its key and the defaults are then read at the moment it was made.
 */
export function pickModel(
  named: { providerId: string; modelId: string },
  opts: RoutedOptions,
  hintsOf: () => { taskHint: string; toolNames: readonly string[] },
): PickedModel | Promise<PickedModel> {
  const credentials = { apiKey: opts.apiKey, baseUrl: opts.baseUrl };
  const settled = (picked: Omit<PickedModel, 'ownProvider'>): PickedModel => {
    const { providerId, modelId } = picked.modelId === 'router-default' ? applyRoutedSelection(picked, undefined, credentials) : picked;
    return { ...picked, providerId, modelId, ownProvider: providerId === named.providerId };
  };
  const asNamed = { ...named, omitTools: false };
  if (!opts.router) return settled(asNamed);
  return askRouter(opts.router, named, opts, credentials, hintsOf).then((picked) => settled(picked ?? asNamed));
}

/** Asks the router. Undefined when it throws, which is logged. */
async function askRouter(
  router: NonNullable<RoutedOptions['router']>,
  named: { providerId: string; modelId: string },
  opts: RoutedOptions,
  credentials: { apiKey?: string; baseUrl?: string },
  hintsOf: () => { taskHint: string; toolNames: readonly string[] },
): Promise<Omit<PickedModel, 'ownProvider'> | undefined> {
  try {
    const { taskHint, toolNames } = hintsOf();
    const host = hostPolicyToRouteParams(opts.hostPolicy);
    const own = opts.routerParams;
    const answer = await router.selectModel(
      {
        ...host,
        ...own,
        taskHint: own?.taskHint ?? taskHint,
        optimizationPreference: own?.optimizationPreference ?? host.optimizationPreference ?? 'balanced',
        requiredCapabilities: mergeRequiredCapabilities(
          host.requiredCapabilities,
          own?.requiredCapabilities,
          toolNames.length > 0 ? ['function_calling'] : undefined,
        ),
        preferredProviderIds: own?.preferredProviderIds ?? host.preferredProviderIds,
        policyTier: own?.policyTier ?? opts.policyTier ?? host.policyTier,
      },
      undefined,
    );
    return applyRoutedSelection(named, answer, credentials);
  } catch (error) {
    console.warn('[agentos] Model router error, falling back to standard resolution:', error);
    return undefined;
  }
}

/** Where one call of `generateText()` or `streamText()` goes, and on what. */
export interface CallRoute extends PickedModel {
  resolved: ReturnType<typeof resolveProvider>;
  /** The call's own provider-only fields, over those its router adds. */
  customModelParams: GenerateTextOptions['customModelParams'];
  /** The id the provider's health is recorded under for this call. */
  healthId: string;
  /** Whether the call goes to another provider or model than it named: its router's pick, or a credential's reroute. */
  moved: boolean;
}

/** Finds where a call goes: the model it names or its router picks, and the credentials it is sent on. */
export async function routeCall(opts: GenerateTextOptions): Promise<CallRoute> {
  const named = resolveModelOption(opts, 'text');
  // Read with the model they are for, before anything is awaited: a host may reuse its options object for its next call.
  const { apiKey, baseUrl, customModelParams } = opts;
  // An agency seat resolves strictly: no provider-less default, no reroute.
  const strict = opts.__strictCredentials === true;
  const pick = pickModel(named, opts, () => ({
    taskHint: (typeof opts.system === 'string' ? opts.system : undefined) ?? opts.prompt ?? '',
    toolNames: toolInputNames(opts.tools),
  }));
  // Without a router nothing is awaited: the default provider and the environment are read as they are now.
  const picked = pick instanceof Promise ? await pick : pick;
  const { providerId, modelId, ownProvider } = picked;
  // A call a router moved to another provider takes none of its own key and URL there, and only a seat's call carries
  // the strict flag.
  const resolved = resolveProvider(
    providerId,
    modelId,
    ownProvider ? { apiKey, baseUrl, strict } : strict ? { strict } : undefined,
  );
  // A blank baseUrl counts here and changes nothing: resolveProvider drops it, so the record is the provider's own.
  const ownCredentials = ownProvider && (apiKey !== undefined || baseUrl !== undefined);
  // A key or base URL of the call's own, when it differs from the provider's, has a health record of its own. So do the
  // credentials a seat's strict resolution reaches when they differ from the provider's: a default that names no provider
  // serves the provider's other callers and never a seat. The provider's are read quietly: that lookup sends nothing, to
  // OpenRouter or anywhere else.
  const healthId = providerHealthKey(
    resolved,
    ownCredentials || strict ? () => resolveProvider(providerId, modelId, { quiet: true }) : undefined,
  );
  return {
    ...picked,
    customModelParams: mergeRequestParams(picked.requestParams, customModelParams),
    resolved,
    healthId,
    moved: !ownProvider || modelId !== named.modelId || resolved.providerId !== providerId,
  };
}

/**
 * The error of a call to a provider whose circuit is open: it failed a moment ago (a 402, a 401), and is left alone
 * until its cooldown ends (`LLMProviderHealthRegistry` holds the policy). `isRetryableError()` reads the status, so the
 * call goes on to a fallback as after any passing failure, without a request to a provider known to be down.
 */
export class LLMProviderCircuitOpenError extends Error {
  readonly httpStatus = 503;
  constructor(providerId: string, healthId: string) {
    super(`[503] Provider '${providerId}' circuit open; cooldown ${globalLLMProviderHealth.getStats(healthId)?.cooldownRemainingMs ?? 0}ms`);
    this.name = 'LLMProviderCircuitOpenError';
  }
}

/** Refuses a call to a provider whose circuit is open. Runs before anything is set up for it. */
export function assertCircuitClosed(providerId: string, healthId: string): void {
  if (globalLLMProviderHealth.isOpen(healthId)) throw new LLMProviderCircuitOpenError(providerId, healthId);
}
