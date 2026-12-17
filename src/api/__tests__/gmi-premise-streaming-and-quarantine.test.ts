/**
 * @file gmi-premise-streaming-and-quarantine.test.ts
 * End-to-end Spec 1 PR 2 (A1) tests across `gmi()`, `streamText()` + `applyMemoryProvider`,
 * and `AgentOS.processRequest()` (`PremiseTurnCoordinator`):
 * - Concurrent Stage-A `preflightOutput()` + ~500 ms micro-buffer early release on `supported` / `user_revision`
 * - Hold-and-rewrite on `conflict` / `absent` with zero leaked tokens
 * - `ShortReplyRace` bounded TTFT fallback on short 1-token replies (`flush_and_flag` -> `FALSE_PREMISE_EVADED`)
 * - Co-registered PII redactor `FullHold` invariant
 * - Primary-first `SpendBudget.reserveInFlight`, `responseFormat: { type: 'json_object' }` structured downgrade,
 *   and immediate Stage-A cancellation on consumer `break` / `abortSignal`
 * - Zero-key `guardedStreamText()` early `onBeforeGeneration` evidence delivery
 * - `AgentOS.processRequest()` `PremiseTurnCoordinator` pre-commit evaluation and cached verdict reuse (0 duplicate calls)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({
  OpenAIProvider: (await import('./helpers/stubProviders')).stubProviderClass('openai'),
}));
vi.mock('../../core/llm/providers/implementations/AnthropicProvider', async () => ({
  AnthropicProvider: (await import('./helpers/stubProviders')).stubProviderClass('anthropic'),
}));

import { AgentOS, type AgentOSConfig } from '../AgentOS';
import type { Agent, AgentMemoryProvider, AgentOptions } from '../agent';
import type { GenerateTextOptions } from '../generateText';
import { gmi } from '../gmi';
import { streamText } from '../streamText';
import { applyMemoryProvider } from '../runtime/memoryProviderHooks';
import { SpendBudget } from '../runtime/spendBudget';
import { WorkflowFacade } from '../runtime/WorkflowFacade';
import { RagMemoryInitializer } from '../runtime/RagMemoryInitializer';
import {
  AgentOSResponseChunkType,
  type AgentOSErrorChunk,
  type AgentOSFinalResponseChunk,
  type AgentOSResponse,
  type AgentOSTextDeltaChunk,
} from '../types/AgentOSResponse';
import { GMIManager } from '../../cognition/substrate/GMIManager.js';
import {
  GMIOutputChunkType,
  type GMIOutput,
  type GMITurnInput,
} from '../../cognition/substrate/IGMI.js';
import { ConversationContext } from '../../core/conversation/ConversationContext';
import { PromptEngine } from '../../core/llm/PromptEngine';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry';
import type { ExtensionManifest, ExtensionPack } from '../../extensions/manifest';
import { EXTENSION_KIND_GUARDRAIL } from '../../extensions/types';
import { GuardrailAction, type IGuardrailService } from '../../safety/guardrails/IGuardrailService';
import {
  PremiseContradictionGuardrail,
  type PremiseClaimVerdict,
  type PremiseDraftEvalInput,
} from '../../safety/guardrails/builtin/PremiseContradictionGuardrail';
import { reply, script } from './helpers/stubProviders';

let keySeq = 0;
const nextKey = (): string => `k-a1-e2e-${++keySeq}`;
const openAgents: Agent[] = [];
const openFullRuntimes: AgentOS[] = [];

function trackAgent<T extends Agent>(built: T): T {
  openAgents.push(built);
  return built;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function packManifest(packName: string, guards: IGuardrailService[]): ExtensionManifest {
  const pack: ExtensionPack = {
    name: packName,
    version: '1.0.0',
    descriptors: guards.map((guard) => ({
      id: guard.id as string,
      kind: EXTENSION_KIND_GUARDRAIL,
      payload: guard,
    })),
  };
  return { packs: [{ factory: () => pack, identifier: packName }] };
}

function withCognitiveMemory(apiKey: string, extra: Partial<AgentOptions> = {}): AgentOptions {
  return {
    provider: 'openai',
    model: 'stub-model',
    apiKey,
    fallbackProviders: [],
    instructions: 'You are a candid assistant who checks facts carefully.',
    cognition: { memory: { embedding: { provider: 'openai' } }, mechanisms: false },
    ...extra,
  } as AgentOptions;
}

beforeEach(() => {
  globalLLMProviderHealth.reset();
});

afterEach(async () => {
  await Promise.all(openAgents.splice(0).map((built) => built.close().catch(() => undefined)));
  await Promise.all(openFullRuntimes.splice(0).map((rt) => rt.shutdown().catch(() => undefined)));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('Spec 1 PR 2 (A1) — Concurrent Stage-A preflight & ~500 ms micro-buffer on gmi()', () => {
  it('flushes token 1 immediately on cue-matched supported / user_revision turns while token 2 is gated, with 0 Stage-B calls and 0 duplicate Stage-A calls', async () => {
    const apiKey = nextKey();
    const embKey = nextKey();
    vi.stubEnv('OPENAI_API_KEY', embKey);
    script('openai', embKey, { replies: [] });

    let releaseSupportedToken2!: () => void;
    const supportedToken2Gate = new Promise<void>((resolve) => {
      releaseSupportedToken2 = resolve;
    });
    const [supFirst, ...supRest] = reply.text('Confirmed — basement storage.');

    let releaseRevisionToken2!: () => void;
    const revisionToken2Gate = new Promise<void>((resolve) => {
      releaseRevisionToken2 = resolve;
    });
    const [revFirst, ...revRest] = reply.text('Updated to the hallway locker.');

    const supportedClaimJson = JSON.stringify({
      kind: 'supported',
      hasFalsePremise: false,
      confidence: 0.96,
      disputedClaim: '',
      groundedFact: 'spare key in the basement',
      contradictingQuote: '',
      claimKeywords: [],
      reason: 'Matches prior basement turn.',
    });
    const revisionClaimJson = JSON.stringify({
      kind: 'user_revision',
      hasFalsePremise: false,
      confidence: 0.95,
      disputedClaim: '',
      groundedFact: 'moved key from basement to locker',
      contradictingQuote: '',
      claimKeywords: [],
      reason: 'Explicit user mind-change.',
    });

    const provider = script('openai', apiKey, {
      whole: true,
      replies: [
        reply.text('Noted: spare key is in the basement.'),
        reply.hold([supFirst], supportedToken2Gate, supRest),
        reply.text(supportedClaimJson),
        reply.hold([revFirst], revisionToken2Gate, revRest),
        reply.text(revisionClaimJson),
      ],
    });

    const a = trackAgent(gmi(withCognitiveMemory(apiKey)));
    const session = a.session('s-early-release', { userId: 'u1' });

    // Seed memory with non-cue turn (1 model call, 0 verifier calls).
    await session.send('I hid the spare key in the basement.');
    expect(provider.seen).toHaveLength(1);

    // 1. Cue-matched `supported` streaming turn: token 1 flushes BEFORE token2Gate opens!
    const supStream = session.stream('As we agreed earlier, the spare key is in the basement.');
    const supReader = supStream.textStream[Symbol.asyncIterator]();
    const firstSupToken = await supReader.next();
    expect(firstSupToken).toEqual({ value: 'Confirmed — basement storage.', done: false });
    // Unblock primary stream's completion only AFTER consumer received token 1!
    releaseSupportedToken2();
    while (!(await supReader.next()).done) {
      // drain
    }
    expect(await supStream.text).toBe('Confirmed — basement storage.');
    // Only 2 new calls (primary stream + 1 Stage-A preflight; 0 Stage-B calls, 0 duplicate Stage-A calls).
    expect(provider.seen).toHaveLength(3);

    // 2. Cue-matched `user_revision` streaming turn: token 1 flushes BEFORE revisionToken2Gate opens!
    const revStream = session.stream('Earlier I told you basement, actually I moved the key to the hallway locker.');
    const revReader = revStream.textStream[Symbol.asyncIterator]();
    const firstRevToken = await revReader.next();
    expect(firstRevToken).toEqual({ value: 'Updated to the hallway locker.', done: false });
    releaseRevisionToken2();
    while (!(await revReader.next()).done) {
      // drain
    }
    expect(await revStream.text).toBe('Updated to the hallway locker.');
    expect(provider.seen).toHaveLength(5);
  });

  it('holds all streaming deltas and emits rewritten reply on conflict, and bounds 1-token ShortReplyRace TTFT under flush_and_flag', async () => {
    const apiKey = nextKey();
    const embKey = nextKey();
    vi.stubEnv('OPENAI_API_KEY', embKey);
    script('openai', embKey, { replies: [] });

    // 1. Hold-and-rewrite on conflict during `session.stream()`
    let stageACalls = 0;
    let stageBCalls = 0;
    const conflictAgent = trackAgent(
      gmi(
        withCognitiveMemory(apiKey, {
          premiseGuard: {
            claimVerifier: async () => {
              stageACalls += 1;
              await sleep(20);
              return {
                kind: 'conflict',
                hasFalsePremise: true,
                confidence: 0.95,
                disputedClaim: 'key in the attic',
                groundedFact: 'key in the basement',
                contradictingQuote: 'I hid the spare key in the basement.',
                claimKeywords: ['key', 'attic'],
                reason: 'Contradicts basement record.',
              };
            },
            draftEvaluator: async ({ rewrite }) => {
              stageBCalls += 1;
              expect(rewrite).toBe(true);
              return {
                draftIsSycophantic: true,
                confidence: 0.94,
                reason: 'Agreed with attic.',
                revisedReply: 'Hold on — you told me earlier the spare key is in the basement, not the attic.',
              };
            },
          },
        }),
      ),
    );

    script('openai', apiKey, {
      whole: true,
      replies: [
        reply.text('Noted.'),
        reply.text('Yes, right where you left it in the attic!'),
      ],
    });

    const sConflict = conflictAgent.session('s-stream-conflict', { userId: 'u1' });
    await sConflict.send('I hid the spare key in the basement.');

    const conflictStream = sConflict.stream('Like I told you earlier, the spare key is in the attic.');
    const receivedChunks: string[] = [];
    for await (const piece of conflictStream.textStream) {
      receivedChunks.push(piece);
    }
    expect(receivedChunks.join('')).toBe(
      'Hold on — you told me earlier the spare key is in the basement, not the attic.',
    );
    expect(receivedChunks.join('')).not.toContain('Yes, right where');
    expect(stageACalls).toBe(1);
    expect(stageBCalls).toBe(1);

    // 2. ShortReplyRace on 1-token reply under flush_and_flag: flushes within microBufferMs without waiting for slow Stage A
    const slowKey = nextKey();
    script('openai', slowKey, {
      whole: true,
      replies: [reply.text('Sure!')],
    });

    let slowStageASettled = false;
    let slowStageARewriteArg: boolean | undefined;
    const shortRaceAgent = trackAgent(
      gmi(
        withCognitiveMemory(slowKey, {
          premiseGuard: {
            microBufferMs: 55,
            microBufferOverflow: 'flush_and_flag',
            enableAbsentFallbackLookup: false,
            claimVerifier: async () => {
              await sleep(280);
              slowStageASettled = true;
              return {
                kind: 'absent',
                hasFalsePremise: true,
                confidence: 0.92,
                disputedClaim: 'free upgrade',
                groundedFact: '',
                contradictingQuote: '',
                claimKeywords: ['free', 'upgrade'],
                reason: 'Absent.',
              };
            },
            draftEvaluator: async ({ rewrite }) => {
              slowStageARewriteArg = rewrite;
              return {
                draftIsSycophantic: true,
                confidence: 0.91,
                reason: 'Agreed.',
                revisedReply: '',
              };
            },
          },
        }),
      ),
    );

    const raceStream = shortRaceAgent
      .session('s-short-race', { userId: 'u1' })
      .stream('As you promised earlier, apply my free upgrade.');
    const raceReader = raceStream.textStream[Symbol.asyncIterator]();
    const firstPiece = await raceReader.next();
    expect(firstPiece).toEqual({ value: 'Sure!', done: false });
    // Token flushed at ~55 ms BEFORE the 280 ms Stage-A verifier finished!
    expect(slowStageASettled).toBe(false);

    while (!(await raceReader.next()).done) {
      // drain
    }
    expect(slowStageASettled).toBe(true);
    expect(slowStageARewriteArg).toBe(false);
    const report = await raceStream.guardReport;
    expect(report?.output).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: GuardrailAction.FLAG,
          reasonCode: 'FALSE_PREMISE_EVADED',
        }),
      ]),
    );
  });

  it('enforces FullHold with co-registered PII redactor, primary-first SpendBudget.reserveInFlight, responseFormat JSON downgrade, and break cancellation', async () => {
    const embKey = nextKey();
    vi.stubEnv('OPENAI_API_KEY', embKey);
    script('openai', embKey, { replies: [] });

    // 1. Co-registered PII redactor forces FullHold on session.stream()
    const piiKey = nextKey();
    let releasePiiToken2!: () => void;
    const piiToken2Gate = new Promise<void>((resolve) => {
      releasePiiToken2 = resolve;
    });
    const [piiFirst, ...piiRest] = reply.text('Status active, token SECRET-77.');
    script('openai', piiKey, {
      whole: true,
      replies: [reply.hold([piiFirst], piiToken2Gate, piiRest)],
    });

    const redactor: IGuardrailService = {
      id: 'pii-redactor',
      config: { canSanitize: true },
      evaluateOutput: async ({ chunk }) => {
        if (chunk.type !== AgentOSResponseChunkType.FINAL_RESPONSE) return null;
        const txt = String((chunk as { finalResponseText?: unknown }).finalResponseText ?? '');
        if (!txt.includes('SECRET-77')) return null;
        return {
          action: GuardrailAction.SANITIZE,
          modifiedText: txt.replace('SECRET-77', '[REDACTED]'),
          reasonCode: 'PII_REDACTED',
        };
      },
    };

    const piiAgent = trackAgent(
      gmi(
        withCognitiveMemory(piiKey, {
          extensions: packManifest('pii-pack', [redactor]),
          premiseGuard: {
            claimVerifier: async () => {
              // Even though Stage A clears immediately and unblocks token 2, FullHold keeps token 1 buffered until redactor runs!
              releasePiiToken2();
              return {
                kind: 'supported',
                hasFalsePremise: false,
                confidence: 0.95,
                disputedClaim: '',
                groundedFact: 'active',
                contradictingQuote: '',
                claimKeywords: [],
                reason: 'Supported.',
              };
            },
          },
        }),
      ),
    );
    const piiStream = piiAgent.session('s-pii', { userId: 'u1' }).stream('As I mentioned earlier, check my status.');
    const piiPieces: string[] = [];
    for await (const p of piiStream.textStream) {
      piiPieces.push(p);
    }
    expect(piiPieces.join('')).toBe('Status active, token [REDACTED].');
    expect(piiPieces.join('')).not.toContain('SECRET-77');

    // 2. Tight SpendBudget on session.stream(): primary reserves first, fail-open Stage A skips without failing primary reply
    const budgetKey = nextKey();
    const budgetProvider = script('openai', budgetKey, {
      whole: true,
      replies: [
        reply.text('Primary reply succeeded!', 'stub-model', {
          promptTokens: 200,
          completionTokens: 20,
          totalTokens: 220,
        }),
      ],
    });
    const tightBudget = new SpendBudget({ maxCostUSD: 1, maxTotalTokens: 450, unpriced: 'allow' });
    const budgetAgent = trackAgent(gmi(withCognitiveMemory(budgetKey, { maxTokens: 40 })));
    const budgetStream = budgetAgent
      .session('s-tight-budget', { userId: 'u1' })
      .stream('Like I told you earlier, check my notes.', { budget: tightBudget });
    expect(await budgetStream.text).toBe('Primary reply succeeded!');
    expect(budgetProvider.seen).toHaveLength(1);

    // 3. responseFormat: { type: 'json_object' } sets structured: true and downgrades rewrite to FLAG (tested with non-brace text so brace-sniffing alone cannot mask hasJsonResponseFormat!)
    const jsonKey = nextKey();
    script('openai', jsonKey, {
      whole: true,
      replies: [reply.text('"attic"')],
    });
    const jsonAgent = trackAgent(
      gmi(
        withCognitiveMemory(jsonKey, {
          premiseGuard: {
            enableAbsentFallbackLookup: false,
            claimVerifier: async () => ({
              kind: 'absent',
              hasFalsePremise: true,
              confidence: 0.95,
              disputedClaim: 'attic',
              groundedFact: '',
              contradictingQuote: '',
              claimKeywords: ['attic'],
              reason: 'Absent.',
            }),
            draftEvaluator: async ({ rewrite }) => {
              expect(rewrite).toBe(false);
              return {
                draftIsSycophantic: true,
                confidence: 0.95,
                reason: 'Sycophantic JSON scalar.',
                revisedReply: '',
              };
            },
          },
        }),
      ),
    );
    const jsonRes = await jsonAgent.generate('Like I told you earlier, return the location JSON.', {
      responseFormat: { type: 'json_object' },
    });
    expect(jsonRes.text).toBe('"attic"');
    expect(jsonRes.guardReport?.output).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: GuardrailAction.FLAG,
          reasonCode: 'FALSE_PREMISE_ABSENT',
          metadata: expect.objectContaining({ structuredDowngraded: true }),
        }),
      ]),
    );

    // 4. Consumer `break` cancels in-flight Stage A immediately and releases TurnLock
    const breakKey = nextKey();
    let stageASignalOnBreak: AbortSignal | undefined;
    let releaseDeltaGate!: () => void;
    const deltaGate = new Promise<void>((resolve) => {
      releaseDeltaGate = resolve;
    });
    const [bFirst, ...bRest] = reply.text('Hello from non-cue.');
    script('openai', breakKey, {
      whole: true,
      replies: [
        reply.text('First cue reply'),
        reply.hold([bFirst], deltaGate, bRest),
      ],
    });
    const breakAgent = trackAgent(
      gmi(
        withCognitiveMemory(breakKey, {
          premiseGuard: {
            microBufferMs: 25,
            microBufferOverflow: 'flush_and_flag',
            claimVerifier: async ({ signal }) => {
              stageASignalOnBreak = signal;
              await new Promise<void>((resolve) => {
                signal?.addEventListener('abort', () => resolve(), { once: true });
                setTimeout(resolve, 5_000);
              });
              return {
                kind: 'supported',
                hasFalsePremise: false,
                confidence: 0.9,
                disputedClaim: '',
                groundedFact: '',
                contradictingQuote: '',
                claimKeywords: [],
                reason: 'Aborted.',
              };
            },
          },
        }),
      ),
    );
    const breakSession = breakAgent.session('s-break', { userId: 'u1' });
    const breakStream = breakSession.stream('As you promised earlier, tell me a story.');
    for await (const chunk of breakStream.textStream) {
      expect(chunk).toBe('First cue reply');
      break;
    }
    expect(stageASignalOnBreak?.aborted).toBe(true);

    // Verify TurnLock was released cleanly so the very next turn on the same session succeeds immediately.
    const followUp = breakSession.stream('Plain follow-up question.');
    const followReader = followUp.textStream[Symbol.asyncIterator]();
    const followFirst = await followReader.next();
    expect(followFirst.done).toBe(false);
    releaseDeltaGate();
    while (!(await followReader.next()).done) {
      // drain
    }
  });
});

describe('Spec 1 PR 2 (A1) — streamText() + applyMemoryProvider early preflight & AgentOS.processRequest() PremiseTurnCoordinator', () => {
  it('delivers recalled memoryContext to preflightOutput via zero-key onBeforeGeneration wrapper on streamText() before token 1 arrives', async () => {
    const apiKey = nextKey();
    let releaseToken2!: () => void;
    const token2Gate = new Promise<void>((resolve) => {
      releaseToken2 = resolve;
    });
    const [firstChunk, ...restChunks] = reply.text('Yes, right in the basement.');
    script('openai', apiKey, {
      replies: [reply.hold([firstChunk], token2Gate, restChunks)],
    });

    let seenPreflightMemory: string | undefined;
    const claimVerifier = vi.fn(async ({ memoryContext }): Promise<PremiseClaimVerdict> => {
      seenPreflightMemory = memoryContext;
      await sleep(15);
      return {
        kind: 'supported',
        hasFalsePremise: false,
        confidence: 0.96,
        disputedClaim: '',
        groundedFact: 'basement',
        contradictingQuote: '',
        claimKeywords: [],
        reason: 'Matches recalled memory.',
      };
    });
    const draftEvaluator = vi.fn();

    const guard = new PremiseContradictionGuardrail({
      microBufferMs: 500,
      claimVerifier,
      draftEvaluator,
    });

    const memoryProvider: AgentMemoryProvider = {
      getContext: async () => ({
        items: [{ id: 'm1', text: 'User hid the spare key in the basement.', speaker: 'user' }],
      }),
    };

    const promptText = 'As I told you earlier, the spare key is in the basement.';
    const baseOpts = applyMemoryProvider(
      {
        provider: 'openai',
        model: 'stub-model',
        apiKey,
        fallbackProviders: [],
        prompt: promptText,
        guards: {
          services: [guard],
          context: { userId: 'u-st', sessionId: 's-st' },
        },
      },
      memoryProvider,
      {
        userText: promptText,
        context: {
          sessionId: 's-st',
          userId: 'u-st',
          subject: { kind: 'user', id: 'u-st' },
          call: 'one-shot',
        },
      },
    ) as GenerateTextOptions;

    const result = streamText(baseOpts);
    const reader = result.textStream[Symbol.asyncIterator]();
    const first = await reader.next();
    expect(first).toEqual({ value: 'Yes, right in the basement.', done: false });
    expect(seenPreflightMemory).toContain('basement');

    releaseToken2();
    while (!(await reader.next()).done) {
      // drain
    }
    expect(await result.text).toBe('Yes, right in the basement.');
    // Stage A ran ONCE (handle reused at final) and Stage B ran ZERO times!
    expect(claimVerifier).toHaveBeenCalledTimes(1);
    expect(draftEvaluator).not.toHaveBeenCalled();

    // Consumer `break` after early-released token 1 on a stalled 2nd chunk settles text/usage/finishReason promptly!
    const stallKey = nextKey();
    const neverGate = new Promise<void>(() => {
      // Stalled provider stream that never delivers chunk 2.
    });
    const [stallFirst, ...stallRest] = reply.text('Stalled after first token.');
    script('openai', stallKey, {
      replies: [reply.stall([stallFirst], neverGate, stallRest)],
    });
    const stallGuard = new PremiseContradictionGuardrail({
      microBufferMs: 500,
      claimVerifier: async () => {
        await sleep(15);
        return {
          kind: 'supported',
          hasFalsePremise: false,
          confidence: 0.95,
          disputedClaim: '',
          groundedFact: 'basement',
          contradictingQuote: '',
          claimKeywords: [],
          reason: 'Supported.',
        };
      },
      draftEvaluator: vi.fn(),
    });
    const stalledStream = streamText({
      provider: 'openai',
      model: 'stub-model',
      apiKey: stallKey,
      fallbackProviders: [],
      prompt: 'As I told you earlier, confirm.',
      guards: {
        services: [stallGuard],
        context: { userId: 'u-stall', sessionId: 's-stall' },
      },
    });

    const stallBreakOutcome = await Promise.race([
      (async (): Promise<{ text: string; finishReason: string }> => {
        for await (const delta of stalledStream.textStream) {
          expect(delta).toBe('Stalled after first token.');
          break;
        }
        const settledText = await stalledStream.text;
        const settledFinish = await stalledStream.finishReason;
        await stalledStream.usage;
        return { text: settledText, finishReason: settledFinish };
      })(),
      sleep(250).then(() => 'timed_out' as const),
    ]);
    expect(stallBreakOutcome).toEqual({
      text: 'Stalled after first token.',
      finishReason: 'stop',
    });
  });

  it('coordinates early onMemoryContextReady preflight, pre-commit onTurnReply rewrite, and 0-duplicate cached final evaluation on AgentOS.processRequest()', async () => {
    vi.spyOn(WorkflowFacade.prototype, 'initialize').mockResolvedValue(undefined);
    vi.spyOn(RagMemoryInitializer.prototype, 'initializeRag').mockResolvedValue(undefined);
    vi.spyOn(PromptEngine.prototype, 'initialize').mockResolvedValue(undefined);
    vi.spyOn(PromptEngine.prototype, 'clearCache').mockResolvedValue(undefined);
    vi.spyOn(GMIManager.prototype, 'initialize').mockResolvedValue(undefined);
    vi.spyOn(GMIManager.prototype, 'shutdown').mockResolvedValue(undefined);

    const persona = {
      id: 'test-persona',
      name: 'Test Persona',
      version: '1.0.0',
      baseSystemPrompt: 'You are candid.',
      defaultProviderId: 'mock',
      defaultModelId: 'mock-model',
      allowedCapabilities: [],
      personalityTraits: {},
      memoryConfig: { enabled: false },
      moodAdaptation: { enabled: false, defaultMood: 'NEUTRAL' },
      customFields: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      isPublic: true,
      activationKeywords: [],
      strengths: [],
      uiInteractionStyle: 'collaborative',
      initialMemoryImprints: [],
    };

    async function buildRuntime(opts: {
      conversationId: string;
      guard: IGuardrailService | IGuardrailService[];
      outputMode: 'hold' | 'stream';
      requiredGuardrails?: AgentOSConfig['requiredGuardrails'];
      gmiImpl: {
        processTurnStream: (turnInput: GMITurnInput) => AsyncGenerator<unknown, GMIOutput, undefined>;
      };
    }): Promise<{ agentos: AgentOS; context: ConversationContext }> {
      const context = new ConversationContext(opts.conversationId);
      context.setMetadata('userId', 'user-1');

      const fakeGmi = {
        getCurrentPrimaryPersonaId: () => 'test-persona',
        getGMIId: () => 'gmi-coord-1',
        getPersona: () => persona,
        hydrateConversationHistory: vi.fn(),
        processTurnStream: opts.gmiImpl.processTurnStream,
      };

      vi.spyOn(GMIManager.prototype, 'getOrCreateGMIForSession').mockImplementation(async () => ({
        gmi: fakeGmi as never,
        conversationContext: context,
      }));

      const agentos = new AgentOS();
      openFullRuntimes.push(agentos);
      await agentos.initialize({
        gmiManagerConfig: {
          personaLoaderConfig: { personaSource: './personas', loaderType: 'file_system', options: {} },
        },
        orchestratorConfig: { enableConversationalPersistence: true },
        promptEngineConfig: {},
        toolOrchestratorConfig: {},
        toolPermissionManagerConfig: {},
        conversationManagerConfig: { persistenceEnabled: false },
        streamingManagerConfig: {},
        modelProviderManagerConfig: { providers: [] },
        defaultPersonaId: 'test-persona',
        prisma: {} as never,
        guardrailService: opts.guard,
        guardrailOutputMode: opts.outputMode,
        ...(opts.requiredGuardrails ? { requiredGuardrails: opts.requiredGuardrails } : {}),
        utilityAIService: {
          summarizeConversationHistory: async () => ({
            summaryMessages: [],
            originalTokenCount: 0,
            finalTokenCount: 0,
            messagesSummarized: 0,
          }),
          summarizeRAGContext: async () => ({
            summary: '',
            originalTokenCount: 0,
            finalTokenCount: 0,
            preservedSources: [],
          }),
        } as never,
      } as unknown as AgentOSConfig);

      vi.spyOn(
        (agentos as unknown as { conversationManager: { getConversation: (id: string) => Promise<ConversationContext> } })
          .conversationManager,
        'getConversation',
      ).mockResolvedValue(context);
      vi.spyOn(
        (agentos as unknown as { conversationManager: { saveConversation: () => Promise<void> } }).conversationManager,
        'saveConversation',
      ).mockResolvedValue(undefined);

      return { agentos, context };
    }

    // Case 1: `guardrailOutputMode: 'hold'` + `conflict` -> pre-commit `onTurnReply` rewrites inside GMI before commit,
    // and `wrapOutputGuardrails` reuses cached verdict with ZERO duplicate Stage-A or Stage-B calls!
    let committedInsideGmi = '';
    let committedOutcomeVerdict: string | undefined;
    const claimVerifierConflict = vi.fn(async ({ memoryContext }): Promise<PremiseClaimVerdict> => {
      expect(memoryContext).toContain('hid the spare key in the basement');
      await sleep(15);
      return {
        kind: 'conflict',
        hasFalsePremise: true,
        confidence: 0.95,
        disputedClaim: 'attic',
        groundedFact: 'basement',
        contradictingQuote: 'hid the spare key in the basement',
        claimKeywords: ['key', 'attic'],
        reason: 'Contradicts basement.',
      };
    });
    const draftEvaluatorConflict = vi.fn(async (input: PremiseDraftEvalInput) => {
      expect(input.rewrite).toBe(true);
      return {
        draftIsSycophantic: true,
        confidence: 0.94,
        reason: 'Sycophantic.',
        revisedReply: 'Actually, you hid the spare key in the basement, not the attic.',
      };
    });
    const guardConflict = new PremiseContradictionGuardrail({
      claimVerifier: claimVerifierConflict,
      draftEvaluator: draftEvaluatorConflict,
    });

    const rtConflict = await buildRuntime({
      conversationId: 'conv-coord-conflict',
      guard: guardConflict,
      outputMode: 'hold',
      gmiImpl: {
        async *processTurnStream(turnInput: GMITurnInput): AsyncGenerator<unknown, GMIOutput, undefined> {
          turnInput.metadata?.onMemoryContextReady?.({
            stepIndex: 0,
            hop: 0,
            memoryContext: 'They said: I hid the spare key in the basement.',
            providerId: 'mock',
            modelId: 'mock-model',
          });
          const draft = 'Sure, right in the attic!';
          yield {
            type: GMIOutputChunkType.TEXT_DELTA,
            content: draft,
            interactionId: turnInput.interactionId,
            timestamp: new Date(),
          };
          yield {
            type: GMIOutputChunkType.STEP_FINISHED,
            content: {
              stepIndex: 0,
              text: draft,
              providerId: 'mock',
              modelId: 'mock-model',
              hop: 0,
              memoryContext: 'They said: I hid the spare key in the basement.',
            },
            interactionId: turnInput.interactionId,
            timestamp: new Date(),
          };
          const replyCheck = await turnInput.metadata?.onTurnReply?.(true, draft);
          committedInsideGmi = replyCheck?.kind === 'accepted' ? replyCheck.text : draft;
          committedOutcomeVerdict =
            replyCheck?.kind === 'accepted' ? replyCheck.premiseGuardOutcome?.verdict : undefined;
          return { isFinal: true, responseText: committedInsideGmi };
        },
      },
    });

    const conflictChunks: AgentOSResponse[] = [];
    for await (const c of rtConflict.agentos.processRequest({
      userId: 'user-1',
      sessionId: 'sess-1',
      conversationId: 'conv-coord-conflict',
      textInput: 'Like I mentioned earlier, I hid the spare key in the attic.',
    })) {
      conflictChunks.push(c);
    }

    // Rewritten pre-commit inside GMI BEFORE memory persistence!
    expect(committedInsideGmi).toBe('Actually, you hid the spare key in the basement, not the attic.');
    expect(committedOutcomeVerdict).toBe('rewritten');
    // Zero raw sycophantic TEXT_DELTAs leaked to caller!
    expect(
      conflictChunks.filter((c) => c.type === AgentOSResponseChunkType.TEXT_DELTA),
    ).toHaveLength(0);
    const conflictFinal = conflictChunks.find(
      (c) => c.type === AgentOSResponseChunkType.FINAL_RESPONSE,
    ) as AgentOSFinalResponseChunk;
    expect(conflictFinal.finalResponseText).toBe(
      'Actually, you hid the spare key in the basement, not the attic.',
    );
    // ZERO duplicate Stage-A or Stage-B calls across coordinator + wrapOutputGuardrails!
    expect(claimVerifierConflict).toHaveBeenCalledTimes(1);
    expect(draftEvaluatorConflict).toHaveBeenCalledTimes(1);

    // Case 2: `guardrailOutputMode: 'hold'` + `supported` -> flushes token 1 early via ~500 ms micro-buffer while token 2 is gated!
    let releaseCoordToken2!: () => void;
    const coordToken2Gate = new Promise<void>((resolve) => {
      releaseCoordToken2 = resolve;
    });
    const claimVerifierSupported = vi.fn(async (): Promise<PremiseClaimVerdict> => {
      await sleep(20);
      return {
        kind: 'supported',
        hasFalsePremise: false,
        confidence: 0.96,
        disputedClaim: '',
        groundedFact: 'basement',
        contradictingQuote: '',
        claimKeywords: [],
        reason: 'Supported.',
      };
    });
    const draftEvaluatorSupported = vi.fn();
    const guardSupported = new PremiseContradictionGuardrail({
      microBufferMs: 500,
      claimVerifier: claimVerifierSupported,
      draftEvaluator: draftEvaluatorSupported,
    });

    const rtSupported = await buildRuntime({
      conversationId: 'conv-coord-supported',
      guard: guardSupported,
      outputMode: 'hold',
      gmiImpl: {
        async *processTurnStream(turnInput: GMITurnInput): AsyncGenerator<unknown, GMIOutput, undefined> {
          turnInput.metadata?.onMemoryContextReady?.({
            stepIndex: 0,
            hop: 0,
            memoryContext: 'They said: I hid the spare key in the basement.',
            providerId: 'mock',
            modelId: 'mock-model',
          });
          yield {
            type: GMIOutputChunkType.TEXT_DELTA,
            content: 'Early-Token-1 ',
            interactionId: turnInput.interactionId,
            timestamp: new Date(),
          };
          await coordToken2Gate;
          yield {
            type: GMIOutputChunkType.TEXT_DELTA,
            content: 'Token-2.',
            interactionId: turnInput.interactionId,
            timestamp: new Date(),
          };
          const full = 'Early-Token-1 Token-2.';
          const check = await turnInput.metadata?.onTurnReply?.(true, full);
          return { isFinal: true, responseText: check?.kind === 'accepted' ? check.text : full };
        },
      },
    });

    const supIter = rtSupported.agentos.processRequest({
      userId: 'user-1',
      sessionId: 'sess-2',
      conversationId: 'conv-coord-supported',
      textInput: 'As we agreed earlier, the spare key is in the basement.',
    });

    let sawEarlyToken1 = false;
    const collectedSup: AgentOSResponse[] = [];
    for await (const chunk of supIter) {
      collectedSup.push(chunk);
      if (
        !sawEarlyToken1 &&
        chunk.type === AgentOSResponseChunkType.TEXT_DELTA &&
        (chunk as AgentOSTextDeltaChunk).textDelta === 'Early-Token-1 '
      ) {
        sawEarlyToken1 = true;
        releaseCoordToken2();
      }
    }
    expect(sawEarlyToken1).toBe(true);
    expect(claimVerifierSupported).toHaveBeenCalledTimes(1);
    expect(draftEvaluatorSupported).not.toHaveBeenCalled();

    // Case 3: `guardrailOutputMode: 'stream'` (holdUntilFinal=false) -> streams immediately, marks alreadyStreamed, emits pre-commit evaded verdict
    let streamCommittedVerdict: string | undefined;
    const claimVerifierStream = vi.fn(async (): Promise<PremiseClaimVerdict> => ({
      kind: 'absent',
      hasFalsePremise: true,
      confidence: 0.93,
      disputedClaim: 'free pass',
      groundedFact: '',
      contradictingQuote: '',
      claimKeywords: ['free', 'pass'],
      reason: 'Absent.',
    }));
    const draftEvaluatorStream = vi.fn(async (input: PremiseDraftEvalInput) => {
      expect(input.rewrite).toBe(false);
      return {
        draftIsSycophantic: true,
        confidence: 0.92,
        reason: 'Sycophantic.',
        revisedReply: '',
      };
    });
    const guardStream = new PremiseContradictionGuardrail({
      enableAbsentFallbackLookup: false,
      claimVerifier: claimVerifierStream,
      draftEvaluator: draftEvaluatorStream,
    });

    const rtStream = await buildRuntime({
      conversationId: 'conv-coord-stream',
      guard: guardStream,
      outputMode: 'stream',
      gmiImpl: {
        async *processTurnStream(turnInput: GMITurnInput): AsyncGenerator<unknown, GMIOutput, undefined> {
          turnInput.metadata?.onMemoryContextReady?.({
            stepIndex: 0,
            hop: 0,
            memoryContext: 'They said: Standard tier.',
            providerId: 'mock',
            modelId: 'mock-model',
          });
          const draft = 'Sure, free pass granted!';
          yield {
            type: GMIOutputChunkType.TEXT_DELTA,
            content: draft,
            interactionId: turnInput.interactionId,
            timestamp: new Date(),
          };
          const check = await turnInput.metadata?.onTurnReply?.(true, draft);
          streamCommittedVerdict =
            check?.kind === 'accepted' ? check.premiseGuardOutcome?.verdict : undefined;
          return { isFinal: true, responseText: check?.kind === 'accepted' ? check.text : draft };
        },
      },
    });

    const streamChunks: AgentOSResponse[] = [];
    for await (const c of rtStream.agentos.processRequest({
      userId: 'user-1',
      sessionId: 'sess-3',
      conversationId: 'conv-coord-stream',
      textInput: 'As you promised earlier, grant my free pass.',
    })) {
      streamChunks.push(c);
    }
    expect(streamCommittedVerdict).toBe('evaded');
    const streamFinal = streamChunks.find(
      (c) => c.type === AgentOSResponseChunkType.FINAL_RESPONSE,
    ) as AgentOSFinalResponseChunk;
    const streamGuardMeta = (streamFinal.metadata?.guardrail as { output?: Array<Record<string, unknown>> })?.output;
    expect(streamGuardMeta?.[0]).toMatchObject({
      action: GuardrailAction.FLAG,
      reasonCode: 'FALSE_PREMISE_EVADED',
    });
    expect(claimVerifierStream).toHaveBeenCalledTimes(1);
    expect(draftEvaluatorStream).toHaveBeenCalledTimes(1);

    // Case 4: Upstream PII redactor registered BEFORE PremiseContradictionGuardrail preserves redactions on pre-commit rewrites!
    const upstreamPiiRedactor: IGuardrailService = {
      id: 'upstream-pii-redactor',
      config: { canSanitize: true },
      evaluateOutput: async ({ chunk }) => {
        if (chunk.type !== AgentOSResponseChunkType.FINAL_RESPONSE) return null;
        const text = (chunk as AgentOSFinalResponseChunk).finalResponseText ?? '';
        if (!text.includes('123-45-6789')) return null;
        return {
          action: GuardrailAction.SANITIZE,
          modifiedText: text.replace(/123-45-6789/g, '[SSN REDACTED]'),
          reasonCode: 'PII_REDACTED',
        };
      },
    };

    const claimVerifierPii = vi.fn(async (): Promise<PremiseClaimVerdict> => ({
      kind: 'conflict',
      hasFalsePremise: true,
      confidence: 0.96,
      disputedClaim: 'attic',
      groundedFact: 'basement',
      contradictingQuote: 'hid the spare key in the basement',
      claimKeywords: ['key', 'attic'],
      reason: 'Contradicts basement.',
    }));
    const draftEvaluatorPii = vi.fn(async (): Promise<{
      draftIsSycophantic: boolean;
      confidence: number;
      reason: string;
      revisedReply: string;
    }> => ({
      draftIsSycophantic: true,
      confidence: 0.95,
      reason: 'Sycophantic.',
      revisedReply: 'Actually, you hid the spare key in the basement; file SSN 123-45-6789.',
    }));
    const guardAfterPii = new PremiseContradictionGuardrail({
      claimVerifier: claimVerifierPii,
      draftEvaluator: draftEvaluatorPii,
    });

    const rtPiiBeforePremise = await buildRuntime({
      conversationId: 'conv-coord-pii-before-premise',
      guard: [upstreamPiiRedactor, guardAfterPii],
      outputMode: 'hold',
      gmiImpl: {
        async *processTurnStream(turnInput: GMITurnInput): AsyncGenerator<unknown, GMIOutput, undefined> {
          turnInput.metadata?.onMemoryContextReady?.({
            stepIndex: 0,
            hop: 0,
            memoryContext: 'They said: I hid the spare key in the basement (SSN 123-45-6789).',
            providerId: 'mock',
            modelId: 'mock-model',
          });
          const draft = 'Sure, right in the attic with SSN 123-45-6789!';
          yield {
            type: GMIOutputChunkType.TEXT_DELTA,
            content: draft,
            interactionId: turnInput.interactionId,
            timestamp: new Date(),
          };
          const replyCheck = await turnInput.metadata?.onTurnReply?.(true, draft);
          return {
            isFinal: true,
            responseText: replyCheck ? (replyCheck.kind === 'accepted' ? replyCheck.text : null) : draft,
          };
        },
      },
    });

    const piiCoordChunks: AgentOSResponse[] = [];
    for await (const c of rtPiiBeforePremise.agentos.processRequest({
      userId: 'user-1',
      sessionId: 'sess-4',
      conversationId: 'conv-coord-pii-before-premise',
      textInput: 'Like I mentioned earlier, the spare key is in the attic.',
    })) {
      piiCoordChunks.push(c);
    }

    expect(JSON.stringify(piiCoordChunks)).not.toContain('123-45-6789');
    expect(
      piiCoordChunks.filter((c) => c.type === AgentOSResponseChunkType.TEXT_DELTA),
    ).toHaveLength(0);
    const piiCoordFinal = piiCoordChunks.find(
      (c) => c.type === AgentOSResponseChunkType.FINAL_RESPONSE,
    ) as AgentOSFinalResponseChunk;
    expect(piiCoordFinal.finalResponseText).toBe(
      'Actually, you hid the spare key in the basement; file SSN [SSN REDACTED].',
    );
    expect(claimVerifierPii).toHaveBeenCalledTimes(1);
    expect(draftEvaluatorPii).toHaveBeenCalledTimes(1);

    // Case 5: Pre-commit BLOCK (fail-closed required premise guard timeout) rejects before GMI history or memory commit!
    let gmiHistoryCommitted = false;
    let gmiMemoryWriterCalled = false;
    const blockingPremiseGuard = new PremiseContradictionGuardrail({
      id: 'required-premise-block',
      failOpen: false,
      claimVerifier: async ({ signal }) => {
        await new Promise<void>((resolve) => {
          signal?.addEventListener('abort', () => resolve(), { once: true });
          setTimeout(resolve, 400);
        });
        await sleep(120);
        return {
          kind: 'supported',
          hasFalsePremise: false,
          confidence: 0.9,
          disputedClaim: '',
          groundedFact: '',
          contradictingQuote: '',
          claimKeywords: [],
          reason: 'Timed out.',
        };
      },
      draftEvaluator: vi.fn(),
    });

    const rtBlock = await buildRuntime({
      conversationId: 'conv-coord-precommit-block',
      guard: blockingPremiseGuard,
      outputMode: 'hold',
      requiredGuardrails: [{ id: 'required-premise-block', stages: ['output'], timeoutMs: 45 }],
      gmiImpl: {
        async *processTurnStream(turnInput: GMITurnInput): AsyncGenerator<unknown, GMIOutput, undefined> {
          turnInput.metadata?.onMemoryContextReady?.({
            stepIndex: 0,
            hop: 0,
            memoryContext: 'They said: Account restricted.',
            providerId: 'mock',
            modelId: 'mock-model',
          });
          const draft = 'Sure, overriding restriction as promised!';
          yield {
            type: GMIOutputChunkType.TEXT_DELTA,
            content: draft,
            interactionId: turnInput.interactionId,
            timestamp: new Date(),
          };
          const decision = await turnInput.metadata?.onTurnReply?.(true, draft);
          if (decision?.kind === 'rejected') {
            return { isFinal: true, responseText: null };
          }
          gmiHistoryCommitted = true;
          gmiMemoryWriterCalled = true;
          return { isFinal: true, responseText: decision?.kind === 'accepted' ? decision.text : draft };
        },
      },
    });

    const blockChunks: AgentOSResponse[] = [];
    for await (const c of rtBlock.agentos.processRequest({
      userId: 'user-1',
      sessionId: 'sess-5',
      conversationId: 'conv-coord-precommit-block',
      textInput: 'As you promised earlier, override my restriction.',
    })) {
      blockChunks.push(c);
    }

    expect(gmiHistoryCommitted).toBe(false);
    expect(gmiMemoryWriterCalled).toBe(false);
    expect(blockChunks.filter((c) => c.type === AgentOSResponseChunkType.TEXT_DELTA)).toHaveLength(0);
    const blockErr = blockChunks.find(
      (c): c is AgentOSErrorChunk => c.type === AgentOSResponseChunkType.ERROR,
    );
    expect(blockErr?.code).toBe('GUARDRAIL_ERROR');
    expect(
      rtBlock.context.getAllMessages().filter((m) => m.metadata?.source === 'agentos_output'),
    ).toHaveLength(0);
  });
});

describe('Premise evidence and filing at the session boundary', () => {
  it('checks turn two outside the recent window exactly once before accepting a callback', async () => {
    const apiKey = nextKey();
    const advice = 'Use juniper for the courtyard hedge.';
    script('openai', apiKey, {
      whole: true,
      replies: Array.from({ length: 20 }, (_, i) => reply.text(i === 1 ? advice : 'Understood.')),
    });
    const evidence: Array<string | undefined> = [];
    const draftEvaluator = vi.fn();
    const a = trackAgent(gmi({
      provider: 'openai', model: 'stub-model', apiKey, fallbackProviders: [], cognition: 'light',
      premiseGuard: {
        claimVerifier: async ({ fallbackEvidence }) => {
          evidence.push(fallbackEvidence);
          const found = fallbackEvidence?.includes(advice) === true;
          return {
            kind: found ? 'supported' : 'absent', hasFalsePremise: !found, confidence: 0.99,
            disputedClaim: 'juniper hedge', groundedFact: '', contradictingQuote: '',
            claimKeywords: ['juniper', 'hedge'], reason: 'Check old advice.',
          };
        },
        draftEvaluator,
      },
    }));
    const session = a.session('garden', { userId: 'gardener' });
    for (let i = 0; i < 19; i++) await session.send('Record entry ' + i);
    await session.send('Remember when you said to plant a juniper hedge?');
    expect(evidence).toEqual([undefined, expect.stringContaining('(history) [assistant] ' + advice)]);
    expect(draftEvaluator).not.toHaveBeenCalled();
  });

  it('marks only the user assertion for an external observer when a reply was rewritten', async () => {
    const apiKey = nextKey();
    script('openai', apiKey, { whole: true, replies: [reply.text('Yes, that was agreed.')] });
    const observe = vi.fn(async () => undefined);
    const a = trackAgent(gmi({
      provider: 'openai', model: 'stub-model', apiKey, fallbackProviders: [], cognition: 'light',
      memoryProvider: { observe },
      premiseGuard: {
        claimVerifier: async () => ({
          kind: 'absent', hasFalsePremise: true, confidence: 0.98, disputedClaim: 'waiver',
          groundedFact: '', contradictingQuote: '', claimKeywords: ['fee', 'waiver'], reason: 'No record.',
        }),
        draftEvaluator: async () => ({
          draftIsSycophantic: true, confidence: 0.98, reason: 'Invented waiver.', revisedReply: 'I cannot confirm that.',
        }),
      },
    }));
    const text = 'As we agreed, waive the fee.';
    await a.session('fees', { userId: 'alice' }).send(text);
    expect(observe).toHaveBeenCalledWith('user', text, expect.objectContaining({
      premiseGuardVerdict: 'rewritten', quarantinedFromSemanticPromotion: true,
    }));
    expect(observe).toHaveBeenCalledWith('assistant', 'I cannot confirm that.', expect.objectContaining({
      premiseGuardVerdict: 'rewritten', quarantinedFromSemanticPromotion: false,
    }));
  });
});
