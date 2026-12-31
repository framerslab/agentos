import { describe, expect, it } from 'vitest';
import { guardPerCallOptions, POOL_DENIED_KEYS, PANEL_ALLOWED_KEYS, CUSTOM_MODEL_PARAMS_DENIED_PANEL } from '../guard.js';
import { AgencyConfigError } from '../../../types.js';
import type { GenerateTextOptions } from '../../../generateText.js';

/**
 * Every key of GenerateTextOptions, each sorted into allow or deny under
 * `panel`. A key added to the interface makes this object incomplete and
 * the typecheck job red, which is the decision point the spec asks for.
 */
const PANEL_DECISION: Record<keyof GenerateTextOptions, 'allow' | 'deny'> = {
  provider: 'deny', model: 'deny', prompt: 'deny', system: 'deny', messages: 'deny', tools: 'deny', toolChoice: 'allow',
  requestTimeout: 'allow', maxSteps: 'deny', toolMode: 'deny', temperature: 'allow', topP: 'allow', frequencyPenalty: 'allow',
  presencePenalty: 'allow', maxTokens: 'allow', thinking: 'allow', effort: 'allow', promptCacheKey: 'allow',
  promptCacheRetention: 'allow', serviceTier: 'allow', cache: 'allow', sessionId: 'allow', cacheDiagnostics: 'allow',
  customModelParams: 'allow', apiKey: 'deny', baseUrl: 'deny', usageLedger: 'allow', chainOfThought: 'allow', planning: 'allow',
  fallbackProviders: 'deny', onFallback: 'deny', source: 'allow', __rootStartedAt: 'deny', __fallbackDepth: 'deny', __hopBase: 'deny',
  __fallbackWalk: 'deny', router: 'deny', routerParams: 'deny', hostPolicy: 'deny', policyTier: 'deny', onBeforeGeneration: 'deny',
  onAfterGeneration: 'allow', onBeforeToolExecution: 'allow', __approvalGate: 'allow', __strictCredentials: 'deny',
  __panelDeadline: 'allow', __maskError: 'deny', responseFormat: 'deny', _responseFormat: 'deny', _responseFormatBuilder: 'deny',
  _schemaInstruction: 'deny', _transcriptIncludeTrailingCallerMessages: 'deny', _continuation: 'deny',
  // Added on master after the allow list was written, and allowed: each can stop a seat's call, none moves a seat off its seating.
  budget: 'allow', hookErrors: 'allow', abortSignal: 'allow',
  // Added on master later, and allowed: maxAttempts caps a seat's requests, onAttempt reports each; neither moves a seat off its seating.
  maxAttempts: 'allow', onAttempt: 'allow',
  // Added later, and denied: streamObject sets it on its own streamText call; a panel call would hand every seat one callback.
  __onUsageReport: 'deny',
  // Added later, and denied for the same reason: agent() sets it on its own streams.
  __onLeftUnread: 'deny',
  // Added later, and allowed: accountIdOf names the account a usage event reports; it changes nothing a seat sends.
  accountIdOf: 'allow',
  // Added later, and denied: agent() sets it on its own calls to name the caller their tools run for; a host's call does not carry it.
  _callerUser: 'deny',
  // Added later, and denied: agent() sets it beside its own system prompt; a panel call would change what every seat's prompt ends with.
  _hardLimitsText: 'deny',
  // Added later, and allowed: store says whether OpenAI keeps each seat's output; it moves no seat off its seating.
  store: 'allow',
  // Added later, and denied: guards would judge the one prompt once per seat and the chair, and each seat's reply
  // apart from the panel's answer; __guardRun and __emptyPrompt are set by the guards wrapper alone.
  guards: 'deny', __guardRun: 'deny', __emptyPrompt: 'deny',
  // Added later, and denied: a session sets it to read its own history once its memory check has run; a panel call has
  // no session history.
  __historyAtStart: 'deny',
  // Added later, and denied: a session sets it to inject per-turn system posture before model calls; a panel call must
  // not override each seat's system prompt.
  __systemAtStart: 'deny',
  // Added later, and denied: applyMemoryProvider sets it to expose the call's recall block to output guards; a panel
  // call must not share one recall reader across seats.
  __memoryContext: 'deny',
  // Added later, and denied: the fallback walk sets it on each leg to collect a failed leg's billed usage; a panel
  // call would hand every seat one collector.
  __onFailedUsage: 'deny',
};

describe('the pooled guard (deny list, presence not value)', () => {
  it.each([...POOL_DENIED_KEYS])('rejects %s present, also as undefined', (key) => {
    expect(() => guardPerCallOptions({ [key]: 'x' }, 'pool')).toThrow(AgencyConfigError);
    expect(() => guardPerCallOptions({ [key]: undefined }, 'pool')).toThrow(AgencyConfigError);
  });
  it('rejects customModelParams.model and .models, passes other params and unrelated keys', () => {
    expect(() => guardPerCallOptions({ customModelParams: { model: 'x' } }, 'pool')).toThrow(AgencyConfigError);
    expect(() => guardPerCallOptions({ customModelParams: { models: ['x'] } }, 'pool')).toThrow(AgencyConfigError);
    expect(() => guardPerCallOptions({ customModelParams: { provider: { sort: 'throughput' } }, system: 's', temperature: 0.1 }, 'pool')).not.toThrow();
    expect(() => guardPerCallOptions(undefined, 'pool')).not.toThrow();
  });
});

describe('the panel guard (allow list)', () => {
  it('sorts every GenerateTextOptions key as decided', () => {
    for (const [key, decision] of Object.entries(PANEL_DECISION)) {
      const call = () => guardPerCallOptions({ [key]: key === 'customModelParams' ? { temperature: 1 } : 'x' }, 'panel');
      if (decision === 'allow') expect(call, key).not.toThrow(); else expect(call, key).toThrow(AgencyConfigError);
    }
    expect(new Set(PANEL_ALLOWED_KEYS)).toEqual(new Set(Object.entries(PANEL_DECISION).filter(([, d]) => d === 'allow').map(([k]) => k)));
  });
  it('bars the nine customModelParams keys and passes others', () => {
    for (const k of CUSTOM_MODEL_PARAMS_DENIED_PANEL) expect(() => guardPerCallOptions({ customModelParams: { [k]: 1 } }, 'panel'), k).toThrow(AgencyConfigError);
    expect(() => guardPerCallOptions({ customModelParams: { provider: { order: ['Groq'] } } }, 'panel')).not.toThrow();
  });
  it('rejects an unknown key too', () => {
    expect(() => guardPerCallOptions({ somethingNew: 1 }, 'panel')).toThrow(AgencyConfigError);
  });
});

describe('per-call options added on master after the lists were written', () => {
  it('lets a spend budget, hookErrors, an abort signal, maxAttempts, onAttempt and accountIdOf through, under panel and in a pooled agency', () => {
    const opts = {
      budget: { maxCostUSD: 1 },
      hookErrors: 'throw',
      abortSignal: new AbortController().signal,
      maxAttempts: 2,
      onAttempt: () => undefined,
      accountIdOf: () => 'acct-1',
    };
    expect(() => guardPerCallOptions(opts, 'panel')).not.toThrow();
    expect(() => guardPerCallOptions(opts, 'pool')).not.toThrow();
  });
});
