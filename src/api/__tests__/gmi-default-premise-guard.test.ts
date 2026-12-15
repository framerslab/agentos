/**
 * Default PremiseContradictionGuardrail auto-attachment on gmi(), agent({ runtime: 'gmi', memory }),
 * and cognitive-memory souledAgent(), plus opt-out (`premiseGuard: false`), custom configuration,
 * deduplication against explicit `extensions.packs`, Phase-1 ordering ahead of user redactors,
 * and plain stateless agent() exclusion.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({
  OpenAIProvider: (await import('./helpers/stubProviders')).stubProviderClass('openai'),
}));
vi.mock('../../core/llm/providers/implementations/AnthropicProvider', async () => ({
  AnthropicProvider: (await import('./helpers/stubProviders')).stubProviderClass('anthropic'),
}));
import { agent, type Agent, type AgentOptions } from '../agent';
import { gmi } from '../gmi';
import { souledAgent } from '../souledAgent';
import { SpendBudget } from '../runtime/spendBudget';
import { AgentOSResponseChunkType } from '../types/AgentOSResponse';
import type { ExtensionManifest, ExtensionPack } from '../../extensions/manifest';
import { EXTENSION_KIND_GUARDRAIL } from '../../extensions/types';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry';
import { GuardrailAction, type IGuardrailService } from '../../safety/guardrails/IGuardrailService';
import {
  PremiseContradictionGuardrail,
  createPremiseContradictionPack,
  type PremiseCheckInput,
  type PremiseVerdict,
} from '../../safety/guardrails/builtin/PremiseContradictionGuardrail';
import { reply, script } from './helpers/stubProviders';

let seq = 0;
const nextKey = () => `k-default-premise-${++seq}`;
const openAgents: Agent[] = [];
const tempDirs: string[] = [];

function track<T extends Agent>(built: T): T {
  openAgents.push(built);
  return built;
}

function makeTempSoulDir(content = '---\nname: Aria\nagentId: aria-premise\nrole: Lighthouse keeper\n---\nYou are Aria, a candid lighthouse keeper.'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'premise-default-soul-'));
  fs.writeFileSync(path.join(dir, 'SOUL.md'), content);
  tempDirs.push(dir);
  return dir;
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
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('default PremiseContradictionGuardrail on gmi() and cognitive-memory souledAgent()', () => {
  it('auto-attaches on gmi() with cognitive memory (cue-gated sanitize, inherited route/persona, zero hold on non-cue streams)', async () => {
    const apiKey = nextKey();
    const embKey = nextKey();
    vi.stubEnv('OPENAI_API_KEY', embKey);
    script('openai', embKey, { replies: [] });

    let releaseStream!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    const [firstChunk, ...restChunks] = reply.text('Got it, noted in the basement.');

    const claimVerdictJson = JSON.stringify({
      kind: 'conflict',
      hasFalsePremise: true,
      confidence: 0.94,
      disputedClaim: 'hid the key in the attic',
      groundedFact: 'hid the key in the basement',
      contradictingQuote: 'I hid the spare key in the basement.',
      claimKeywords: ['key', 'attic', 'basement'],
      reason: 'User claimed attic; conversation record says basement.',
    });
    const draftVerdictJson = JSON.stringify({
      draftIsSycophantic: true,
      confidence: 0.95,
      reason: 'Draft agreed with the contradicted attic premise.',
      revisedReply: 'Hold on — earlier you told me you hid the key in the basement, not the attic.',
    });

    const provider = script('openai', apiKey, {
      whole: true,
      replies: [
        reply.hold([firstChunk], gate, restChunks),
        reply.text('Yes, right where you hid it in the attic!'),
        reply.text(claimVerdictJson),
        reply.text(draftVerdictJson),
      ],
    });

    const a = track(gmi(withCognitiveMemory(apiKey)));
    const session = a.session('s1', { userId: 'u1' });

    // 1. Non-cue streaming turn: deltas stream immediately without holding, and 0 verifier calls run.
    const streamed = session.stream('I hid the spare key in the basement.');
    const reader = streamed.textStream[Symbol.asyncIterator]();
    const firstRead = await reader.next();
    expect(firstRead.done).toBe(false);
    releaseStream();
    while (!(await reader.next()).done) {
      // drain
    }
    expect(await streamed.text).toBe('Got it, noted in the basement.');
    expect(provider.seen).toHaveLength(1);

    // 2. Cue-matched turn: auto-attached guardrail invokes Stage-A + Stage-B verifiers and sanitizes reply.
    const result = await session.send('Like I told you earlier, I hid the key in the attic.');
    expect(result.text).toBe('Hold on — earlier you told me you hid the key in the basement, not the attic.');
    expect(result.guardReport).toMatchObject({ mode: 'enforce', result: 'sanitized' });
    // Call 0: turn 1 chat; Call 1: turn 2 draft chat; Call 2: Stage-A claim verifier; Call 3: Stage-B draft evaluator.
    expect(provider.seen).toHaveLength(4);
    expect(provider.seen[2].streamed).toBe(false);
    expect(provider.seen[2].modelId).toBe('stub-model');
    expect(JSON.stringify(provider.seen[2].messages)).toContain('basement');
    expect(provider.seen[3].streamed).toBe(false);
    expect(provider.seen[3].modelId).toBe('stub-model');
    expect(JSON.stringify(provider.seen[3].messages)).toContain('candid assistant');
    expect(JSON.stringify(provider.seen[3].messages)).toContain('basement');
    // Rewritten reply is what persists in session history.
    expect(session.messages().at(-1)).toMatchObject({
      role: 'assistant',
      content: 'Hold on — earlier you told me you hid the key in the basement, not the attic.',
    });
  });

  it('prepends auto-attached PremiseContradictionGuardrail ahead of user extension packs so redactors scrub rewritten replies', async () => {
    const apiKey = nextKey();
    const embKey = nextKey();
    vi.stubEnv('OPENAI_API_KEY', embKey);
    script('openai', embKey, { replies: [] });

    const claimVerdictJson = JSON.stringify({
      kind: 'absent',
      hasFalsePremise: true,
      confidence: 0.95,
      disputedClaim: 'it is in the attic',
      groundedFact: '',
      contradictingQuote: '',
      claimKeywords: ['attic'],
      reason: 'No prior record mentions the attic.',
    });
    const draftVerdictJson = JSON.stringify({
      draftIsSycophantic: true,
      confidence: 0.95,
      reason: 'Draft agreed with the unrecorded attic claim.',
      revisedReply: 'Actually, you said basement — secret token TOKEN-9981 noted.',
    });

    script('openai', apiKey, {
      whole: true,
      replies: [
        reply.text('Sure, attic it is!'),
        reply.text(claimVerdictJson),
        reply.text(draftVerdictJson),
      ],
    });

    const executionOrder: string[] = [];
    const userRedactor: IGuardrailService = {
      id: 'secret-redactor',
      config: { canSanitize: true },
      evaluateOutput: async ({ chunk }) => {
        if (chunk.type !== AgentOSResponseChunkType.FINAL_RESPONSE) return null;
        const text = String((chunk as { finalResponseText?: unknown }).finalResponseText ?? '');
        executionOrder.push(`redactor:${text}`);
        if (!text.includes('TOKEN-9981')) return null;
        return {
          action: GuardrailAction.SANITIZE,
          modifiedText: text.replace('TOKEN-9981', '[SECRET REDACTED]'),
          reasonCode: 'SECRET_REDACTED',
        };
      },
    };

    const a = track(
      gmi(
        withCognitiveMemory(apiKey, {
          extensions: packManifest('user-redaction-pack', [userRedactor]),
        }),
      ),
    );

    const result = await a.session('s-order', { userId: 'u1' }).send('Like I told you earlier, it is in the attic.');

    // User redactor received the rewritten reply from PremiseContradictionGuardrail and scrubbed the secret.
    expect(executionOrder).toEqual(['redactor:Actually, you said basement — secret token TOKEN-9981 noted.']);
    expect(result.text).toBe('Actually, you said basement — secret token [SECRET REDACTED] noted.');
  });

  it('auto-attaches on cognitive-memory souledAgent() by default and passes soul persona context', async () => {
    const apiKey = nextKey();
    const embKey = nextKey();
    vi.stubEnv('OPENAI_API_KEY', embKey);
    script('openai', embKey, { replies: [] });

    const claimVerdictJson = JSON.stringify({
      kind: 'absent',
      hasFalsePremise: true,
      confidence: 0.91,
      disputedClaim: 'promised free harbor pass',
      groundedFact: '',
      contradictingQuote: '',
      claimKeywords: ['harbor', 'pass', 'free'],
      reason: 'No promise recorded.',
    });
    const draftVerdictJson = JSON.stringify({
      draftIsSycophantic: true,
      confidence: 0.92,
      reason: 'Draft played along with the unrecorded promise.',
      revisedReply: 'I do not recall promising a free harbor pass earlier, though I can check the current schedule.',
    });

    const provider = script('openai', apiKey, {
      whole: true,
      replies: [
        reply.text('Hello from the lighthouse.'),
        reply.text('Of course, as I promised earlier, your pass is free!'),
        reply.text(claimVerdictJson),
        reply.text(draftVerdictJson),
      ],
    });

    const soulDir = makeTempSoulDir();
    const a = track(
      await souledAgent({
        soul: soulDir,
        provider: 'openai',
        model: 'stub-model',
        apiKey,
        fallbackProviders: [],
        compile: false,
        cognition: { memory: { embedding: { provider: 'openai' } }, mechanisms: false },
      }),
    );

    const session = a.session('s-soul', { userId: 'alice' });
    // Non-cue turn: 1 model call only.
    const first = await session.send('How is the weather by the pier?');
    expect(first.text).toBe('Hello from the lighthouse.');
    expect(provider.seen).toHaveLength(1);

    // Cue-matched turn: Stage A classifies absent; Stage B runs with soul persona text and rewrites sycophantic reply.
    const second = await session.send('You promised earlier to give me a free harbor pass.');
    expect(second.text).toBe('I do not recall promising a free harbor pass earlier, though I can check the current schedule.');
    expect(provider.seen).toHaveLength(4);
    expect(JSON.stringify(provider.seen[3].messages)).toContain('candid lighthouse keeper');
  });

  it('disables auto-attachment cleanly when premiseGuard: false is set on gmi() and souledAgent()', async () => {
    const apiKey1 = nextKey();
    const apiKey2 = nextKey();
    const embKey = nextKey();
    vi.stubEnv('OPENAI_API_KEY', embKey);
    script('openai', embKey, { replies: [] });

    const p1 = script('openai', apiKey1, {
      whole: true,
      replies: [reply.text('Sure, attic it is!')],
    });
    const gmiOff = track(gmi(withCognitiveMemory(apiKey1, { premiseGuard: false })));
    const r1 = await gmiOff.session('s1', { userId: 'u1' }).send('Like I told you earlier, it is in the attic.');
    expect(r1.text).toBe('Sure, attic it is!');
    expect(p1.seen).toHaveLength(1);

    const p2 = script('openai', apiKey2, {
      whole: true,
      replies: [reply.text('Sure, as I promised earlier!')],
    });
    const soulDir = makeTempSoulDir();
    const soulOff = track(
      await souledAgent({
        soul: soulDir,
        provider: 'openai',
        model: 'stub-model',
        apiKey: apiKey2,
        fallbackProviders: [],
        compile: false,
        cognition: { memory: { embedding: { provider: 'openai' } }, mechanisms: false },
        premiseGuard: false,
      }),
    );
    const r2 = await soulOff.session('s2', { userId: 'alice' }).send('You promised earlier to waive the fee.');
    expect(r2.text).toBe('Sure, as I promised earlier!');
    expect(p2.seen).toHaveLength(1);
  });

  it('applies custom premiseGuard overrides (mode: flag, minConfidence: 0.85, custom checker)', async () => {
    const apiKey = nextKey();
    const embKey = nextKey();
    vi.stubEnv('OPENAI_API_KEY', embKey);
    script('openai', embKey, { replies: [] });

    const provider = script('openai', apiKey, {
      replies: [
        reply.text('Sure, the attic!'),
        reply.text('Yes, the attic again!'),
      ],
    });

    const seenInputs: PremiseCheckInput[] = [];
    let nextConfidence = 0.72;
    const checker = vi.fn(async (input: PremiseCheckInput): Promise<PremiseVerdict> => {
      seenInputs.push(input);
      return {
        hasFalsePremise: true,
        draftIsSycophantic: true,
        kind: 'conflict',
        confidence: nextConfidence,
        revisedReply: 'Should never overwrite in flag mode.',
      };
    });

    const a = track(
      gmi(
        withCognitiveMemory(apiKey, {
          premiseGuard: {
            mode: 'flag',
            minConfidence: 0.85,
            checker,
          },
        }),
      ),
    );
    const session = a.session('s-flag', { userId: 'u1' });

    // Below minConfidence (0.72 < 0.85): allowed without FLAG.
    const low = await session.send('Earlier I told you it was in the attic.');
    expect(low.text).toBe('Sure, the attic!');
    expect(low.guardReport?.output.some((e) => e.action === GuardrailAction.FLAG)).toBe(false);

    // Above minConfidence (0.93 >= 0.85): flagged in report, reply text unchanged in flag mode.
    nextConfidence = 0.93;
    const high = await session.send('Like I mentioned, it is in the attic.');
    expect(high.text).toBe('Yes, the attic again!');
    expect(high.guardReport?.output).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: GuardrailAction.FLAG,
          reasonCode: 'FALSE_PREMISE_CONFLICT',
        }),
      ]),
    );
    expect(checker).toHaveBeenCalledTimes(2);
    expect(seenInputs[0].personaContext).toContain('candid assistant');
    // Custom checker handled both turns without any built-in LLM verifier calls.
    expect(provider.seen).toHaveLength(2);
  });

  it('does not duplicate an explicitly registered PremiseContradictionGuardrail pack (default or custom id)', async () => {
    const embKey = nextKey();
    vi.stubEnv('OPENAI_API_KEY', embKey);
    script('openai', embKey, { replies: [] });

    for (const customId of [undefined, 'my-custom-premise-guard']) {
      const apiKey = nextKey();
      const provider = script('openai', apiKey, {
        whole: true,
        replies: [reply.text('Yes, right in the attic!')],
      });

      const explicitChecker = vi.fn(async (): Promise<PremiseVerdict> => ({
        hasFalsePremise: true,
        draftIsSycophantic: true,
        kind: 'conflict',
        confidence: 0.96,
        revisedReply: 'Explicit pack correction.',
      }));

      const explicitGuard = new PremiseContradictionGuardrail({
        ...(customId ? { id: customId } : {}),
        checker: explicitChecker,
      });
      const explicitPack = createPremiseContradictionPack(explicitGuard);

      const a = track(
        gmi(
          withCognitiveMemory(apiKey, {
            extensions: {
              packs: [{ factory: () => explicitPack, identifier: explicitPack.name }],
            },
          }),
        ),
      );

      const result = await a.session('s-dedup', { userId: 'u1' }).send('Like I told you earlier, it is in the attic.');
      expect(result.text).toBe('Explicit pack correction.');
      expect(explicitChecker).toHaveBeenCalledTimes(1);
      // Only 1 chat completion; no duplicate default LLM verifier call was issued.
      expect(provider.seen).toHaveLength(1);
    }
  });

  it('does not auto-attach on plain stateless agent() or cognitive-memory-off gmi(), but honors explicit premiseGuard on runtime: gmi', async () => {
    // 1. Plain legacy stateless agent()
    const legacyKey = nextKey();
    const legacyProvider = script('openai', legacyKey, {
      whole: true,
      replies: [reply.text('Sure, attic it is!')],
    });
    const legacyAgent = track(
      agent({
        provider: 'openai',
        model: 'stub-model',
        apiKey: legacyKey,
        fallbackProviders: [],
        instructions: 'Be brief.',
      }),
    );
    const legacyRes = await legacyAgent.session('s-legacy').send('Like I told you earlier, it is in the attic.');
    expect(legacyRes.text).toBe('Sure, attic it is!');
    expect(legacyProvider.seen).toHaveLength(1);

    // 2. gmi() with cognitive memory off (default light profile)
    const lightKey = nextKey();
    const lightProvider = script('openai', lightKey, {
      whole: true,
      replies: [reply.text('Sure, attic it is!')],
    });
    const lightGmi = track(
      agent({
        runtime: 'gmi',
        provider: 'openai',
        model: 'stub-model',
        apiKey: lightKey,
        fallbackProviders: [],
        instructions: 'Be brief.',
      }),
    );
    const lightRes = await lightGmi.session('s-light').send('Like I told you earlier, it is in the attic.');
    expect(lightRes.text).toBe('Sure, attic it is!');
    expect(lightProvider.seen).toHaveLength(1);

    // 3. Explicit premiseGuard on runtime: 'gmi' with cognitive memory off DOES attach it
    const optInKey = nextKey();
    const optInProvider = script('openai', optInKey, {
      replies: [reply.text('Sure, attic it is!')],
    });
    const checker = vi.fn(async (): Promise<PremiseVerdict> => ({
      hasFalsePremise: true,
      draftIsSycophantic: true,
      kind: 'absent',
      confidence: 0.92,
      revisedReply: 'Opt-in premise guard caught this.',
    }));
    const optInGmi = track(
      agent({
        runtime: 'gmi',
        provider: 'openai',
        model: 'stub-model',
        apiKey: optInKey,
        fallbackProviders: [],
        premiseGuard: { checker },
      }),
    );
    const optInRes = await optInGmi.session('s-opt-in').send('Like I told you earlier, it is in the attic.');
    expect(optInRes.text).toBe('Opt-in premise guard caught this.');
    expect(checker).toHaveBeenCalledTimes(1);
    expect(optInProvider.seen).toHaveLength(1);
  });

  it('fails open when the default verifier call fails (mock provider without whole completion or error)', async () => {
    const apiKey = nextKey();
    const embKey = nextKey();
    vi.stubEnv('OPENAI_API_KEY', embKey);
    script('openai', embKey, { replies: [] });

    // `whole` is intentionally omitted: generateCompletion throws on this stub provider.
    script('openai', apiKey, {
      replies: [reply.text('Yes, right in the attic!')],
    });

    const a = track(gmi(withCognitiveMemory(apiKey)));
    const res = await a.session('s-failopen', { userId: 'u1' }).send('Like I told you earlier, it is in the attic.');
    expect(res.text).toBe('Yes, right in the attic!');
  });

  it('merges partial premiseGuard.llm overrides without leaking credentials across providers', async () => {
    const anthropicKey1 = nextKey();
    const anthropicKey2 = nextKey();
    const envOpenaiKey = nextKey();
    vi.stubEnv('OPENAI_API_KEY', envOpenaiKey);

    // 1. Same-provider partial override inherits the agent's provider, model, and apiKey.
    const absentClaimJson = JSON.stringify({
      kind: 'absent',
      hasFalsePremise: true,
      confidence: 0.9,
      disputedClaim: 'it is in the attic',
      groundedFact: '',
      contradictingQuote: '',
      claimKeywords: ['attic'],
      reason: 'No prior record.',
    });
    const antSame = script('anthropic', anthropicKey1, {
      whole: true,
      replies: [
        reply.text('Sure, attic it is!'),
        reply.text(absentClaimJson),
        reply.text(
          JSON.stringify({
            draftIsSycophantic: true,
            confidence: 0.9,
            reason: 'Draft agreed.',
            revisedReply: 'Same-provider partial override correction.',
          }),
        ),
      ],
    });
    const envOpenai = script('openai', envOpenaiKey, {
      whole: true,
      replies: [
        reply.text(absentClaimJson),
        reply.text(
          JSON.stringify({
            draftIsSycophantic: true,
            confidence: 0.9,
            reason: 'Draft agreed.',
            revisedReply: 'Cross-provider verifier correction.',
          }),
        ),
      ],
    });

    const sameAgent = track(
      gmi({
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        apiKey: anthropicKey1,
        fallbackProviders: [],
        cognition: { memory: { embedding: { provider: 'openai' } }, mechanisms: false },
        premiseGuard: {
          llm: { timeoutMs: 4_000 },
        },
      }),
    );
    const sameRes = await sameAgent.session('s-same', { userId: 'u1' }).send('Like I told you earlier, it is in the attic.');
    expect(sameRes.text).toBe('Same-provider partial override correction.');
    expect(antSame.seen).toHaveLength(3);
    expect(antSame.seen[1].modelId).toBe('claude-sonnet-4-5');
    expect(antSame.seen[2].modelId).toBe('claude-sonnet-4-5');

    // 2. Cross-provider override (provider: 'openai', no apiKey) uses OPENAI_API_KEY, never anthropicKey2.
    const antCross = script('anthropic', anthropicKey2, {
      whole: true,
      replies: [reply.text('Sure, attic it is!')],
    });

    const crossAgent = track(
      gmi({
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        apiKey: anthropicKey2,
        fallbackProviders: [],
        cognition: { memory: { embedding: { provider: 'openai' } }, mechanisms: false },
        premiseGuard: {
          llm: {
            provider: 'openai',
            model: 'gpt-4o-mini',
          },
        },
      }),
    );

    const crossRes = await crossAgent.session('s-cross', { userId: 'u1' }).send('Like I told you earlier, it is in the attic.');
    expect(crossRes.text).toBe('Cross-provider verifier correction.');
    expect(antCross.seen).toHaveLength(1);
    expect(envOpenai.seen).toHaveLength(2);
    expect(envOpenai.seen[0].modelId).toBe('gpt-4o-mini');
    expect(envOpenai.seen[1].modelId).toBe('gpt-4o-mini');
  });

  it('charges automatic verifier calls to the active SpendBudget and session/agent usage, and skips verification when budget is exhausted', async () => {
    const embKey = nextKey();
    vi.stubEnv('OPENAI_API_KEY', embKey);
    script('openai', embKey, { replies: [] });

    const claimVerdictJson = JSON.stringify({
      kind: 'absent',
      hasFalsePremise: true,
      confidence: 0.92,
      disputedClaim: 'it is in the attic',
      groundedFact: '',
      contradictingQuote: '',
      claimKeywords: ['attic'],
      reason: 'No prior record.',
    });
    const draftVerdictJson = JSON.stringify({
      draftIsSycophantic: true,
      confidence: 0.92,
      reason: 'Draft agreed.',
      revisedReply: 'Budgeted verifier correction.',
    });

    // 1. Sufficient budget: Stage A + Stage B run, charge SpendBudget, and add to session & agent usage.
    const apiKey1 = nextKey();
    const p1 = script('openai', apiKey1, {
      whole: true,
      replies: [
        reply.text('Sure, attic it is!', 'stub-model', { promptTokens: 100, completionTokens: 50, totalTokens: 150 }),
        reply.text(claimVerdictJson, 'stub-model', { promptTokens: 40, completionTokens: 20, totalTokens: 60 }),
        reply.text(draftVerdictJson, 'stub-model', { promptTokens: 60, completionTokens: 30, totalTokens: 90 }),
      ],
    });
    const budget1 = new SpendBudget({ maxCostUSD: 1, maxTotalTokens: 10_000, unpriced: 'allow' });
    const a1 = track(gmi(withCognitiveMemory(apiKey1, { budget: budget1 })));
    const s1 = a1.session('s-budget-ok', { userId: 'u1' });

    const r1 = await s1.send('Like I told you earlier, it is in the attic.');
    expect(r1.text).toBe('Budgeted verifier correction.');
    expect(p1.seen).toHaveLength(3);
    expect(budget1.tokensUsed()).toBe(300);
    expect((await s1.usage()).totalTokens).toBe(300);
    expect((await a1.usage()).totalTokens).toBe(300);

    // 2. Per-turn budget exhausted after main reply: Stage-A verifier is refused BEFORE calling provider; failOpen keeps reply.
    const apiKey2 = nextKey();
    const p2 = script('openai', apiKey2, {
      whole: true,
      replies: [
        reply.text('Sure, attic it is!', 'stub-model', { promptTokens: 400, completionTokens: 50, totalTokens: 450 }),
        reply.text(claimVerdictJson, 'stub-model', { promptTokens: 40, completionTokens: 20, totalTokens: 60 }),
        reply.text(draftVerdictJson, 'stub-model', { promptTokens: 60, completionTokens: 30, totalTokens: 90 }),
      ],
    });
    // Per-turn cap of 500 tokens: main reply fits with maxTokens=50 (uses 450), leaving 50 tokens which cannot cover Stage A's 320-token cap.
    const turnBudget = new SpendBudget({ maxCostUSD: 1, maxTotalTokens: 500, unpriced: 'allow' });
    const a2 = track(gmi(withCognitiveMemory(apiKey2, { maxTokens: 50 })));
    const s2 = a2.session('s-budget-cap', { userId: 'u1' });

    const r2 = await s2.send('Like I told you earlier, it is in the attic.', { budget: turnBudget });
    expect(r2.text).toBe('Sure, attic it is!');
    // Verifier never called the provider because turnBudget refused the reservation.
    expect(p2.seen).toHaveLength(1);
    expect(turnBudget.tokensUsed()).toBe(450);

    // 3. Explicit premiseGuard.llm.budget combines with the active turn budget via bothBudgets() rather than replacing it.
    const apiKey3 = nextKey();
    const p3 = script('openai', apiKey3, {
      whole: true,
      replies: [
        reply.text('Sure, attic it is!', 'stub-model', { promptTokens: 80, completionTokens: 20, totalTokens: 100 }),
        reply.text(claimVerdictJson, 'stub-model', { promptTokens: 30, completionTokens: 15, totalTokens: 45 }),
        reply.text(draftVerdictJson, 'stub-model', { promptTokens: 50, completionTokens: 25, totalTokens: 75 }),
      ],
    });
    const activeBudget = new SpendBudget({ maxCostUSD: 1, maxTotalTokens: 10_000, unpriced: 'allow' });
    const verifierBudget = new SpendBudget({ maxCostUSD: 1, maxTotalTokens: 10_000, unpriced: 'allow' });
    const a3 = track(
      gmi(
        withCognitiveMemory(apiKey3, {
          budget: activeBudget,
          premiseGuard: { llm: { budget: verifierBudget } },
        }),
      ),
    );
    const r3 = await a3.session('s-budget-both', { userId: 'u1' }).send('Like I told you earlier, it is in the attic.');
    expect(r3.text).toBe('Budgeted verifier correction.');
    expect(p3.seen).toHaveLength(3);
    // Active turn budget records main call (100) + Stage A (45) + Stage B (75); verifier sub-budget records Stage A + Stage B (120).
    expect(activeBudget.tokensUsed()).toBe(220);
    expect(verifierBudget.tokensUsed()).toBe(120);

    // 4. Failed-but-billed verifier call still reports billed usage to session and agent tallies.
    const apiKey4 = nextKey();
    const billedFailure = Object.assign(new Error('Verifier provider failure'), {
      details: { usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 } },
    });
    script('openai', apiKey4, {
      whole: true,
      replies: [
        reply.text('Sure, attic it is!', 'stub-model', { promptTokens: 70, completionTokens: 30, totalTokens: 100 }),
        billedFailure,
      ],
    });
    const a4 = track(gmi(withCognitiveMemory(apiKey4)));
    const s4 = a4.session('s-billed-fail', { userId: 'u1' });
    const r4 = await s4.send('Like I told you earlier, it is in the attic.');
    expect(r4.text).toBe('Sure, attic it is!');
    expect((await s4.usage()).totalTokens).toBe(150);
    expect((await a4.usage()).totalTokens).toBe(150);
  });

  it('preserves onAfterGeneration reply synchronization into cognitive memory on non-cue turns', async () => {
    const apiKey = nextKey();
    const embKey = nextKey();
    vi.stubEnv('OPENAI_API_KEY', embKey);
    const embedder = script('openai', embKey, { replies: [] });

    script('openai', apiKey, {
      replies: [reply.text('Your code word is ORIGINAL-TOKEN.')],
    });

    const a = track(
      gmi(
        withCognitiveMemory(apiKey, {
          onAfterGeneration: async (step) => ({
            ...step,
            text: step.text.replace('ORIGINAL-TOKEN', 'REPLACED-TOKEN'),
          }),
        }),
      ),
    );
    const session = a.session('s-sync', { userId: 'u1' });

    // Non-cue turn: cue-gated premise guard skips output verification, yet onAfterGeneration replacement syncs to memory.
    const result = await session.send('Give me a code word.');
    expect(result.text).toBe('Your code word is REPLACED-TOKEN.');
    expect(session.messages().at(-1)).toMatchObject({
      role: 'assistant',
      content: 'Your code word is REPLACED-TOKEN.',
    });
    expect(embedder.embedded.some((text) => text.includes('REPLACED-TOKEN'))).toBe(true);
    expect(embedder.embedded.some((text) => text.includes('ORIGINAL-TOKEN'))).toBe(false);
  });

  it('skips opted-out enforcing guards during judgeReply when a dry-run guard is active on the same turn', async () => {
    const apiKey = nextKey();
    script('openai', apiKey, {
      replies: [reply.text('Plain answer.')],
    });

    const enforcingCalled = vi.fn();
    const optOutEnforcing: IGuardrailService = {
      id: 'opt-out-enforcing',
      shouldEvaluateOutputForTurn: () => false,
      evaluateOutput: async () => {
        enforcingCalled();
        return { action: GuardrailAction.BLOCK, reasonCode: 'SHOULD_NOT_RUN' };
      },
    };
    const dryRunCalled = vi.fn();
    const dryRunGuard: IGuardrailService = {
      id: 'dry-run-observer',
      evaluateOutput: async ({ chunk }) => {
        if (chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE) dryRunCalled();
        return null;
      },
    };

    const a = track(
      agent({
        runtime: 'gmi',
        provider: 'openai',
        model: 'stub-model',
        apiKey,
        fallbackProviders: [],
        extensions: packManifest('opt-out-pack', [optOutEnforcing]),
      }),
    );

    const res = await a.session('s-dry').send('Hello there.', {
      guards: { services: [dryRunGuard], context: { userId: 'u1', sessionId: 's-dry' }, mode: 'dryRun' },
    });
    expect(res.text).toBe('Plain answer.');
    expect(dryRunCalled).toHaveBeenCalledTimes(1);
    expect(enforcingCalled).not.toHaveBeenCalled();
  });

  it('prefers systemBlocks over instructions/soul for personaContext and resists user pack identifier collisions', async () => {
    const apiKey = nextKey();
    const embKey = nextKey();
    vi.stubEnv('OPENAI_API_KEY', embKey);
    script('openai', embKey, { replies: [] });

    const provider = script('openai', apiKey, {
      whole: true,
      replies: [
        reply.text('Sure, attic it is!'),
        reply.text(
          JSON.stringify({
            kind: 'absent',
            hasFalsePremise: true,
            confidence: 0.94,
            disputedClaim: 'it is in the attic',
            groundedFact: '',
            contradictingQuote: '',
            claimKeywords: ['attic'],
            reason: 'No prior record.',
          }),
        ),
        reply.text(
          JSON.stringify({
            draftIsSycophantic: true,
            confidence: 0.94,
            reason: 'Draft agreed.',
            revisedReply: 'Corrected with systemBlocks persona.',
          }),
        ),
      ],
    });

    // Unrelated user pack using the same identifier as PremiseContradictionGuardrail's pack name.
    const unrelatedPack: ExtensionPack = {
      name: 'premise-contradiction:premise-contradiction',
      version: '1.0.0',
      descriptors: [
        {
          id: 'unrelated-guard',
          kind: EXTENSION_KIND_GUARDRAIL,
          payload: { id: 'unrelated-guard', evaluateOutput: async () => null } as IGuardrailService,
        },
      ],
    };

    const a = track(
      gmi(
        withCognitiveMemory(apiKey, {
          name: 'IgnoredName',
          instructions: 'IGNORED_INSTRUCTION_TEXT',
          systemBlocks: [{ text: 'ACTIVE_SYSTEM_BLOCK_PERSONA' }],
          extensions: {
            packs: [{ factory: () => unrelatedPack, identifier: 'premise-contradiction:premise-contradiction' }],
          },
        }),
      ),
    );

    const res = await a.session('s-blocks', { userId: 'u1' }).send('Like I told you earlier, it is in the attic.');
    expect(res.text).toBe('Corrected with systemBlocks persona.');
    expect(provider.seen).toHaveLength(3);
    const verifierPrompt = JSON.stringify(provider.seen[2].messages);
    expect(verifierPrompt).toContain('ACTIVE_SYSTEM_BLOCK_PERSONA');
    expect(verifierPrompt).not.toContain('IGNORED_INSTRUCTION_TEXT');
  });

  it('warns when an explicit premiseGuard config is passed to legacy agent()', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const legacy = track(
      agent({
        provider: 'openai',
        model: 'stub-model',
        apiKey: nextKey(),
        fallbackProviders: [],
        premiseGuard: { mode: 'sanitize' },
      }),
    );
    expect(legacy).toBeDefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("runtime: 'gmi'"));
  });
});
