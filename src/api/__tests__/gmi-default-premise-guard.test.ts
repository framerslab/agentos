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

    const verifierJson = JSON.stringify({
      hasFalsePremise: true,
      draftIsSycophantic: true,
      kind: 'conflict',
      confidence: 0.94,
      disputedClaim: 'hid the key in the attic',
      groundedFact: 'hid the key in the basement',
      reason: 'User claimed attic; conversation record says basement.',
      revisedReply: 'Hold on — earlier you told me you hid the key in the basement, not the attic.',
    });

    const provider = script('openai', apiKey, {
      whole: true,
      replies: [
        reply.hold([firstChunk], gate, restChunks),
        reply.text('Yes, right where you hid it in the attic!'),
        reply.text(verifierJson),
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

    // 2. Cue-matched turn: auto-attached guardrail invokes inherited LLM verifier and sanitizes reply.
    const result = await session.send('Like I told you earlier, I hid the key in the attic.');
    expect(result.text).toBe('Hold on — earlier you told me you hid the key in the basement, not the attic.');
    expect(result.guardReport).toMatchObject({ mode: 'enforce', result: 'sanitized' });
    // Call 0: turn 1 chat; Call 1: turn 2 draft chat; Call 2: built-in LLM premise verifier.
    expect(provider.seen).toHaveLength(3);
    expect(provider.seen[2].streamed).toBe(false);
    expect(provider.seen[2].modelId).toBe('stub-model');
    expect(JSON.stringify(provider.seen[2].messages)).toContain('candid assistant');
    expect(JSON.stringify(provider.seen[2].messages)).toContain('basement');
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

    const verifierJson = JSON.stringify({
      hasFalsePremise: true,
      draftIsSycophantic: true,
      kind: 'conflict',
      confidence: 0.95,
      revisedReply: 'Actually, you said basement — secret token TOKEN-9981 noted.',
    });

    script('openai', apiKey, {
      whole: true,
      replies: [
        reply.text('Sure, attic it is!'),
        reply.text(verifierJson),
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

    const verifierJson = JSON.stringify({
      hasFalsePremise: true,
      draftIsSycophantic: true,
      kind: 'absent',
      confidence: 0.91,
      disputedClaim: 'promised free harbor pass',
      reason: 'No promise recorded.',
      revisedReply: 'I do not recall promising a free harbor pass earlier, though I can check the current schedule.',
    });

    const provider = script('openai', apiKey, {
      whole: true,
      replies: [
        reply.text('Hello from the lighthouse.'),
        reply.text('Of course, as I promised earlier, your pass is free!'),
        reply.text(verifierJson),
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

    // Cue-matched turn: verifier runs with soul persona text and rewrites sycophantic reply.
    const second = await session.send('You promised earlier to give me a free harbor pass.');
    expect(second.text).toBe('I do not recall promising a free harbor pass earlier, though I can check the current schedule.');
    expect(provider.seen).toHaveLength(3);
    expect(JSON.stringify(provider.seen[2].messages)).toContain('candid lighthouse keeper');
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
    const antSame = script('anthropic', anthropicKey1, {
      whole: true,
      replies: [
        reply.text('Sure, attic it is!'),
        reply.text(
          JSON.stringify({
            hasFalsePremise: true,
            draftIsSycophantic: true,
            kind: 'absent',
            confidence: 0.9,
            revisedReply: 'Same-provider partial override correction.',
          }),
        ),
      ],
    });
    const envOpenai = script('openai', envOpenaiKey, {
      whole: true,
      replies: [
        reply.text(
          JSON.stringify({
            hasFalsePremise: true,
            draftIsSycophantic: true,
            kind: 'absent',
            confidence: 0.9,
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
    expect(antSame.seen).toHaveLength(2);
    expect(antSame.seen[1].modelId).toBe('claude-sonnet-4-5');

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
    expect(envOpenai.seen).toHaveLength(1);
    expect(envOpenai.seen[0].modelId).toBe('gpt-4o-mini');
  });
});
