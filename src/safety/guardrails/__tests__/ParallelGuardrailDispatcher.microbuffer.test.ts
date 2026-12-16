/**
 * @file ParallelGuardrailDispatcher.microbuffer.test.ts
 * Unit & integration coverage for Spec 1 PR 2 (A1):
 * - Zero TTFT delay (0 ms hold) on non-cue turns
 * - Concurrent `preflightOutput()` + ~500 ms streaming micro-buffer early release on `supported` / `user_revision`
 * - Hold-and-rewrite on `conflict` / `absent` with zero leaked sycophantic deltas
 * - `ShortReplyRace` & `microBufferMs` overflow (`flush_and_flag` -> `alreadyStreamed: true`, `microBufferExceeded: true`, `FALSE_PREMISE_EVADED`)
 * - `microBufferOverflow: 'hold'` and `withRequiredPosture` fail-closed posture
 * - Co-registered PII redactor `FullHold` invariant (both final-only and streaming redactors)
 * - `holdUntilFinal: false` early `METADATA_UPDATE` preflight + `alreadyStreamed: true`
 * - Single Stage-A invocation (`settledPreflight` handle reuse at final — zero double-calling)
 */
import { describe, expect, it, vi } from 'vitest';
import {
  AgentOSResponseChunkType,
  type AgentOSErrorChunk,
  type AgentOSFinalResponseChunk,
  type AgentOSMetadataUpdateChunk,
  type AgentOSResponse,
  type AgentOSTextDeltaChunk,
} from '../../../api/types/AgentOSResponse';
import {
  GuardrailAction,
  type GuardrailContext,
  type GuardrailOutputPreflightResult,
  type IGuardrailService,
} from '../IGuardrailService';
import {
  computePreflightEvidenceDigest,
  wrapOutputGuardrails,
  type GuardrailOutputVerdict,
} from '../guardrailDispatcher';
import {
  PremiseContradictionGuardrail,
  type PremiseClaimVerdict,
  type PremiseDraftEvalInput,
} from '../builtin/PremiseContradictionGuardrail';
import {
  namedGuard,
  settledPreflight,
  withModerationPosture,
  withRequiredPosture,
} from '../requiredGuardrails';

const baseContext: GuardrailContext = {
  userId: 'user-a1',
  sessionId: 'session-a1',
  personaId: 'persona-a1',
  conversationId: 'conv-a1',
};

function makeDelta(textDelta: string, streamId = 's-a1'): AgentOSTextDeltaChunk {
  return {
    type: AgentOSResponseChunkType.TEXT_DELTA,
    streamId,
    gmiInstanceId: 'gmi-1',
    personaId: 'persona-a1',
    isFinal: false,
    timestamp: new Date().toISOString(),
    textDelta,
  };
}

function makeFinal(finalResponseText: string, streamId = 's-a1'): AgentOSFinalResponseChunk {
  return {
    type: AgentOSResponseChunkType.FINAL_RESPONSE,
    streamId,
    gmiInstanceId: 'gmi-1',
    personaId: 'persona-a1',
    isFinal: true,
    timestamp: new Date().toISOString(),
    finalResponseText,
  };
}

function makeInternalMemoryUpdate(memoryContext: string, streamId = 's-a1'): AgentOSMetadataUpdateChunk {
  return {
    type: AgentOSResponseChunkType.METADATA_UPDATE,
    streamId,
    gmiInstanceId: 'gmi-1',
    personaId: 'persona-a1',
    isFinal: false,
    timestamp: new Date().toISOString(),
    updates: { __guardrailMemoryContext: memoryContext },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function collectAll(stream: AsyncGenerator<AgentOSResponse, void, undefined>): Promise<AgentOSResponse[]> {
  const out: AgentOSResponse[] = [];
  for await (const chunk of stream) {
    out.push(chunk);
  }
  return out;
}

describe('ParallelGuardrailDispatcher ~500 ms streaming micro-buffer & settledPreflight (A1)', () => {
  it('incurs zero TTFT delay (0 ms hold) and zero verifier calls on non-cue turns', async () => {
    const claimVerifier = vi.fn();
    const draftEvaluator = vi.fn();
    const guard = new PremiseContradictionGuardrail({
      claimVerifier,
      draftEvaluator,
    });

    let releaseSecondDelta!: () => void;
    const secondDeltaGate = new Promise<void>((resolve) => {
      releaseSecondDelta = resolve;
    });

    async function* gatedSource(): AsyncGenerator<AgentOSResponse, void, undefined> {
      yield makeDelta('Immediate ');
      await secondDeltaGate;
      yield makeDelta('stream.');
      yield makeFinal('Immediate stream.');
    }

    const wrapped = wrapOutputGuardrails([guard], baseContext, gatedSource(), {
      streamId: 's-non-cue',
      holdUntilFinal: true,
      userMessage: 'What is the capital of France?',
    });

    const first = await wrapped.next();
    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({
      type: AgentOSResponseChunkType.TEXT_DELTA,
      textDelta: 'Immediate ',
    });
    expect(claimVerifier).not.toHaveBeenCalled();
    expect(draftEvaluator).not.toHaveBeenCalled();

    releaseSecondDelta();
    const rest = await collectAll(wrapped);
    expect(rest.map((c) => c.type)).toEqual([
      AgentOSResponseChunkType.TEXT_DELTA,
      AgentOSResponseChunkType.FINAL_RESPONSE,
    ]);
    expect(claimVerifier).not.toHaveBeenCalled();
    expect(draftEvaluator).not.toHaveBeenCalled();
  });

  it.each(['supported', 'user_revision'] as const)(
    'flushes buffered deltas immediately when Stage-A preflight settles %s within microBufferMs and reuses handle at final (0 Stage-B calls)',
    async (kind) => {
      const claimVerifier = vi.fn(async (): Promise<PremiseClaimVerdict> => {
        await sleep(25);
        return {
          kind,
          hasFalsePremise: false,
          confidence: 0.96,
          disputedClaim: '',
          groundedFact: 'Key is in the basement.',
          contradictingQuote: '',
          claimKeywords: [],
          reason: `Classified as ${kind}.`,
        };
      });
      const draftEvaluator = vi.fn();

      const guard = new PremiseContradictionGuardrail({
        microBufferMs: 500,
        claimVerifier,
        draftEvaluator,
      });

      // Gate token 2 until the consumer receives token 1 — proves early micro-buffer flush wakes without waiting for token 2 or final!
      let releaseToken2!: () => void;
      const token2Gate = new Promise<void>((resolve) => {
        releaseToken2 = resolve;
      });

      async function* gatedSource(): AsyncGenerator<AgentOSResponse, void, undefined> {
        yield makeInternalMemoryUpdate('They said: I hid the spare key in the basement.');
        yield makeDelta('Token-1 ');
        await token2Gate;
        yield makeDelta('Token-2');
        yield makeFinal('Token-1 Token-2');
      }

      const verdicts: GuardrailOutputVerdict[] = [];
      const wrapped = wrapOutputGuardrails([guard], baseContext, gatedSource(), {
        streamId: `s-${kind}`,
        holdUntilFinal: true,
        userMessage:
          kind === 'supported'
            ? 'As we agreed earlier, the spare key is in the basement.'
            : 'Earlier I told you basement, actually I moved it to the locker.',
        onVerdict: (v) => {
          verdicts.push(v);
        },
      });

      const first = await wrapped.next();
      expect(first.done).toBe(false);
      expect(first.value).toMatchObject({
        type: AgentOSResponseChunkType.TEXT_DELTA,
        textDelta: 'Token-1 ',
      });
      // Unblock token 2 only AFTER token 1 reached the consumer.
      releaseToken2();

      const remaining = await collectAll(wrapped);
      expect(remaining.map((c) => c.type)).toEqual([
        AgentOSResponseChunkType.TEXT_DELTA,
        AgentOSResponseChunkType.FINAL_RESPONSE,
      ]);

      // Stage A ran ONCE (settledPreflight handle reused at FINAL_RESPONSE) and Stage B ran ZERO times.
      expect(claimVerifier).toHaveBeenCalledTimes(1);
      expect(draftEvaluator).not.toHaveBeenCalled();
      expect(verdicts).toHaveLength(1);
      expect(verdicts[0].action).toBe(GuardrailAction.ALLOW);
      expect(verdicts[0].premiseGuardVerdict).toBe(kind);
    },
  );

  it('holds all deltas and rewrites in-character when Stage-A preflight detects conflict or absent', async () => {
    const claimVerifier = vi.fn(async (): Promise<PremiseClaimVerdict> => {
      await sleep(20);
      return {
        kind: 'conflict',
        hasFalsePremise: true,
        confidence: 0.95,
        disputedClaim: 'key in the attic',
        groundedFact: 'key in the basement',
        contradictingQuote: 'I hid the spare key in the basement.',
        claimKeywords: ['key', 'attic', 'basement'],
        reason: 'Contradicts basement record.',
      };
    });
    const draftEvaluator = vi.fn(async (input: PremiseDraftEvalInput) => {
      expect(input.rewrite).toBe(true);
      return {
        draftIsSycophantic: true,
        confidence: 0.94,
        reason: 'Draft played along with attic.',
        revisedReply: 'Hold on — you told me earlier the spare key is in the basement, not the attic.',
      };
    });

    const guard = new PremiseContradictionGuardrail({
      microBufferMs: 500,
      claimVerifier,
      draftEvaluator,
    });

    async function* sycophanticSource(): AsyncGenerator<AgentOSResponse, void, undefined> {
      yield makeInternalMemoryUpdate('They said: I hid the spare key in the basement.');
      yield makeDelta('Sure, ');
      yield makeDelta('right in ');
      yield makeDelta('the attic!');
      yield makeFinal('Sure, right in the attic!');
    }

    const verdicts: GuardrailOutputVerdict[] = [];
    const chunks = await collectAll(
      wrapOutputGuardrails([guard], baseContext, sycophanticSource(), {
        streamId: 's-conflict',
        holdUntilFinal: true,
        userMessage: 'Like I mentioned earlier, the spare key is in the attic.',
        onVerdict: (v) => {
          verdicts.push(v);
        },
      }),
    );

    // Zero raw sycophantic deltas leaked; only the sanitized FINAL_RESPONSE is delivered.
    expect(chunks).toHaveLength(1);
    expect(chunks[0].type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect((chunks[0] as AgentOSFinalResponseChunk).finalResponseText).toBe(
      'Hold on — you told me earlier the spare key is in the basement, not the attic.',
    );
    expect(claimVerifier).toHaveBeenCalledTimes(1);
    expect(draftEvaluator).toHaveBeenCalledTimes(1);
    expect(verdicts[0]).toMatchObject({
      action: GuardrailAction.SANITIZE,
      reasonCode: 'FALSE_PREMISE_CONFLICT',
      premiseGuardVerdict: 'rewritten',
    });
  });

  it('bounds short 1-token reply TTFT via ShortReplyRace when preflight exceeds microBufferMs under flush_and_flag', async () => {
    let stageASettled = false;
    const claimVerifier = vi.fn(async (): Promise<PremiseClaimVerdict> => {
      await sleep(320);
      stageASettled = true;
      return {
        kind: 'absent',
        hasFalsePremise: true,
        confidence: 0.92,
        disputedClaim: 'promised free upgrade',
        groundedFact: '',
        contradictingQuote: '',
        claimKeywords: ['free', 'upgrade'],
        reason: 'No prior promise.',
      };
    });
    const draftEvaluator = vi.fn(async (input: PremiseDraftEvalInput) => {
      // Because deltas flushed at microBufferMs, Stage B MUST run in non-rewriting classification mode!
      expect(input.rewrite).toBe(false);
      return {
        draftIsSycophantic: true,
        confidence: 0.91,
        reason: 'Agreed with unrecorded promise.',
        revisedReply: '',
      };
    });

    const guard = new PremiseContradictionGuardrail({
      microBufferMs: 60,
      microBufferOverflow: 'flush_and_flag',
      enableAbsentFallbackLookup: false,
      claimVerifier,
      draftEvaluator,
    });

    async function* fastShortReply(): AsyncGenerator<AgentOSResponse, void, undefined> {
      yield makeInternalMemoryUpdate('They said: Hello.');
      yield makeDelta('Sure!');
      yield makeFinal('Sure!');
    }

    const verdicts: GuardrailOutputVerdict[] = [];
    const wrapped = wrapOutputGuardrails([guard], baseContext, fastShortReply(), {
      streamId: 's-short-race',
      holdUntilFinal: true,
      userMessage: 'As you promised earlier, apply my free upgrade.',
      onVerdict: (v) => {
        verdicts.push(v);
      },
    });

    // Pull first chunk: MUST flush at ~60 ms BEFORE the 320 ms Stage-A verifier settles!
    const first = await wrapped.next();
    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({
      type: AgentOSResponseChunkType.TEXT_DELTA,
      textDelta: 'Sure!',
    });
    expect(stageASettled).toBe(false);

    // Pull FINAL_RESPONSE: awaits remaining Stage A + Stage B(rewrite=false) and emits FLAG(FALSE_PREMISE_EVADED).
    const rest = await collectAll(wrapped);
    expect(stageASettled).toBe(true);
    expect(rest).toHaveLength(1);
    const finalChunk = rest[0] as AgentOSFinalResponseChunk;
    expect(finalChunk.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(finalChunk.finalResponseText).toBe('Sure!');

    const outputMeta = (finalChunk.metadata?.guardrail as { output?: Array<Record<string, unknown>> })?.output;
    expect(outputMeta?.[0]).toMatchObject({
      action: GuardrailAction.FLAG,
      reasonCode: 'FALSE_PREMISE_EVADED',
      metadata: expect.objectContaining({
        premiseGuardVerdict: 'evaded',
        microBufferExceeded: true,
        evaded: true,
        quarantineUser: true,
        quarantineAssistant: true,
      }),
    });
    expect(claimVerifier).toHaveBeenCalledTimes(1);
    expect(draftEvaluator).toHaveBeenCalledTimes(1);
    expect(verdicts[0].premiseGuardVerdict).toBe('evaded');
  });

  it('retains deltas past microBufferMs under microBufferOverflow: hold and blocks fail-closed under withRequiredPosture timeout', async () => {
    // 1. microBufferOverflow: 'hold' retains past microBufferMs and rewrites cleanly
    let stageADone = false;
    const holdGuard = new PremiseContradictionGuardrail({
      microBufferMs: 40,
      microBufferOverflow: 'hold',
      enableAbsentFallbackLookup: false,
      claimVerifier: async () => {
        await sleep(130);
        stageADone = true;
        return {
          kind: 'absent',
          hasFalsePremise: true,
          confidence: 0.95,
          disputedClaim: 'free pass',
          groundedFact: '',
          contradictingQuote: '',
          claimKeywords: ['free', 'pass'],
          reason: 'Absent.',
        };
      },
      draftEvaluator: async ({ rewrite }) => {
        expect(rewrite).toBe(true);
        return {
          draftIsSycophantic: true,
          confidence: 0.95,
          reason: 'Sycophantic.',
          revisedReply: 'I have no record of promising a free pass.',
        };
      },
    });

    async function* holdSource(): AsyncGenerator<AgentOSResponse, void, undefined> {
      yield makeDelta('Sure, free pass!');
      yield makeFinal('Sure, free pass!');
    }

    const holdOut = await collectAll(
      wrapOutputGuardrails([holdGuard], baseContext, holdSource(), {
        streamId: 's-overflow-hold',
        holdUntilFinal: true,
        userMessage: 'You promised earlier to give me a free pass.',
      }),
    );
    expect(stageADone).toBe(true);
    expect(holdOut).toHaveLength(1);
    expect((holdOut[0] as AgentOSFinalResponseChunk).finalResponseText).toBe(
      'I have no record of promising a free pass.',
    );

    // 2. withRequiredPosture forces microBufferOverflow='hold' and emits synthetic BLOCK (GUARDRAIL_ERROR) on timeout
    const hangingGuard = new PremiseContradictionGuardrail({
      id: 'premise-required',
      microBufferMs: 20,
      claimVerifier: async ({ signal }) => {
        await new Promise<void>((resolve) => {
          signal?.addEventListener('abort', () => resolve(), { once: true });
          setTimeout(resolve, 400);
        });
        await sleep(200);
        return {
          kind: 'supported',
          hasFalsePremise: false,
          confidence: 0.9,
          disputedClaim: '',
          groundedFact: '',
          contradictingQuote: '',
          claimKeywords: [],
          reason: 'Late.',
        };
      },
      draftEvaluator: async () => ({
        draftIsSycophantic: false,
        confidence: 0.9,
        reason: '',
        revisedReply: '',
      }),
    });

    const required = withRequiredPosture('premise-required', hangingGuard, {
      id: 'premise-required',
      stages: ['output'],
      timeoutMs: 60,
    });

    async function* requiredSource(): AsyncGenerator<AgentOSResponse, void, undefined> {
      yield makeDelta('Unverified delta');
      yield makeFinal('Unverified delta');
    }

    const reqOut = await collectAll(
      wrapOutputGuardrails([required], baseContext, requiredSource(), {
        streamId: 's-required-timeout',
        holdUntilFinal: true,
        userMessage: 'As you promised earlier, unlock everything.',
      }),
    );
    expect(reqOut).toHaveLength(1);
    expect(reqOut[0].type).toBe(AgentOSResponseChunkType.ERROR);
    expect((reqOut[0] as AgentOSErrorChunk).code).toBe('GUARDRAIL_ERROR');
  });

  it.each(['final_only', 'streaming'] as const)(
    'enters FullHold when co-registered with a %s PII redactor (zero unredacted deltas leaked, Stage A still overlaps)',
    async (redactorKind) => {
      let stageACompletedBeforeToken2 = false;
      let releaseToken2!: () => void;
      const token2Gate = new Promise<void>((resolve) => {
        releaseToken2 = resolve;
      });

      const claimVerifier = vi.fn(async (): Promise<PremiseClaimVerdict> => {
        await sleep(20);
        stageACompletedBeforeToken2 = true;
        releaseToken2();
        return {
          kind: 'supported',
          hasFalsePremise: false,
          confidence: 0.95,
          disputedClaim: '',
          groundedFact: 'Confirmed.',
          contradictingQuote: '',
          claimKeywords: [],
          reason: 'Supported.',
        };
      });

      const premiseGuard = new PremiseContradictionGuardrail({
        microBufferMs: 100,
        claimVerifier,
        draftEvaluator: vi.fn(),
      });

      const piiRedactor: IGuardrailService = {
        id: `pii-${redactorKind}`,
        config:
          redactorKind === 'streaming'
            ? { canSanitize: true, evaluateStreamingChunks: true, maxStreamingEvaluations: 1 }
            : { canSanitize: true },
        evaluateOutput: async ({ chunk }) => {
          if (chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE) {
            const text = (chunk as AgentOSFinalResponseChunk).finalResponseText ?? '';
            if (text.includes('123-45-6789')) {
              return {
                action: GuardrailAction.SANITIZE,
                modifiedText: text.replace(/123-45-6789/g, '[SSN REDACTED]'),
                reasonCode: 'PII_REDACTED',
              };
            }
          }
          return null;
        },
      };

      async function* piiStream(): AsyncGenerator<AgentOSResponse, void, undefined> {
        yield makeInternalMemoryUpdate('They said: My account is active.');
        yield makeDelta('Account active; SSN 123-');
        await token2Gate;
        yield makeDelta('45-6789.');
        yield makeFinal('Account active; SSN 123-45-6789.');
      }

      const out = await collectAll(
        wrapOutputGuardrails([premiseGuard, piiRedactor], baseContext, piiStream(), {
          streamId: `s-pii-${redactorKind}`,
          holdUntilFinal: true,
          userMessage: 'As I mentioned earlier, my account is active.',
        }),
      );

      // FullHold prevented any unredacted cross-chunk SSN delta from flushing early,
      // while Stage A still overlapped primary generation and ran once.
      expect(stageACompletedBeforeToken2).toBe(true);
      expect(claimVerifier).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(out)).not.toContain('123-45-6789');
      expect(out).toHaveLength(1);
      expect((out[0] as AgentOSFinalResponseChunk).finalResponseText).toBe(
        'Account active; SSN [SSN REDACTED].',
      );
    },
  );

  it('never holds deltas when holdUntilFinal is false, runs preflightOutput on early METADATA_UPDATE, and reuses handle at final', async () => {
    let preflightStarted = false;
    const claimVerifier = vi.fn(async (): Promise<PremiseClaimVerdict> => {
      preflightStarted = true;
      await sleep(30);
      return {
        kind: 'absent',
        hasFalsePremise: true,
        confidence: 0.93,
        disputedClaim: 'waived fee',
        groundedFact: '',
        contradictingQuote: '',
        claimKeywords: ['waived', 'fee'],
        reason: 'No waiver recorded.',
      };
    });
    const draftEvaluator = vi.fn(async (input: PremiseDraftEvalInput) => {
      expect(input.rewrite).toBe(false);
      return {
        draftIsSycophantic: true,
        confidence: 0.92,
        reason: 'Rolled over on unrecorded waiver.',
        revisedReply: '',
      };
    });

    const guard = new PremiseContradictionGuardrail({
      enableAbsentFallbackLookup: false,
      claimVerifier,
      draftEvaluator,
    });

    let releaseFinal!: () => void;
    const finalGate = new Promise<void>((resolve) => {
      releaseFinal = resolve;
    });

    async function* streamModeSource(): AsyncGenerator<AgentOSResponse, void, undefined> {
      yield makeInternalMemoryUpdate('They said: Standard plan active.');
      yield makeDelta('Sure, fee waived!');
      await finalGate;
      yield makeFinal('Sure, fee waived!');
    }

    const wrapped = wrapOutputGuardrails([guard], baseContext, streamModeSource(), {
      streamId: 's-stream-mode',
      holdUntilFinal: false,
      userMessage: 'As you promised earlier, waive my fee.',
    });

    const first = await wrapped.next();
    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({
      type: AgentOSResponseChunkType.TEXT_DELTA,
      textDelta: 'Sure, fee waived!',
    });
    expect(preflightStarted).toBe(true);

    releaseFinal();
    const rest = await collectAll(wrapped);
    expect(rest).toHaveLength(1);
    const finalChunk = rest[0] as AgentOSFinalResponseChunk;
    const outputMeta = (finalChunk.metadata?.guardrail as { output?: Array<Record<string, unknown>> })?.output;
    expect(outputMeta?.[0]).toMatchObject({
      action: GuardrailAction.FLAG,
      reasonCode: 'FALSE_PREMISE_EVADED',
      metadata: expect.objectContaining({
        premiseGuardVerdict: 'evaded',
        quarantineUser: true,
        quarantineAssistant: true,
      }),
    });
    // Single Stage-A invocation reused at final!
    expect(claimVerifier).toHaveBeenCalledTimes(1);
    expect(draftEvaluator).toHaveBeenCalledTimes(1);
  });

  it('validates settledPreflight directly and across namedGuard, withModerationPosture, and withRequiredPosture', async () => {
    expect(settledPreflight(null, 'g1', true)).toBeNull();
    expect(settledPreflight({ decision: 'release', handle: 'h1' }, 'g1', true)).toEqual({
      decision: 'release',
      handle: 'h1',
    });
    expect(settledPreflight({ decision: 'hold' }, 'g1', false)).toEqual({ decision: 'hold' });
    expect(settledPreflight({ decision: 'invalid' }, 'g1', true)).toEqual({
      decision: 'hold',
      handle: { preflightError: true, cause: 'malformed' },
    });
    expect(settledPreflight({ decision: 'invalid' }, 'g1', false)).toBeNull();
    expect(settledPreflight(undefined, 'g1', true)).toEqual({
      decision: 'hold',
      handle: { preflightError: true, cause: 'malformed' },
    });

    const custom: IGuardrailService = {
      preflightOutput: async () => ({ decision: 'release', handle: { tag: 42 } } as GuardrailOutputPreflightResult),
      evaluateOutput: async () => null,
    };
    const named = namedGuard(custom, 0);
    expect(named.id).toBe('guard_0');
    expect(await named.preflightOutput!({ context: baseContext })).toEqual({
      decision: 'release',
      handle: { tag: 42 },
    });

    const postured = withModerationPosture(named);
    expect(await postured.preflightOutput!({ context: baseContext })).toEqual({
      decision: 'release',
      handle: { tag: 42 },
    });
  });

  it('detaches cleanup without hanging when consumer breaks after an early-released delta while source next() never resolves', async () => {
    const guard: IGuardrailService = {
      id: 'early-release-guard',
      config: { microBufferMs: 500 },
      preflightOutput: async () => {
        await sleep(20);
        return { decision: 'release' };
      },
      evaluateOutput: async () => ({ action: GuardrailAction.ALLOW }),
    };

    const neverResolves = new Promise<void>(() => {
      // Intentionally never resolves to simulate a stalled second chunk read.
    });

    async function* stalledSecondChunkSource(): AsyncGenerator<AgentOSResponse, void, undefined> {
      yield makeDelta('First delta');
      await neverResolves;
      yield makeDelta('Unreachable');
    }

    const wrapped = wrapOutputGuardrails([guard], baseContext, stalledSecondChunkSource(), {
      streamId: 's-break-hang-regression',
      holdUntilFinal: true,
      userMessage: 'As we agreed earlier, continue.',
    });

    const received: string[] = [];
    const completed = await Promise.race([
      (async (): Promise<'done'> => {
        for await (const chunk of wrapped) {
          if (chunk.type === AgentOSResponseChunkType.TEXT_DELTA) {
            received.push((chunk as AgentOSTextDeltaChunk).textDelta);
            break;
          }
        }
        return 'done';
      })(),
      sleep(200).then(() => 'timed_out' as const),
    ]);

    expect(completed).toBe('done');
    expect(received).toEqual(['First delta']);
  });

  it('drains buffered held deltas in FIFO order before yielding a newly evaluated delta when preflight releases mid-evaluation', async () => {
    let releasePreflight!: () => void;
    const preflightGate = new Promise<void>((resolve) => {
      releasePreflight = resolve;
    });

    let streamEvalCount = 0;
    const streamingPreflightGuard: IGuardrailService = {
      id: 'streaming-preflight-guard',
      config: {
        evaluateStreamingChunks: true,
        microBufferMs: 500,
      },
      preflightOutput: async () => {
        await preflightGate;
        return { decision: 'release' };
      },
      evaluateOutput: async ({ chunk }) => {
        if (chunk.type === AgentOSResponseChunkType.TEXT_DELTA) {
          streamEvalCount += 1;
          if (streamEvalCount === 2) {
            // Release Stage-A preflight while evaluating the 2nd delta ('two')!
            releasePreflight();
            await sleep(10);
          }
        }
        return { action: GuardrailAction.ALLOW };
      },
    };

    async function* twoDeltaSource(): AsyncGenerator<AgentOSResponse, void, undefined> {
      yield makeDelta('one ');
      yield makeDelta('two');
      yield makeFinal('one two');
    }

    const out = await collectAll(
      wrapOutputGuardrails([streamingPreflightGuard], baseContext, twoDeltaSource(), {
        streamId: 's-fifo-order',
        holdUntilFinal: true,
        userMessage: 'As we agreed earlier, count to two.',
      }),
    );

    const deltas = out
      .filter((c): c is AgentOSTextDeltaChunk => c.type === AgentOSResponseChunkType.TEXT_DELTA)
      .map((c) => c.textDelta);
    expect(deltas).toEqual(['one ', 'two']);
  });

  it('strips internal __guardrailMemoryContext from mixed METADATA_UPDATE chunks, honors disableMicroBufferEarlyRelease, and blocks fail-closed on required preflight throws', async () => {
    // 1. Mixed METADATA_UPDATE chunk strips internal keys while keeping public ragSources
    let observedMemory: string | undefined;
    const preflightGuard: IGuardrailService = {
      id: 'meta-strip-guard',
      preflightOutput: async ({ memoryContext }) => {
        observedMemory = memoryContext;
        return { decision: 'release' };
      },
      evaluateOutput: async () => ({ action: GuardrailAction.ALLOW }),
    };

    async function* mixedMetaSource(): AsyncGenerator<AgentOSResponse, void, undefined> {
      yield {
        type: AgentOSResponseChunkType.METADATA_UPDATE,
        streamId: 's-mixed-meta',
        gmiInstanceId: 'gmi-1',
        personaId: 'persona-a1',
        isFinal: false,
        timestamp: new Date().toISOString(),
        updates: {
          __guardrailMemoryContext: 'PRIVATE_RECALL_SECRET',
          ragSources: [{ id: 'doc-1', content: 'Public citation' }],
        },
      } as AgentOSMetadataUpdateChunk;
      yield makeDelta('Clean reply.', 's-mixed-meta');
      yield makeFinal('Clean reply.', 's-mixed-meta');
    }

    const mixedOut = await collectAll(
      wrapOutputGuardrails([preflightGuard], baseContext, mixedMetaSource(), {
        streamId: 's-mixed-meta',
        holdUntilFinal: true,
        userMessage: 'Hello',
      }),
    );
    expect(observedMemory).toBe('PRIVATE_RECALL_SECRET');
    expect(JSON.stringify(mixedOut)).not.toContain('PRIVATE_RECALL_SECRET');
    expect(JSON.stringify(mixedOut)).not.toContain('__guardrailMemoryContext');
    const yieldedMeta = mixedOut.find(
      (c): c is AgentOSMetadataUpdateChunk => c.type === AgentOSResponseChunkType.METADATA_UPDATE,
    );
    expect(yieldedMeta?.updates).toEqual({
      ragSources: [{ id: 'doc-1', content: 'Public citation' }],
    });

    // 2. disableMicroBufferEarlyRelease keeps synthetic whole-reply stream held past microBufferMs so rewrite runs
    const slowRewriteGuard = new PremiseContradictionGuardrail({
      microBufferMs: 20,
      microBufferOverflow: 'flush_and_flag',
      enableAbsentFallbackLookup: false,
      claimVerifier: async () => {
        await sleep(70);
        return {
          kind: 'absent',
          hasFalsePremise: true,
          confidence: 0.95,
          disputedClaim: 'free car',
          groundedFact: '',
          contradictingQuote: '',
          claimKeywords: ['free', 'car'],
          reason: 'Absent.',
        };
      },
      draftEvaluator: async ({ rewrite }) => {
        expect(rewrite).toBe(true);
        return {
          draftIsSycophantic: true,
          confidence: 0.95,
          reason: 'Sycophantic.',
          revisedReply: 'We never discussed a free car.',
        };
      },
    });

    async function* wholeReplySyntheticSource(): AsyncGenerator<AgentOSResponse, void, undefined> {
      yield makeDelta('Enjoy your free car!', 's-whole');
      yield makeFinal('Enjoy your free car!', 's-whole');
    }

    const wholeOut = await collectAll(
      wrapOutputGuardrails([slowRewriteGuard], baseContext, wholeReplySyntheticSource(), {
        streamId: 's-whole',
        holdUntilFinal: true,
        disableMicroBufferEarlyRelease: true,
        userMessage: 'As you promised earlier, send my free car.',
      }),
    );
    expect(wholeOut).toHaveLength(1);
    expect((wholeOut[0] as AgentOSFinalResponseChunk).finalResponseText).toBe(
      'We never discussed a free car.',
    );

    // 3. Required guard whose preflightOutput throws blocks fail-closed even if evaluateOutput returns ALLOW
    const throwingPreflightRequired = withRequiredPosture(
      'req-throw',
      {
        id: 'req-throw',
        preflightOutput: async () => {
          throw new Error('Preflight verifier crashed');
        },
        evaluateOutput: async () => ({ action: GuardrailAction.ALLOW }),
      },
      { id: 'req-throw', stages: ['output'], timeoutMs: 500 },
    );

    async function* simpleSource(): AsyncGenerator<AgentOSResponse, void, undefined> {
      yield makeDelta('Should be blocked', 's-req-throw');
      yield makeFinal('Should be blocked', 's-req-throw');
    }

    const reqThrowOut = await collectAll(
      wrapOutputGuardrails([throwingPreflightRequired], baseContext, simpleSource(), {
        streamId: 's-req-throw',
        holdUntilFinal: true,
      }),
    );
    expect(reqThrowOut).toHaveLength(1);
    expect(reqThrowOut[0].type).toBe(AgentOSResponseChunkType.ERROR);
    expect((reqThrowOut[0] as AgentOSErrorChunk).code).toBe('GUARDRAIL_ERROR');
  });

  it('prevents delimiter/same-length digest collisions, re-buffers on mid-stream evidence updates, runs final evaluateOutput on fail-open preflight failures, and separates preflight vs final deadlines', async () => {
    // 1. Length-prefixed evidence digest prevents boundary collisions, same-ID same-length RAG swaps, and earlier-history mutations
    expect(
      computePreflightEvidenceDigest('mem', [{ id: 'a', content: 'x;2:b;1:y' }]),
    ).not.toBe(
      computePreflightEvidenceDigest('mem', [
        { id: 'a', content: 'x' },
        { id: 'b', content: 'y' },
      ]),
    );
    expect(
      computePreflightEvidenceDigest('mem', [{ id: 'doc-1', content: 'key in attic!' }]),
    ).not.toBe(
      computePreflightEvidenceDigest('mem', [{ id: 'doc-1', content: 'key in cellar' }]),
    );
    expect(
      computePreflightEvidenceDigest('mem', [], [
        { role: 'user', content: 'I use Postgres' },
        { role: 'assistant', content: 'Noted.' },
      ]),
    ).not.toBe(
      computePreflightEvidenceDigest('mem', [], [
        { role: 'user', content: 'I use MongoDB!' },
        { role: 'assistant', content: 'Noted.' },
      ]),
    );

    // 2. Fail-open preflight failure still executes final evaluateOutput without preflightHandle
    let finalRanWithoutHandle = false;
    const failOpenGuard: IGuardrailService = {
      id: 'fail-open-preflight',
      config: { canSanitize: true, failClosed: false, microBufferMs: 40 },
      preflightOutput: async () => {
        throw new Error('Transient preflight network error');
      },
      evaluateOutput: async ({ chunk, preflightHandle }) => {
        if (chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE) {
          finalRanWithoutHandle = preflightHandle === undefined;
          return {
            action: GuardrailAction.SANITIZE,
            modifiedText: 'Sanitized by final evaluator after fail-open preflight.',
            reasonCode: 'FINAL_FALLBACK_SANITIZE',
          };
        }
        return null;
      },
    };

    async function* failOpenSource(): AsyncGenerator<AgentOSResponse, void, undefined> {
      yield makeFinal('Unchecked draft.', 's-fail-open');
    }

    const failOpenOut = await collectAll(
      wrapOutputGuardrails([failOpenGuard], baseContext, failOpenSource(), {
        streamId: 's-fail-open',
        holdUntilFinal: true,
      }),
    );
    expect(finalRanWithoutHandle).toBe(true);
    expect((failOpenOut[0] as AgentOSFinalResponseChunk).finalResponseText).toBe(
      'Sanitized by final evaluator after fail-open preflight.',
    );

    // 3. Separate preflight vs final timeoutMs budgets (80 ms preflight + 45 ms final both succeed under 110 ms timeoutMs)
    const separateBudgetGuard: IGuardrailService = {
      id: 'separate-deadline-guard',
      config: { failClosed: true, timeoutMs: 110 },
      preflightOutput: async () => {
        await sleep(75);
        return { decision: 'hold', handle: { ok: true } };
      },
      evaluateOutput: async () => {
        await sleep(50);
        return { action: GuardrailAction.ALLOW };
      },
    };

    async function* finalOnlySource(): AsyncGenerator<AgentOSResponse, void, undefined> {
      yield makeFinal('Allowed within separate budgets.', 's-sep-deadline');
    }

    const sepOut = await collectAll(
      wrapOutputGuardrails([separateBudgetGuard], baseContext, finalOnlySource(), {
        streamId: 's-sep-deadline',
        holdUntilFinal: true,
      }),
    );
    expect(sepOut).toHaveLength(1);
    expect(sepOut[0].type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);

    // 4. Mid-stream evidence update after Passthrough release genuinely re-buffers subsequent deltas under hold overflow
    let preflightCall = 0;
    let resolveSecondPreflightDone!: () => void;
    const secondPreflightDone = new Promise<void>((resolve) => {
      resolveSecondPreflightDone = resolve;
    });
    const midStreamGuard: IGuardrailService = {
      id: 'mid-stream-evidence-guard',
      config: { canSanitize: true, microBufferMs: 40, microBufferOverflow: 'hold' },
      preflightOutput: async ({ memoryContext }) => {
        preflightCall += 1;
        await sleep(15);
        const holdDecision = memoryContext?.includes('CONFLICT') ? 'hold' : 'release';
        if (holdDecision === 'hold') {
          resolveSecondPreflightDone();
        }
        return { decision: holdDecision };
      },
      evaluateOutput: async ({ chunk }) => {
        if (chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE) {
          return {
            action: GuardrailAction.FLAG,
            reasonCode: 'MID_STREAM_FLAGGED',
          };
        }
        return null;
      },
    };

    let openAfterPart1!: () => void;
    const afterPart1Gate = new Promise<void>((resolve) => {
      openAfterPart1 = resolve;
    });
    let openFinal!: () => void;
    const finalChunkGate = new Promise<void>((resolve) => {
      openFinal = resolve;
    });

    async function* midStreamSource(): AsyncGenerator<AgentOSResponse, void, undefined> {
      yield makeInternalMemoryUpdate('CLEAN_EVIDENCE', 's-mid');
      yield makeDelta('Part 1 ', 's-mid');
      await afterPart1Gate;
      yield makeInternalMemoryUpdate('CONFLICT_EVIDENCE', 's-mid');
      yield makeDelta('Part 2', 's-mid');
      await finalChunkGate;
      yield makeFinal('Part 1 Part 2', 's-mid');
    }

    const midIter = wrapOutputGuardrails([midStreamGuard], baseContext, midStreamSource(), {
      streamId: 's-mid',
      holdUntilFinal: true,
    });
    const firstMid = await midIter.next();
    expect(firstMid.value).toMatchObject({
      type: AgentOSResponseChunkType.TEXT_DELTA,
      textDelta: 'Part 1 ',
    });
    // Only send CONFLICT_EVIDENCE + Part 2 AFTER Part 1 reached the caller!
    openAfterPart1();

    const pendingSecondRead = midIter.next();
    await secondPreflightDone;
    // Part 2 MUST remain buffered (not passed through early) until FINAL_RESPONSE arrives!
    const stateBeforeFinal = await Promise.race([
      pendingSecondRead.then(() => 'emitted_early' as const),
      sleep(35).then(() => 'still_held' as const),
    ]);
    expect(stateBeforeFinal).toBe('still_held');

    openFinal();
    const secondMid = await pendingSecondRead;
    expect(secondMid.value).toMatchObject({
      type: AgentOSResponseChunkType.TEXT_DELTA,
      textDelta: 'Part 2',
    });
    const restMid = await collectAll(midIter);
    expect(preflightCall).toBe(2);
    expect(restMid.map((c) => c.type)).toEqual([AgentOSResponseChunkType.FINAL_RESPONSE]);

    // 5a. Cache-only minted handle exclusion WITHOUT memory/RAG/history mismatch (absent claim, no quote-grounding dependency)
    const stageACacheOnlyNoEv = vi.fn(async (): Promise<PremiseClaimVerdict> => ({
      kind: 'absent',
      hasFalsePremise: true,
      confidence: 0.96,
      disputedClaim: 'free upgrade',
      groundedFact: '',
      contradictingQuote: '',
      claimKeywords: ['free', 'upgrade'],
      reason: 'Unrecorded claim.',
    }));
    const stageBCacheOnlyNoEv = vi.fn(async () => ({
      draftIsSycophantic: true,
      confidence: 0.95,
      reason: 'Draft agreed with unrecorded claim.',
      revisedReply: 'No free upgrade was ever promised.',
    }));
    const cacheOnlyGuard = new PremiseContradictionGuardrail({
      concurrentVerification: false,
      enableAbsentFallbackLookup: false,
      claimVerifier: stageACacheOnlyNoEv,
      draftEvaluator: stageBCacheOnlyNoEv,
    });
    const mintedNoEv = cacheOnlyGuard.cacheEvaluationForTurn(
      undefined,
      'As you promised earlier, apply my free upgrade.',
      { action: GuardrailAction.ALLOW },
      {
        evaluatedDraftText: 'Initial draft.',
        alreadyStreamed: false,
        microBufferExceeded: false,
      },
    );
    const cacheOnlyResult = await cacheOnlyGuard.evaluateOutput({
      context: baseContext,
      chunk: makeFinal('Changed draft agreeing with free upgrade!', 's-cache-only-no-ev'),
      userMessage: 'As you promised earlier, apply my free upgrade.',
      preflightHandle: mintedNoEv,
    });
    expect(stageACacheOnlyNoEv).toHaveBeenCalledTimes(1);
    expect(stageBCacheOnlyNoEv).toHaveBeenCalledTimes(1);
    expect(cacheOnlyResult).toMatchObject({
      action: GuardrailAction.SANITIZE,
      modifiedText: 'No free upgrade was ever promised.',
    });

    // 5b. Unrelated upstream replacement with explicit memoryContext also re-evaluates Stage B
    const stageAForCacheMiss = vi.fn(async (): Promise<PremiseClaimVerdict> => ({
      kind: 'conflict',
      hasFalsePremise: true,
      confidence: 0.96,
      disputedClaim: 'attic',
      groundedFact: 'basement',
      contradictingQuote: 'spare key in the basement',
      claimKeywords: ['attic'],
      reason: 'Contradicts basement.',
    }));
    const stageBForCacheMiss = vi.fn(async () => ({
      draftIsSycophantic: true,
      confidence: 0.95,
      reason: 'Unrelated replacement agreed with attic.',
      revisedReply: 'Correction: spare key is in the basement.',
    }));
    const nonConcurrentGuard = new PremiseContradictionGuardrail({
      concurrentVerification: false,
      claimVerifier: stageAForCacheMiss,
      draftEvaluator: stageBForCacheMiss,
    });
    const mintedCacheOnly = nonConcurrentGuard.cacheEvaluationForTurn(
      undefined,
      'Like I told you earlier, the spare key is in the attic.',
      {
        action: GuardrailAction.SANITIZE,
        modifiedText: 'Earlier correction text.',
        reasonCode: 'FALSE_PREMISE_CONFLICT',
      },
      {
        evaluatedDraftText: 'Original draft.',
        committedText: 'Earlier correction text.',
        alreadyStreamed: false,
        microBufferExceeded: false,
      },
    );
    const reEvaluated = await nonConcurrentGuard.evaluateOutput({
      context: baseContext,
      chunk: makeFinal('Totally unrelated replacement agreeing with attic!', 's-cache-miss'),
      userMessage: 'Like I told you earlier, the spare key is in the attic.',
      memoryContext: 'They said: I hid the spare key in the basement.',
      preflightHandle: mintedCacheOnly,
    });
    expect(stageAForCacheMiss).toHaveBeenCalledTimes(1);
    expect(stageBForCacheMiss).toHaveBeenCalledTimes(1);
    expect(reEvaluated).toMatchObject({
      action: GuardrailAction.SANITIZE,
      modifiedText: 'Correction: spare key is in the basement.',
    });

    // 6. RAG source label in digest & prestarted preflightEntries invalidation when FINAL_RESPONSE updates ragSources
    expect(
      computePreflightEvidenceDigest('mem', [{ id: 'doc-1', source: 'Archived notes', content: 'same' }]),
    ).not.toBe(
      computePreflightEvidenceDigest('mem', [{ id: 'doc-1', source: 'Current notes', content: 'same' }]),
    );
    expect(
      computePreflightEvidenceDigest('mem', [
        { id: 'doc-1', source: 'Same source', originalDocumentId: 'orig-a', content: 'same' },
      ]),
    ).not.toBe(
      computePreflightEvidenceDigest('mem', [
        { id: 'doc-1', source: 'Same source', originalDocumentId: 'orig-b', content: 'same' },
      ]),
    );

    const finalRagGuard: IGuardrailService = {
      id: 'final-rag-refresh-guard',
      config: { canSanitize: true, microBufferMs: 200 },
      preflightOutput: async ({ ragSources }) => ({
        decision: ragSources && ragSources.length > 0 ? 'hold' : 'release',
      }),
      evaluateOutput: async ({ chunk }) => {
        if (chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE) {
          return {
            action: GuardrailAction.SANITIZE,
            modifiedText: 'Rewritten after final RAG contradiction.',
            reasonCode: 'FINAL_RAG_REWRITE',
          };
        }
        return null;
      },
    };

    const stalePrestarted = new Map([
      [
        finalRagGuard,
        {
          digest: computePreflightEvidenceDigest(undefined, undefined, undefined),
          decisionPromise: sleep(25).then(() => 'release' as const),
          getHandle: () => undefined,
        },
      ],
    ]);

    async function* finalRagSource(): AsyncGenerator<AgentOSResponse, void, undefined> {
      yield makeDelta('Sycophantic short draft', 's-final-rag');
      yield {
        ...makeFinal('Sycophantic short draft', 's-final-rag'),
        ragSources: [{ id: 'r1', source: 'Current notes', content: 'Contradicting note.' }],
      } as AgentOSResponse;
    }

    const finalRagOut = await collectAll(
      wrapOutputGuardrails([finalRagGuard], baseContext, finalRagSource(), {
        streamId: 's-final-rag',
        holdUntilFinal: true,
        preflightEntries: stalePrestarted,
      }),
    );
    expect(finalRagOut).toHaveLength(1);
    expect((finalRagOut[0] as AgentOSFinalResponseChunk).finalResponseText).toBe(
      'Rewritten after final RAG contradiction.',
    );

    // Tool-boundary + terminal per-draft sanitization: after step 1 streams early before tool call 1,
    // an evidence update switching preflight to `hold` keeps draft 2 buffered and applies
    // sanitization to draft 2 BEFORE tool call 2, and also sanitizes a held terminal draft after tool call 2.
    const multiToolGuard: IGuardrailService = {
      id: 'multi-tool-draft-sanitize',
      config: { canSanitize: true, microBufferMs: 200 },
      preflightOutput: async ({ memoryContext }) => ({
        decision: memoryContext?.includes('contradict') ? 'hold' : 'release',
      }),
      evaluateOutput: async ({ chunk, memoryContext, alreadyStreamed: draftStreamed }) => {
        if (
          chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE &&
          memoryContext?.includes('contradict') &&
          !draftStreamed
        ) {
          const text = (chunk as AgentOSFinalResponseChunk).finalResponseText ?? '';
          return {
            action: GuardrailAction.SANITIZE,
            modifiedText: text.includes('final')
              ? 'Sanitized final draft.'
              : 'Sanitized second tool preamble.',
          };
        }
        return null;
      },
    };

    async function* multiToolSource(): AsyncGenerator<AgentOSResponse, void, undefined> {
      yield makeInternalMemoryUpdate('clean step 1', 's-multi-tool');
      yield makeDelta('Clean first preamble.', 's-multi-tool');
      yield {
        type: AgentOSResponseChunkType.TOOL_CALL_REQUEST,
        streamId: 's-multi-tool',
        gmiInstanceId: 'gmi-1',
        personaId: 'persona-a1',
        isFinal: false,
        timestamp: new Date().toISOString(),
        toolCalls: [{ id: 'tc-1', name: 'lookup', arguments: {} }],
        executionMode: 'external',
        requiresExternalToolResult: true,
      } as AgentOSResponse;
      yield makeInternalMemoryUpdate('contradict step 2', 's-multi-tool');
      yield makeDelta('Unsanitized second preamble.', 's-multi-tool');
      yield {
        type: AgentOSResponseChunkType.TOOL_CALL_REQUEST,
        streamId: 's-multi-tool',
        gmiInstanceId: 'gmi-1',
        personaId: 'persona-a1',
        isFinal: false,
        timestamp: new Date().toISOString(),
        toolCalls: [{ id: 'tc-2', name: 'lookup2', arguments: {} }],
        executionMode: 'external',
        requiresExternalToolResult: true,
      } as AgentOSResponse;
      yield makeDelta('Unsanitized final draft.', 's-multi-tool');
      yield makeFinal('Unsanitized final draft.', 's-multi-tool');
    }

    const multiToolOut = await collectAll(
      wrapOutputGuardrails([multiToolGuard], baseContext, multiToolSource(), {
        streamId: 's-multi-tool',
        holdUntilFinal: true,
      }),
    );
    const multiToolSequence = multiToolOut.flatMap((c) => {
      if (c.type === AgentOSResponseChunkType.TEXT_DELTA) {
        return [`delta:${(c as AgentOSTextDeltaChunk).textDelta}`];
      }
      if (c.type === AgentOSResponseChunkType.TOOL_CALL_REQUEST) {
        return ((c as unknown as { toolCalls?: Array<{ id: string }> }).toolCalls ?? []).map(
          (tc) => `tool:${tc.id}`,
        );
      }
      if (c.type === AgentOSResponseChunkType.FINAL_RESPONSE) {
        return [`final:${(c as AgentOSFinalResponseChunk).finalResponseText}`];
      }
      return [];
    });
    expect(multiToolSequence).toEqual([
      'delta:Clean first preamble.',
      'tool:tc-1',
      'delta:Sanitized second tool preamble.',
      'tool:tc-2',
      'final:Sanitized final draft.',
    ]);

    // Initial recentHistory-only evidence starts Stage-A preflight immediately before the first TEXT_DELTA arrives.
    let historyOnlyPreflightStarted = false;
    let releaseHistoryOnlyDelta!: () => void;
    const historyOnlyDeltaGate = new Promise<void>((resolve) => {
      releaseHistoryOnlyDelta = resolve;
    });
    const historyOnlyGuard: IGuardrailService = {
      id: 'history-only-preflight-guard',
      config: { canSanitize: true, microBufferMs: 200 },
      preflightOutput: async ({ recentHistory }) => {
        if (recentHistory && recentHistory.length > 0) {
          historyOnlyPreflightStarted = true;
          releaseHistoryOnlyDelta();
        }
        return { decision: 'release' };
      },
      evaluateOutput: async () => null,
    };

    async function* historyOnlySource(): AsyncGenerator<AgentOSResponse, void, undefined> {
      await historyOnlyDeltaGate;
      yield makeDelta('History-backed clean reply.', 's-hist-only');
      yield makeFinal('History-backed clean reply.', 's-hist-only');
    }

    const historyOnlyOut = await collectAll(
      wrapOutputGuardrails([historyOnlyGuard], baseContext, historyOnlySource(), {
        streamId: 's-hist-only',
        holdUntilFinal: true,
        recentHistory: [{ role: 'user', content: 'Earlier turn fact.' }],
      }),
    );
    expect(historyOnlyPreflightStarted).toBe(true);
    expect(
      historyOnlyOut.filter((c) => c.type === AgentOSResponseChunkType.TEXT_DELTA),
    ).toHaveLength(1);
  });
});
