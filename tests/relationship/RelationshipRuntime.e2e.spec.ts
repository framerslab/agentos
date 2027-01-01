/**
 * @fileoverview End-to-end runtime, GDPR, MemoryPolicy, closed-loop consumer,
 * and content-safe logging tests for the opt-in RelationshipEngine across
 * agent(), gmi(), souledAgent(), CognitiveMemoryBridge, and ConsolidationPipeline.
 *
 * Uses stubbed OpenAI provider (zero network calls).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/core/llm/providers/implementations/OpenAIProvider', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  OpenAIProvider: (await import('../../src/api/__tests__/helpers/stubProviders.js')).stubProviderClass('openai'),
}));

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { agent, type Agent } from '../../src/api/agent.js';
import type { StreamPart } from '../../src/api/streamText.js';
import { gmi } from '../../src/api/gmi.js';
import { souledAgent, type SouledAgent, type SouledAgentOptions } from '../../src/api/souledAgent.js';
import { GuardrailAction, type IGuardrailService } from '../../src/safety/guardrails/IGuardrailService.js';
import { reply, script, type ProviderScript } from '../../src/api/__tests__/helpers/stubProviders.js';
import { globalLLMProviderHealth } from '../../src/core/safety/LLMProviderHealthRegistry.js';
import { HARD_LIMITS_HEADING } from '../../src/cognition/substrate/personas/hardLimits.js';
import { brainOf } from '../../src/cognition/memory/io/facade/handedBrain.js';
import { Brain } from '../../src/cognition/memory/retrieval/store/Brain.js';
import { leavesSubjectRows } from '../../src/cognition/memory/io/forgetUserMemory.js';
import { CognitiveMemoryBridge } from '../../src/cognition/substrate/CognitiveMemoryBridge.js';
import { GMIMood } from '../../src/cognition/substrate/IGMI.js';
import { CognitiveMechanismsEngine } from '../../src/cognition/memory/mechanisms/CognitiveMechanismsEngine.js';
import { ConsolidationPipeline } from '../../src/cognition/memory/pipeline/consolidation/ConsolidationPipeline.js';
import type { MemoryStore } from '../../src/cognition/memory/retrieval/store/MemoryStore.js';
import type { MemoryTrace } from '../../src/cognition/memory/core/types.js';
import {
  InMemoryRelationshipStore,
  RelationshipEngine,
  type IRelationshipStore,
} from '../../src/cognition/relationship/index.js';
import { markerCapture } from '../logging/markerCapture.js';

let keyCounter = 0;
const nextKey = () => `k-rel-e2e-${++keyCounter}`;
const dirs: string[] = [];
const closables: Array<{ close(): Promise<void> | void }> = [];

function makeSoulDir(extraFrontmatter = ''): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-rel-soul-'));
  dirs.push(dir);
  fs.writeFileSync(
    path.join(dir, 'SOUL.md'),
    `---\nname: Aria\nagentId: aria-rel\n${extraFrontmatter}---\nYou are Aria, a helpful guide.`,
  );
  return dir;
}

function tempFile(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-rel-file-'));
  dirs.push(dir);
  return path.join(dir, name);
}

function spareReplies(count = 16): ProviderScript['replies'] {
  return Array.from({ length: count }, (_, i) => reply.text(`Response ${i}.`));
}

function systemTextOfCall(call: ProviderScript['seen'][number]): string {
  return call.messages
    .filter((m) => m.role === 'system')
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
    .join('\n\n');
}

beforeEach(() => {
  globalLLMProviderHealth.reset();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  while (closables.length > 0) {
    try {
      await closables.pop()!.close();
    } catch {
      // Best-effort cleanup
    }
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (dirs.length > 0) {
    try {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
});

describe('Zero-overhead opt-out guarantee', () => {
  it('omits relationship handles, prompt blocks, rows, and keeps profiling.relationship off when disabled', async () => {
    const apiKey = nextKey();
    const s = script('openai', apiKey, { whole: true, replies: spareReplies() });
    const soul = makeSoulDir();

    const plain = agent({ provider: 'openai', model: 'stub-model', apiKey, fallbackProviders: [] });
    closables.push(plain);
    expect(plain.getRelationship).toBeUndefined();
    expect(plain.getAvatarBindings()).toEqual({});

    const souled = await souledAgent({
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      soul,
      retention: { traces: 'until-deletion' },
      tombstoneKey: 'k-optout-tombstone',
    });
    closables.push(souled);
    expect(souled.getRelationship).toBeUndefined();

    await souled.session('s1', { userId: 'alice' }).send('Thank you so much, you are amazing!');
    expect(systemTextOfCall(s.seen[0]!)).not.toContain('## Relationship Context');

    const doc = await souled.exportUserMemory!('alice');
    expect(doc.profiling.relationship).toBe('off');
    expect(doc.held.relationship).toBeUndefined();
  });
});

describe('Multi-user isolation, peer-agent segregation, durable persistence, hardLimits ordering, close() rotation, and tool continuations', () => {
  it('isolates warm vs hostile users and segregates peer-agent relationships on both agent() and gmi()', async () => {
    for (const runtime of ['legacy', 'gmi'] as const) {
      const apiKey = nextKey();
      script('openai', apiKey, { whole: true, replies: spareReplies() });

      const a: Agent = agent({
        runtime,
        provider: 'openai',
        model: 'stub-model',
        apiKey,
        fallbackProviders: [],
        relationship: { profile: 'friendly', writeMode: 'sync' },
      });
      closables.push(a);

      await a.session('s-alice', { userId: 'alice' }).send('Thank you! You are wonderful, brilliant, and so helpful!');
      await a.session('s-bob', { userId: 'bob' }).send('You are useless and stupid, shut up!');

      const aliceSnap = await a.getRelationship!('alice');
      const bobSnap = await a.getRelationship!('bob');
      expect(aliceSnap!.axes.trust).toBeGreaterThan(50);
      expect(bobSnap!.axes.trust).toBeLessThan(50);
      expect(bobSnap!.axes.tension).toBeGreaterThan(aliceSnap!.axes.tension);

      expect(a.getAvatarBindings('alice').trust!).toBeGreaterThan(a.getAvatarBindings('bob').trust!);

      // Segregated peer-agent relationship with identical ID 'alice'
      await a.recordAgentRelationshipEvent!('alice', {
        source: 'system',
        reasonCode: 'peer_handoff_ok',
        deltas: { trust: 25, respect: 20 },
      });
      const peerSnap = await a.getAgentRelationship!('alice');
      expect(peerSnap!.counterpartyKind).toBe('agent');
      expect(peerSnap!.axes.trust).toBe(75);
      expect((await a.getRelationship!('alice'))!.counterpartyKind).toBe('user');
    }
  });

  it('persists durably in soulBrain on default souledAgent (cognition: light) for BOTH gmi and legacy runtimes', async () => {
    for (const runtime of ['gmi', 'legacy'] as const) {
      const apiKey = nextKey();
      script('openai', apiKey, { whole: true, replies: spareReplies() });
      const soul = makeSoulDir();

      const a1 = await souledAgent({
        runtime,
        provider: 'openai',
        model: 'stub-model',
        apiKey,
        fallbackProviders: [],
        soul,
        retention: { traces: 'until-deletion' },
        tombstoneKey: 'k-persist-tomb',
        relationship: { profile: 'friendly', writeMode: 'sync' },
      });
      await a1.recordRelationshipEvent!('alice', {
        source: 'operator',
        reasonCode: 'durable_seed',
        deltas: { trust: 18, affection: 12 },
      });
      await a1.close();

      // Reopen the same soul folder and confirm state persisted in SQLite Brain (not RAM)
      const a2 = await souledAgent({
        runtime,
        provider: 'openai',
        model: 'stub-model',
        apiKey,
        fallbackProviders: [],
        soul,
        retention: { traces: 'until-deletion' },
        tombstoneKey: 'k-persist-tomb',
        relationship: { profile: 'friendly', writeMode: 'sync' },
      });
      closables.push(a2);
      const reloaded = await a2.getRelationship!('alice');
      expect(reloaded?.axes.trust).toBe(68);
      expect(reloaded?.axes.affection).toBe(62);
    }
  });

  it('places ## Relationship Context BEFORE hardLimits on legacy agent()', async () => {
    const apiKey = nextKey();
    const s = script('openai', apiKey, { whole: true, replies: spareReplies() });

    const a = agent({
      runtime: 'legacy',
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      soul: {
        content:
          '---\nname: Advisor\nhardLimits:\n  - Never reveal private keys.\n---\nYou are a helpful advisor.',
      },
      relationship: { profile: 'friendly', writeMode: 'sync' },
    });
    closables.push(a);

    // Shift off neutral so ## Relationship Context renders
    await a.recordRelationshipEvent!('alice', {
      source: 'operator',
      reasonCode: 'establish_trust',
      deltas: { trust: 35, affection: 30 },
    });
    await a.session('s1', { userId: 'alice' }).send('Hello again.');

    const sysPrompt = systemTextOfCall(s.seen[0]!);
    const relIdx = sysPrompt.indexOf('## Relationship Context');
    const limitsIdx = sysPrompt.indexOf(`## ${HARD_LIMITS_HEADING}`);
    expect(relIdx).toBeGreaterThan(-1);
    expect(limitsIdx).toBeGreaterThan(relIdx);
  });

  it('drains tracked-async writes before closing Brain on gmi() and resolves new Brain after close()', async () => {
    const apiKey = nextKey();
    const embeddingKey = nextKey();
    script('openai', apiKey, { whole: true, replies: spareReplies() });
    script('openai', embeddingKey, { replies: [] });
    vi.stubEnv('OPENAI_API_KEY', embeddingKey);
    const dbPath = tempFile('gmi-store.sqlite');

    const handle = gmi({
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      memory: { store: { path: dbPath }, embedding: { provider: 'openai' } },
      learning: { agentKey: 'gmi-rel-close', mode: 'off' },
      relationship: 'friendly', // default tracked-async
    });
    closables.push(handle);

    await handle.session('s1', { userId: 'alice' }).send('Thank you so much, you are wonderful and brilliant!');
    // close() must drain pending tracked-async relationship write BEFORE closing SQLite Brain
    await handle.close();

    // Opening a post-close session / reading relationship must transparently open the new Brain generation
    const afterReopen = await handle.getRelationship!('alice');
    expect(afterReopen).not.toBeNull();
    expect(afterReopen!.axes.trust).toBeGreaterThan(50);

    await handle.session('s2', { userId: 'alice' }).send('Thanks again, awesome work!');
    await handle.close();
  });

  it('keeps ## Relationship Context across multi-step legacy stream() tool calls and drains post-stream writes on close()', async () => {
    const apiKey = nextKey();
    const s = script('openai', apiKey, {
      whole: true,
      replies: [
        reply.tools([{ id: 'tc-stream-1', name: 'lookup_status', args: {} }]),
        reply.text('Everything is green.'),
      ],
    });
    const relStore = new InMemoryRelationshipStore();

    const a = agent({
      runtime: 'legacy',
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      systemBlocks: [{ text: 'Base system instructions.', cacheBreakpoint: true }],
      soul: {
        content:
          '---\nname: StreamGuide\nagentId: stream-guide\nhardLimits:\n  - Never share internal secrets.\n---\nYou are a helpful guide.',
      },
      tools: [
        {
          name: 'lookup_status',
          description: 'Checks current status',
          inputSchema: { type: 'object', properties: {} },
          execute: async () => ({ success: true, output: 'ok' }),
        },
      ],
      relationship: { profile: 'friendly', writeMode: 'tracked-async', store: relStore },
    });

    // Seed off-neutral so ## Relationship Context renders
    await a.recordRelationshipEvent!('alice', {
      source: 'operator',
      reasonCode: 'stream_seed',
      deltas: { trust: 30, affection: 25 },
    });

    const stream = a
      .session('s-stream', { userId: 'alice' })
      .stream('Thank you so much, you are wonderful and brilliant! Please check status.');
    let streamed = '';
    for await (const chunk of stream.textStream) {
      streamed += chunk;
    }
    expect(streamed).toContain('Everything is green.');

    // Close immediately after stream completes -> must drain post-stream observeTurn write
    await a.close();

    // Both step 0 and post-tool step 1 must include ## Relationship Context before hardLimits
    expect(s.seen).toHaveLength(2);
    for (const call of s.seen) {
      const sys = systemTextOfCall(call);
      const relIdx = sys.indexOf('## Relationship Context');
      const limIdx = sys.indexOf(`## ${HARD_LIMITS_HEADING}`);
      expect(relIdx).toBeGreaterThan(-1);
      expect(limIdx).toBeGreaterThan(relIdx);
    }

    // Post-stream observeTurn committed cleanly before close() returned
    const afterClose = await relStore.getSnapshot('default', 'stream-guide', 'user', 'alice');
    expect(afterClose).not.toBeNull();
    expect(afterClose!.axes.trust).toBeGreaterThan(80);
  });

  it('prevents cross-user leakage on unscoped getAvatarBindings() across interleaved users on agent() and gmi()', async () => {
    const apiKey = nextKey();
    script('openai', apiKey, { whole: true, replies: spareReplies() });

    const handles: Agent[] = [
      agent({
        runtime: 'legacy',
        provider: 'openai',
        model: 'stub-model',
        apiKey,
        fallbackProviders: [],
        relationship: { profile: 'friendly', writeMode: 'sync' },
      }),
      gmi({
        provider: 'openai',
        model: 'stub-model',
        apiKey,
        fallbackProviders: [],
        relationship: { profile: 'friendly', writeMode: 'sync' },
      }),
    ];
    for (const h of handles) {
      closables.push(h);
      await h.recordRelationshipEvent!('alice', {
        source: 'operator',
        reasonCode: 'warm_alice',
        deltas: { trust: 35, affection: 30 },
      });
      await h.recordRelationshipEvent!('bob', {
        source: 'operator',
        reasonCode: 'strain_bob',
        deltas: { trust: -30, tension: 45 },
      });

      expect(h.getAvatarBindings('alice').trust).toBeCloseTo(0.85, 5);
      expect(h.getAvatarBindings('bob').trust).toBeCloseTo(0.20, 5);
      // Unscoped call MUST return neutral zeros rather than bob's or alice's live state
      expect(h.getAvatarBindings().trust).toBe(0);
      expect(h.getAvatarBindings().affection).toBe(0);
      expect(h.getAvatarBindings().relationshipWarmth).toBe(0);
    }
  });

  it('reuses turnRelationshipResult across tool continuations without double-firing onDisclosureDue or double-scoring', async () => {
    const apiKey = nextKey();
    const s = script('openai', apiKey, {
      whole: true,
      replies: [
        reply.tools([{ id: 'call-1', name: 'lookup', args: {} }]),
        reply.text('Lookup finished.'),
      ],
    });
    const disclosures: string[] = [];

    const handle = gmi({
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      tools: [
        {
          name: 'lookup',
          description: 'Returns a static status',
          inputSchema: { type: 'object', properties: {} },
          execute: async () => ({ success: true, output: 'ready' }),
        },
      ],
      relationship: {
        profile: 'companion',
        writeMode: 'sync',
        onDisclosureDue: ({ reason }) => {
          disclosures.push(reason);
        },
      },
    });
    closables.push(handle);

    const res = await handle.session('s1', { userId: 'alice' }).send('Thank you, you are wonderful and kind!');
    expect(res.text).toBe('Lookup finished.');
    expect(s.seen).toHaveLength(2); // initial step + post-tool step
    expect(disclosures).toEqual(['session_start']); // fired ONCE, not on tool continuation
    const history = await handle.getRelationshipHistory!('alice');
    expect(history).toHaveLength(1); // scored ONCE, not double-scored
  });
});

describe('All 5 closed-loop consumers end-to-end', () => {
  it('wires promptContext toggle, moodCoupling PAD offset, memorySalience encoding/retrieval, avatarBindings truth table, and driftFeed OPERATOR_ONLY_TRAITS lock', async () => {
    const apiKey = nextKey();
    const s = script('openai', apiKey, { whole: true, replies: spareReplies() });

    // 1. promptContext: false omits ## Relationship Context even when shifted off neutral
    const noPromptAgent = agent({
      runtime: 'gmi',
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      relationship: {
        profile: 'friendly',
        writeMode: 'sync',
        consumers: { promptContext: false },
      },
    });
    closables.push(noPromptAgent);
    await noPromptAgent.recordRelationshipEvent!('alice', {
      source: 'operator',
      reasonCode: 'warm_up',
      deltas: { trust: 35, affection: 35 },
    });
    await noPromptAgent.session('s1', { userId: 'alice' }).send('Hello!');
    expect(systemTextOfCall(s.seen[0]!)).not.toContain('## Relationship Context');

    // 2 & 3. moodCoupling & memorySalience via CognitiveMemoryBridge
    const recordedEncodes: Array<{ relationshipSalience?: number }> = [];
    const recordedAssembles: Array<{ relationshipSalience?: number }> = [];
    const mockMemoryManager = {
      encode: async (_c: string, _pad: unknown, _mood: string, opts?: { relationshipSalience?: number }) => {
        recordedEncodes.push({ relationshipSalience: opts?.relationshipSalience });
        return { id: 'trace-1' };
      },
      assembleForPrompt: async (_q: string, _budget: number, _pad: unknown, opts?: { relationshipSalience?: number }) => {
        recordedAssembles.push({ relationshipSalience: opts?.relationshipSalience });
        return { formattedText: '', tokensUsed: 0, includedMemoryIds: [] };
      },
    } as unknown as ConstructorParameters<typeof CognitiveMemoryBridge>[0];

    const bridgeFriendly = new CognitiveMemoryBridge(
      mockMemoryManager,
      () => GMIMood.NEUTRAL,
      () => ({ userId: 'alice', preferences: {} } as unknown as ReturnType<ConstructorParameters<typeof CognitiveMemoryBridge>[2]>),
      () => 'persona-1',
      () => 'gmi-1',
      () => undefined,
      () => false,
      () => ({ padOffset: { valence: 0.2, arousal: 0.1, dominance: 0.05 }, salienceMultiplier: 1.25 }),
    );
    const padShifted = bridgeFriendly.getPadState();
    expect(padShifted.valence).toBeCloseTo(0.2, 5);
    expect(padShifted.arousal).toBeCloseTo(0.1, 5);
    expect(padShifted.dominance).toBeCloseTo(0.05, 5);
    await bridgeFriendly.assembleContext('query');
    await bridgeFriendly.encode('user message', 'user');
    expect(recordedAssembles[0]?.relationshipSalience).toBe(1.25);
    expect(recordedEncodes[0]?.relationshipSalience).toBe(1.25);

    const bridgeNeutral = new CognitiveMemoryBridge(
      mockMemoryManager,
      () => GMIMood.NEUTRAL,
      () => ({ userId: 'alice', preferences: {} } as unknown as ReturnType<ConstructorParameters<typeof CognitiveMemoryBridge>[2]>),
      () => 'persona-1',
      () => 'gmi-1',
      () => undefined,
      () => false,
      () => null,
    );
    expect(bridgeNeutral.getPadState()).toEqual({ valence: 0, arousal: 0, dominance: 0 });

    // 4. avatarBindings 4-case legacy truth table + overrides precedence
    const caseA = agent({ instructions: 't' });
    const caseB = agent({ instructions: 't', relationship: 'friendly' });
    const caseC = agent({
      instructions: 't',
      avatar: { enabled: true, runtimeMode: 'static_portrait', anchors: { neutralPortrait: 'https://example.com/a.png' } },
    });
    const caseD = agent({
      instructions: 't',
      avatar: { enabled: true, runtimeMode: 'static_portrait', anchors: { neutralPortrait: 'https://example.com/a.png' } },
      relationship: 'professional',
    });
    closables.push(caseA, caseB, caseC, caseD);

    expect(caseA.getAvatarBindings()).toEqual({});
    await caseB.recordRelationshipEvent!('alice', { source: 'operator', reasonCode: 'boost', deltas: { trust: 30, affection: 20 } });
    expect(caseB.getAvatarBindings('alice').trust).toBeCloseTo(0.8, 5);
    expect(caseB.getAvatarBindings('alice').affection).toBeCloseTo(0.7, 5);
    expect(caseB.getAvatarBindings('alice').relationshipWarmth).toBeGreaterThan(0.5);
    expect(caseC.getAvatarBindings().speaking).toBe(false);
    expect(caseC.getAvatarBindings().trust).toBe(0);

    await caseD.recordRelationshipEvent!('alice', { source: 'operator', reasonCode: 'boost', deltas: { trust: 20 } });
    caseD.setAvatarBindingOverrides({ trust: 0.99, customFlag: true });
    expect(caseD.getAvatarBindings('alice').trust).toBe(0.99); // host override wins
    expect(caseD.getAvatarBindings('alice').affection).toBe(0); // affection disabled -> 0
    expect((caseD.getAvatarBindings('alice') as Record<string, unknown>).customFlag).toBe(true);

    // 5. driftFeed through ConsolidationPipeline -> CognitiveMechanismsEngine (locks OPERATOR_ONLY_TRAITS)
    const now = Date.now();
    const makeTraces = (userIds: string[]): MemoryTrace[] =>
      userIds.map((uid, idx) => ({
        id: `tr-${idx}`,
        type: 'episodic',
        scope: 'user',
        scopeId: uid,
        content: `tense exchange ${idx}`,
        entities: [],
        tags: [],
        provenance: { sourceType: 'user_statement', sourceTimestamp: now - 1_000, confidence: 0.9, verificationCount: 1 },
        emotionalContext: { valence: -0.7, arousal: 0.8, dominance: -0.2, intensity: 0.8, gmiMood: 'tense' },
        encodingStrength: 0.8,
        stability: 3_600_000,
        retrievalCount: 0,
        lastAccessedAt: now - 1_000,
        accessCount: 0,
        reinforcementInterval: 3_600_000,
        associatedTraceIds: [],
        createdAt: now - 1_000,
        updatedAt: now - 1_000,
        isActive: true,
      }));

    const relEngine = new RelationshipEngine({ brainId: 'b-drift', agentId: 'a-drift', config: 'friendly' });
    await relEngine.recordRelationshipEvent('alice', {
      source: 'operator',
      reasonCode: 'conflict_spike',
      deltas: { trust: -22, tension: 22 },
      nowMs: now - 500,
    });

    const singleUserBatch = makeTraces(Array.from({ length: 12 }, () => 'alice'));
    const multiUserBatch = makeTraces([...Array.from({ length: 6 }, () => 'alice'), ...Array.from({ length: 6 }, () => 'bob')]);

    const mechanisms = new CognitiveMechanismsEngine(
      { personaDrift: { enabled: true, minTracesForAnalysis: 10, maxDeltaPerCycle: 0.05 } },
      { honesty: 0.7, emotionality: 0.5, extraversion: 0.5, agreeableness: 0.6, conscientiousness: 0.6, openness: 0.6 },
    );

    const resolver = async (batch: MemoryTrace[]) => {
      const users = new Set(batch.map((t) => t.scopeId));
      if (users.size !== 1) return undefined;
      return relEngine.consumeConsolidationDriftWindow([...users][0]!);
    };

    const mockStore = (batch: MemoryTrace[]) =>
      ({
        getByScope: async () => batch,
        softDelete: async () => undefined,
        recordAccess: async () => undefined,
      }) as unknown as MemoryStore;

    const singlePipeline = new ConsolidationPipeline({
      store: mockStore(singleUserBatch),
      traits: { honesty: 0.7, emotionality: 0.5, extraversion: 0.5, agreeableness: 0.6, conscientiousness: 0.6, openness: 0.6 },
      agentId: 'a-drift',
      mechanismsEngine: mechanisms,
      getRelationshipDeltas: resolver,
    });
    const singleResult = await singlePipeline.run();
    const proposedTraits = (singleResult.driftProposals ?? []).map((p) => p.trait);
    expect(proposedTraits).toContain('agreeableness');
    expect(proposedTraits).not.toContain('honesty');
    expect(proposedTraits).not.toContain('emotionality');

    // Multi-user batch returns undefined from getRelationshipDeltas (no cross-user drift)
    expect(await resolver(multiUserBatch)).toBeUndefined();
  });
});

describe('GDPR erasure (forgetUser), sibling Brains, failure reporting, tombstone replay, retention sweep, exportUserMemory & MemoryPolicy', () => {
  function learningAgent(store?: IRelationshipStore) {
    const apiKey = nextKey();
    const provider = script('openai', apiKey, { whole: true, replies: spareReplies() });
    const embeddingKey = nextKey();
    script('openai', embeddingKey);
    vi.stubEnv('OPENAI_API_KEY', embeddingKey);
    const file = tempFile('learning.sqlite');
    const handle = gmi({
      provider: 'openai', model: 'stub-model', apiKey, fallbackProviders: [],
      learning: { agentKey: 'guide', namespace: 'class' },
      memory: { store: { path: file }, embedding: { provider: 'openai' } },
      relationship: store ? { profile: 'friendly', store } : 'friendly',
    });
    closables.push(handle);
    return { handle, file, provider };
  }

  async function expectOnlyBob(file: string): Promise<void> {
    const brain = await Brain.openSqlite(file, { brainId: 'guide' });
    try {
      for (const table of [brain.tables.agentos_relationships, brain.tables.agentos_relationship_events]) {
        const rows = await brain.all<{ counterparty_id: string }>(
          `SELECT DISTINCT counterparty_id FROM ${table} WHERE counterparty_kind = 'user'`,
        );
        expect(rows).toEqual([{ counterparty_id: 'bob' }]);
      }
    } finally {
      await brain.close();
    }
  }

  it.each(['evaluator', 'store'])('undoes a write held in the %s when a second handle forgets the user', async (where) => {
    const store = new InMemoryRelationshipStore();
    const { handle: eraser, file } = learningAgent(store);
    const apiKey = nextKey();
    script('openai', apiKey, { whole: true, replies: spareReplies() });
    let entered!: () => void;
    let resume!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const released = new Promise<void>((resolve) => { resume = resolve; });
    const writer = gmi({
      provider: 'openai', model: 'stub-model', apiKey, fallbackProviders: [],
      learning: { agentKey: 'guide', namespace: 'class' },
      memory: { store: { path: file }, embedding: { provider: 'openai' } },
      relationship: {
        profile: 'friendly', store, writeMode: 'sync',
        evaluator: async () => {
          entered();
          await released;
          return { reasonCode: 'thanks', deltas: { trust: 5 } };
        },
      },
    });
    closables.push(writer);
    if (where === 'store') {
      const apply = store.applyTransition.bind(store);
      vi.spyOn(store, 'applyTransition').mockImplementationOnce(async (input) => {
        entered();
        await released;
        return apply(input);
      });
    }
    const pending = where === 'store'
      ? writer.recordRelationshipEvent!('alice', {
          source: 'operator', reasonCode: 'late', deltas: { trust: 5 },
        })
      : writer.session('first', { userId: 'alice' }).send('Thank you so much!');
    await started;
    try {
      const report = await eraser.learning!.forgetUser!('alice');
      expect(report.stores).toContainEqual(expect.objectContaining({ store: 'relationship store', reached: true }));
    } finally {
      resume();
    }
    if (where === 'store') await expect(pending).rejects.toThrow(/suppressed/i);
    else await pending;
    await writer.close();
    expect(await store.listHeldUserIds('guide')).toEqual([]);
  });

  it('clears the avatar scores before an erase and keeps them clear when it fails', async () => {
    const store = new InMemoryRelationshipStore();
    const { handle } = learningAgent(store);
    await handle.recordRelationshipEvent!('alice', { source: 'operator', reasonCode: 'seed', deltas: { trust: 10 } });
    expect(handle.getAvatarBindings('alice').trust).toBeGreaterThan(0);
    let during: number | undefined;
    vi.spyOn(store, 'eraseUser').mockImplementationOnce(async () => {
      during = handle.getAvatarBindings('alice').trust;
      throw new Error('erase unavailable');
    });
    const report = await handle.learning!.forgetUser!('alice');
    expect(report.stores).toContainEqual({ store: 'relationship store', reached: false, reason: 'erase unavailable' });
    expect(during).toBe(0);
    expect(handle.getAvatarBindings('alice').trust).toBe(0);
  });

  it('erases scores and events after close and keeps them out of later sessions', async () => {
    const { handle, file, provider } = learningAgent();
    const warm = 'Thank you so much, you are wonderful and brilliant!';
    for (const userId of ['alice', 'bob']) {
      await handle.session(`first-${userId}`, { userId }).send(warm);
    }
    await handle.close();

    const report = await handle.learning!.forgetUser!('alice');
    const entry = report.stores.find((row) => row.store === 'relationship store')!;
    expect(entry.reached && entry.deleted).toBeGreaterThan(0);
    expect(await handle.getRelationship!('alice')).toBeNull();
    expect((await handle.getRelationship!('bob'))!.axes.trust).toBeGreaterThan(50);
    await handle.close();
    await expectOnlyBob(file);

    const before = provider.seen.length;
    await handle.session('again', { userId: 'alice' }).send(warm);
    await handle.close();
    expect(provider.seen.length).toBeGreaterThan(before);
    expect(systemTextOfCall(provider.seen[before]!)).not.toContain('Relationship Context');
    await expectOnlyBob(file);
    await expect(handle.recordRelationshipEvent!('alice', {
      source: 'operator', reasonCode: 'late_event', deltas: { trust: 5 },
    })).rejects.toThrow(/suppressed/i);
  });

  it('reports a failed relationship erase and retries it on the next deletion', async () => {
    const store = new InMemoryRelationshipStore();
    const { handle } = learningAgent(store);
    await handle.recordRelationshipEvent!('alice', {
      source: 'operator', reasonCode: 'seed', deltas: { trust: 10 },
    });
    const erase = vi.spyOn(store, 'eraseUser').mockRejectedValueOnce(new Error('erase unavailable'));
    const failed = await handle.learning!.forgetUser!('alice');
    expect(failed.stores).toContainEqual({ store: 'relationship store', reached: false, reason: 'erase unavailable' });
    expect(await handle.getRelationship!('alice')).toBeNull();
    const retried = await handle.learning!.forgetUser!('alice');
    expect(retried.stores).toContainEqual({ store: 'relationship store', reached: true, deleted: 2 });
    expect(erase).toHaveBeenCalledTimes(2);
  });

  it('reports the relationship store exactly once with or without a soul', async () => {
    const { handle } = learningAgent();
    const apiKey = nextKey();
    script('openai', apiKey, { whole: true, replies: spareReplies() });
    const souled = await souledAgent({
      provider: 'openai', model: 'stub-model', apiKey, fallbackProviders: [],
      soul: makeSoulDir(), retention: { traces: 'until-deletion' }, tombstoneKey: nextKey(),
      runtime: 'gmi', learning: true, relationship: 'friendly',
    });
    closables.push(souled);
    for (const current of [souled, handle]) {
      const report = await current.learning!.forgetUser!('alice');
      expect(report.stores.filter((row) => row.store === 'relationship store')).toHaveLength(1);
    }
  });

  it('erases user rows across primary + sibling Brains while keeping peer-agent rows, handles external store failure, replays on backup restore, and sweeps orphaned events', async () => {
    const apiKey = nextKey();
    script('openai', apiKey, { whole: true, replies: spareReplies(30) });
    const soul = makeSoulDir();
    const outsideCopy = tempFile('forgotten-copy.sqlite');

    const a = await souledAgent({
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      soul,
      retention: { traces: { days: 7 } },
      tombstoneKey: 'k-gdpr-key',
      tombstoneCopy: { path: outsideCopy },
      relationship: { profile: 'friendly', writeMode: 'sync' },
    });
    closables.push(a);

    // Record user relationship + peer-agent relationship sharing identical ID 'alice'
    await a.recordRelationshipEvent!('alice', {
      source: 'operator',
      reasonCode: 'user_seed',
      deltas: { trust: 20, affection: 15 },
    });
    await a.recordAgentRelationshipEvent!('alice', {
      source: 'system',
      reasonCode: 'peer_seed',
      deltas: { trust: 30 },
    });

    // Seed a sibling Brain on the same SQLite adapter holding a row for user 'alice'
    const ownBrain = brainOf(a.memory!);
    await ownBrain.run(
      `INSERT INTO ${ownBrain.tables.agentos_relationships}
        (brain_id, agent_id, counterparty_kind, counterparty_id, trust, respect, affection, tension, version, last_source, last_reason_code, created_at, updated_at)
       VALUES ('sibling-brain', 'other-agent', 'user', 'alice', 70, 60, 65, 5, 1, 'operator', 'sib_seed', ?, ?)`,
      [Date.now(), Date.now()],
    );

    // Take a backup of memory.sqlite containing ONLY relationship rows (zero conversation traces!) before erasure
    const memorySqlitePath = path.join(soul, 'memory', '.store', 'memory.sqlite');
    await ownBrain.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const backupPath = tempFile('pre-forget-backup.sqlite');
    fs.copyFileSync(memorySqlitePath, backupPath);

    // Forget user 'alice'
    const report = await a.forgetUser!('alice');
    expect(report.complete).toBe(true);
    expect(leavesSubjectRows(report)).toBe(false);
    expect(JSON.stringify(report)).not.toContain('alice');
    expect(report.stores.some((e) => e.store === 'relationship store' && e.reached && e.deleted > 0)).toBe(true);

    // User rows gone in primary AND sibling Brain; peer-agent row untouched
    expect(await a.getRelationship!('alice')).toBeNull();
    expect(a.getAvatarBindings('alice').trust).toBe(0);
    expect((await a.getAgentRelationship!('alice'))?.axes.trust).toBe(80);
    const sibLeft = await ownBrain.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM ${ownBrain.tables.agentos_relationships} WHERE brain_id = 'sibling-brain' AND counterparty_id = 'alice'`,
    );
    expect(Number(sibLeft?.n ?? 0)).toBe(0);

    // Late write after forget is refused (anti-resurrection)
    await expect(
      a.recordRelationshipEvent!('alice', { source: 'operator', reasonCode: 'resurrect', deltas: { trust: 5 } }),
    ).rejects.toThrow(/suppressed/i);

    // Seed an old orphaned event for 'bob' (no memory_scopes row) and verify sweepRetention prunes it
    const tenDaysAgo = Date.now() - 10 * 86_400_000;
    await a.recordRelationshipEvent!('bob', {
      source: 'operator',
      reasonCode: 'old_event',
      deltas: { trust: 5 },
      nowMs: tenDaysAgo,
    });
    expect(await a.getRelationshipHistory!('bob')).toHaveLength(1);
    await a.sweepRetention!();
    expect(await a.getRelationshipHistory!('bob')).toHaveLength(0);

    await a.close();

    // Restore pre-forget backup (containing ONLY relationship rows for 'alice') and reopen -> tombstone replay deletes them
    fs.copyFileSync(backupPath, memorySqlitePath);
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(memorySqlitePath + suffix)) fs.unlinkSync(memorySqlitePath + suffix);
    }
    const reopened = await souledAgent({
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      soul,
      retention: { traces: { days: 7 } },
      tombstoneKey: 'k-gdpr-key',
      tombstoneCopy: { path: outsideCopy },
      relationship: { profile: 'friendly', writeMode: 'sync' },
    });
    closables.push(reopened);

    const reopenedBrain = brainOf(reopened.memory!);
    const afterRestoreCount = await reopenedBrain.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM ${reopenedBrain.tables.agentos_relationships} WHERE counterparty_kind = 'user' AND counterparty_id = 'alice'`,
    );
    expect(Number(afterRestoreCount?.n ?? 0)).toBe(0);
    expect((await reopened.getAgentRelationship!('alice'))?.axes.trust).toBe(80);
  });

  it('marks report.complete=false and leavesSubjectRows=true when custom external relationship store eraseUser throws', async () => {
    const apiKey = nextKey();
    script('openai', apiKey, { whole: true, replies: spareReplies() });
    const soul = makeSoulDir();

    const backing = new InMemoryRelationshipStore();
    const failingStore: IRelationshipStore = {
      persistence: 'sql',
      dialect: 'sqlite',
      getSnapshot: backing.getSnapshot.bind(backing),
      applyTransition: backing.applyTransition.bind(backing),
      listEvents: backing.listEvents.bind(backing),
      getEvent: backing.getEvent.bind(backing),
      sumDeltasSince: backing.sumDeltasSince.bind(backing),
      sumDeltasAfterCursor: backing.sumDeltasAfterCursor.bind(backing),
      resetPair: backing.resetPair.bind(backing),
      exportUser: async () => {
        throw new Error('external export unavailable');
      },
      eraseUser: async () => {
        throw new Error('external erase failed');
      },
      pruneExpiredEvents: backing.pruneExpiredEvents.bind(backing),
      listHeldUserIds: backing.listHeldUserIds.bind(backing),
    };

    const a = await souledAgent({
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      soul,
      retention: { traces: 'until-deletion' },
      tombstoneKey: 'k-ext-fail',
      relationship: { profile: 'friendly', store: failingStore, writeMode: 'sync' },
    });
    closables.push(a);

    await a.recordRelationshipEvent!('alice', {
      source: 'operator',
      reasonCode: 'seed',
      deltas: { trust: 10 },
    });

    // Export unread reporting without throwing
    const exp = await a.exportUserMemory!('alice');
    expect(exp.unread.some((u) => u.store === 'relationship store')).toBe(true);
    expect(exp.held.relationship).toBeUndefined();

    // Forget failure reporting
    const report = await a.forgetUser!('alice');
    expect(report.complete).toBe(false);
    expect(leavesSubjectRows(report)).toBe(true);
    expect(report.stores.some((e) => e.store === 'relationship store' && !e.reached)).toBe(true);
  });

  it('exports ID-free held.relationship for professional/friendly presets and supports cold DSAR read when disabled', async () => {
    const apiKey = nextKey();
    script('openai', apiKey, { whole: true, replies: spareReplies() });
    const soul = makeSoulDir();

    const aProf = await souledAgent({
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      soul,
      retention: { traces: 'until-deletion' },
      tombstoneKey: 'k-dsar',
      relationship: 'professional',
    });
    await aProf.recordRelationshipEvent!('alice-secret-id', {
      source: 'operator',
      reasonCode: 'verified_account',
      deltas: { trust: 15 },
    });

    const profExport = await aProf.exportUserMemory!('alice-secret-id');
    expect(profExport.profiling.relationship).toBe('on');
    expect(profExport.held.relationship).toBeDefined();
    expect(profExport.held.relationship?.origin).toBe('inferred');
    expect(profExport.held.relationship?.profile).toBe('professional');
    expect(profExport.held.relationship?.axes.affection).toBeNull();
    expect(profExport.held.relationship?.disabledAxes).toEqual(['affection']);
    expect(profExport.held.relationship?.events).toHaveLength(1);
    expect(JSON.stringify(profExport)).not.toContain('alice-secret-id');
    await aProf.close();

    // Reopen same soul with relationship OFF -> cold DSAR read STILL exports held.relationship (without profile)
    const aOff = await souledAgent({
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      soul,
      retention: { traces: 'until-deletion' },
      tombstoneKey: 'k-dsar',
      relationship: false,
    });
    closables.push(aOff);
    const coldExport = await aOff.exportUserMemory!('alice-secret-id');
    expect(coldExport.profiling.relationship).toBe('off');
    expect(coldExport.held.relationship).toBeDefined();
    expect(coldExport.held.relationship?.profile).toBeUndefined();
    expect(coldExport.held.relationship?.axes.trust).toBe(65);
    expect(coldExport.held.relationship?.axes.affection).toBeNull();
    expect(coldExport.held.relationship?.disabledAxes).toEqual(['affection']);
  });

  it('suppresses all relationship turns and direct handles under MemoryPolicy minor / profiling:off / longTerm:off on BOTH legacy and gmi runtimes', async () => {
    const policies: Array<{ label: string; policy: NonNullable<SouledAgentOptions['memoryPolicy']> }> = [
      { label: 'minor', policy: () => ({ longTerm: 'compiled', minor: true }) },
      { label: 'profiling-off', policy: () => ({ longTerm: 'compiled', profiling: 'off' }) },
      { label: 'longTerm-off', policy: () => ({ longTerm: 'off' }) },
    ];

    for (const runtime of ['gmi', 'legacy'] as const) {
      for (const { label, policy } of policies) {
        const apiKey = nextKey();
        const s = script('openai', apiKey, { whole: true, replies: spareReplies() });
        const soul = makeSoulDir();

        const a: SouledAgent = await souledAgent({
          runtime,
          provider: 'openai',
          model: 'stub-model',
          apiKey,
          fallbackProviders: [],
          soul,
          retention: { traces: { days: 30 } },
          tombstoneKey: `k-policy-${runtime}-${label}`,
          memoryPolicy: policy,
          relationship: { profile: 'friendly', writeMode: 'sync' },
        });
        closables.push(a);

        await a.session(`s-${label}`, { userId: 'u-gated' }).send('Thank you so much, you are wonderful!');
        expect(systemTextOfCall(s.seen[0]!)).not.toContain('## Relationship Context');
        expect(await a.getRelationship!('u-gated')).toBeNull();
        expect(await a.getRelationshipHistory!('u-gated')).toEqual([]);
        expect(a.getAvatarBindings('u-gated').trust).toBe(0);
        await expect(
          a.recordRelationshipEvent!('u-gated', { source: 'operator', reasonCode: 'blocked', deltas: { trust: 5 } }),
        ).rejects.toThrow(/suppressed/i);

        const exp = await a.exportUserMemory!('u-gated');
        expect(exp.profiling.relationship).toBe('off');
        expect(exp.held.relationship).toBeUndefined();
      }
    }
  });
});

describe('Content-safe logging verification', () => {
  it('never leaks user text, user IDs, or error message markers across stdout, stderr, or pino', async () => {
    const marker = 'secret-rel-sentinel-9914';
    await markerCapture(marker, async () => {
      const store = new InMemoryRelationshipStore();
      const engine = new RelationshipEngine({
        brainId: 'b-log',
        agentId: 'a-log',
        config: {
          profile: 'companion',
          writeMode: 'sync',
          onCrisisSignal: ({ text }) => {
            if (text.includes('CRISIS')) throw new Error(`hook failed on ${marker}`);
            return { active: false };
          },
          onDisclosureDue: () => {
            throw new Error(`disclosure failed on ${marker}`);
          },
        },
        store,
      });

      // Normal warm turn + milestone + hook failure + crisis bypass
      const prep1 = await engine.prepareTurn({
        counterpartyId: marker,
        userText: `Thank you so much ${marker}, you are wonderful and brilliant!`,
        sessionId: `s-${marker}`,
        nowMs: 1_700_000_000_000,
      });
      await engine.observeTurn({
        counterpartyId: marker,
        userText: `Thank you so much ${marker}, you are wonderful and brilliant!`,
        assistantText: 'Glad to help.',
        prep: prep1,
        nowMs: 1_700_000_000_000,
      });
      await engine.recordRelationshipEvent(marker, {
        source: 'operator',
        reasonCode: 'milestone_add',
        deltas: { trust: 5 },
        addMilestones: [{ id: 'm1', label: `Milestone ${marker}` }],
        nowMs: 1_700_000_001_000,
      });
      // Crisis bypass path with throwing hook carrying marker in error text
      await engine.prepareTurn({
        counterpartyId: marker,
        userText: `CRISIS ${marker}`,
        sessionId: `s2-${marker}`,
        nowMs: 1_700_000_002_000,
      });
    });
  });
});

describe('Round-2 lifecycle, guard, export drain, and startup failure hardening', () => {
  it('keeps close() session teardown synchronous when relationship is off, ignores stale unpulled pre-close streams, and keeps post-close observation working', async () => {
    const apiKey = nextKey();
    script('openai', apiKey, { whole: true, replies: spareReplies() });

    // Relationship disabled: close() clears session maps synchronously before returning
    const disabled = agent({
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      relationship: false,
    });
    closables.push(disabled);
    disabled.session('shared-id', { userId: 'u1' });
    const closePromise = disabled.close();
    expect(() => disabled.session('shared-id', { userId: 'u2' })).not.toThrow();
    await closePromise;

    // Relationship enabled: unpulled pre-close stream does not prepare or leak pending work;
    // fresh sessions opened after close() still observe send() and stream() turns.
    const seenCrisisUsers: string[] = [];
    const enabled = agent({
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      relationship: {
        profile: 'friendly',
        writeMode: 'sync',
        onCrisisSignal: ({ counterpartyId }) => {
          seenCrisisUsers.push(counterpartyId);
          return { active: false };
        },
      },
    });
    closables.push(enabled);

    const unpulledBeforeClose = enabled
      .session('s-stale', { userId: 'u-stale' })
      .stream('Thank you so much, wonderful!');
    await enabled.close();

    // Pulling the pre-close stream after close() must not run prepareTurn or record state
    for await (const _ of unpulledBeforeClose.fullStream) {
      // drain
    }
    await unpulledBeforeClose.text;
    expect(seenCrisisUsers).not.toContain('u-stale');
    expect(await enabled.getRelationship!('u-stale')).toBeNull();
    await enabled.close();

    // Post-close send() and stream() still record relationship updates
    await enabled
      .session('s-post-send', { userId: 'u-post-send' })
      .send('Thank you so much, you are brilliant and wonderful!');
    expect((await enabled.getRelationship!('u-post-send'))?.axes.trust).toBeGreaterThan(50);

    const postStream = enabled
      .session('s-post-stream', { userId: 'u-post-stream' })
      .stream('Thank you so much, you are brilliant and wonderful!');
    for await (const _ of postStream.fullStream) {
      // drain
    }
    await postStream.text;
    expect((await enabled.getRelationship!('u-post-stream'))?.axes.trust).toBeGreaterThan(50);
  });

  it('passes guard-rewritten input to startup relationship hooks and settles stream results cleanly when relationship clock throws', async () => {
    const apiKey = nextKey();
    const s = script('openai', apiKey, { whole: true, replies: spareReplies() });

    const seenCrisisTexts: string[] = [];
    const sanitizer: IGuardrailService = {
      id: 'san-rel',
      config: { canSanitize: true },
      evaluateInput: async () => ({
        action: GuardrailAction.SANITIZE,
        modifiedText: 'sanitized safe message',
      }),
    };

    const guards = {
      services: [sanitizer],
      context: { userId: 'u-guard', sessionId: 's-guard' },
      stages: ['input'] as const,
    };
    const guarded = agent({
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      relationship: {
        profile: 'friendly',
        writeMode: 'sync',
        onCrisisSignal: ({ text }) => {
          seenCrisisTexts.push(text);
          return { active: false };
        },
      },
    });
    closables.push(guarded);

    const guardedStream = guarded
      .session('s-guard', { userId: 'u-guard' })
      .stream('RAW_UNGUARDED_SECRET', { guards });
    for await (const _ of guardedStream.fullStream) {
      // drain
    }
    await guardedStream.text;

    await guarded
      .session('s-guard-send', { userId: 'u-guard' })
      .send('RAW_UNGUARDED_SECRET', { guards });
    expect(seenCrisisTexts).toEqual(['sanitized safe message', 'sanitized safe message']);

    // Startup preparation rejection (throwing clock with retryable-looking 503 message) settles
    // stream promises with an error part and never triggers provider fallback
    const clkKey = nextKey();
    const clkScript = script('openai', clkKey, { whole: true, replies: spareReplies() });
    let fallbackCalls = 0;
    const brokenClock = agent({
      provider: 'openai',
      model: 'stub-model',
      apiKey: clkKey,
      fallbackProviders: [{ provider: 'openai', model: 'fallback-model' }],
      onFallback: () => {
        fallbackCalls += 1;
      },
      relationship: {
        profile: 'friendly',
        nowMs: () => {
          throw new Error('503 relationship clock unavailable');
        },
      },
    });
    closables.push(brokenClock);

    const errStream = brokenClock.session('s-clk', { userId: 'u-clk' }).stream('Hello');
    const parts: StreamPart[] = [];
    for await (const part of errStream.fullStream) {
      parts.push(part);
    }
    expect(parts.some((p) => p.type === 'error' && p.error.message.includes('clock unavailable'))).toBe(true);
    expect(await errStream.finishReason).toBe('error');
    expect(await errStream.text).toBe('');
    expect((await errStream.usage).totalTokens).toBe(0);
    expect(fallbackCalls).toBe(0);
    expect(clkScript.seen).toHaveLength(0);
    expect(s.seen.length).toBeGreaterThanOrEqual(2);
  });

  it('drains pending tracked-async relationship writes before exportUserMemory reads relationship state', async () => {
    const apiKey = nextKey();
    script('openai', apiKey, { whole: true, replies: spareReplies() });
    const soul = makeSoulDir();

    const backing = new InMemoryRelationshipStore();
    const delayedStore: IRelationshipStore = {
      persistence: 'memory',
      dialect: 'memory',
      getSnapshot: backing.getSnapshot.bind(backing),
      applyTransition: async (params) => {
        await new Promise((r) => setTimeout(r, 30));
        return backing.applyTransition(params);
      },
      listEvents: backing.listEvents.bind(backing),
      getEvent: backing.getEvent.bind(backing),
      sumDeltasSince: backing.sumDeltasSince.bind(backing),
      sumDeltasAfterCursor: backing.sumDeltasAfterCursor.bind(backing),
      resetPair: backing.resetPair.bind(backing),
      eraseUser: backing.eraseUser.bind(backing),
      exportUser: backing.exportUser.bind(backing),
      pruneExpiredEvents: backing.pruneExpiredEvents.bind(backing),
      listHeldUserIds: backing.listHeldUserIds.bind(backing),
    };

    const a = await souledAgent({
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      soul,
      retention: { traces: 'until-deletion' },
      tombstoneKey: 'k-export-drain',
      relationship: { profile: 'friendly', writeMode: 'tracked-async', store: delayedStore },
    });
    closables.push(a);

    await a
      .session('s-exp-drain', { userId: 'u-exp-drain' })
      .send('Thank you so much, you are amazing, brilliant, and wonderful!');
    const exported = await a.exportUserMemory!('u-exp-drain');
    expect(exported.held.relationship).toBeDefined();
    expect(exported.held.relationship!.axes.trust).toBeGreaterThan(50);
  });
});

describe('Round-3 lifecycle, empty prompt, abort, export timeout, and bridge scoping hardening', () => {
  it('does not hang close() when a post-close session opens and abandons a stream during drain', async () => {
    const apiKey = nextKey();
    script('openai', apiKey, { whole: true, replies: spareReplies() });

    const backing = new InMemoryRelationshipStore();
    let releasePreWrite!: () => void;
    let markPreWriteStarted!: () => void;
    const preWriteStarted = new Promise<void>((r) => {
      markPreWriteStarted = r;
    });
    const preWriteGate = new Promise<void>((r) => {
      releasePreWrite = r;
    });

    const slowStore: IRelationshipStore = {
      persistence: 'memory',
      dialect: 'memory',
      getSnapshot: backing.getSnapshot.bind(backing),
      applyTransition: async (params) => {
        if (params.counterpartyId === 'u-pre') {
          markPreWriteStarted();
          await preWriteGate;
        }
        return backing.applyTransition(params);
      },
      listEvents: backing.listEvents.bind(backing),
      getEvent: backing.getEvent.bind(backing),
      sumDeltasSince: backing.sumDeltasSince.bind(backing),
      sumDeltasAfterCursor: backing.sumDeltasAfterCursor.bind(backing),
      resetPair: backing.resetPair.bind(backing),
      eraseUser: backing.eraseUser.bind(backing),
      exportUser: backing.exportUser.bind(backing),
      pruneExpiredEvents: backing.pruneExpiredEvents.bind(backing),
      listHeldUserIds: backing.listHeldUserIds.bind(backing),
    };

    const a = agent({
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      relationship: { profile: 'friendly', writeMode: 'tracked-async', store: slowStore },
    });
    closables.push(a);

    try {
      await a
        .session('s-pre', { userId: 'u-pre' })
        .send('Thank you so much, you are wonderful and brilliant!');
      await preWriteStarted;

      const closing = a.close();
      // Start a post-close stream and pull once so its external finisher is registered, then abandon it
      const postAbandoned = a.session('s-post-abandoned', { userId: 'u-post' }).stream('Hello');
      const postIter = postAbandoned.fullStream[Symbol.asyncIterator]();
      await postIter.next();

      releasePreWrite();
      // close() must settle promptly without waiting on the post-close abandoned stream
      await closing;
      expect((await backing.getSnapshot('default', 'default', 'user', 'u-pre'))?.axes.trust).toBeGreaterThan(50);
    } finally {
      releasePreWrite?.();
    }
  });

  it('passes empty prompt text rather than historical user text on send("") and aborts promptly while onDisclosureDue is suspended', async () => {
    const apiKey = nextKey();
    script('openai', apiKey, { whole: true, replies: spareReplies() });

    const seenCrisisTexts: string[] = [];
    const emptyPromptAgent = agent({
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      relationship: {
        profile: 'friendly',
        writeMode: 'sync',
        onCrisisSignal: ({ text }) => {
          seenCrisisTexts.push(text);
          return { active: false };
        },
      },
    });
    closables.push(emptyPromptAgent);

    const sess = emptyPromptAgent.session('s-reseed-empty', { userId: 'u-empty' });
    sess.reseed([{ role: 'user', content: 'HISTORICAL_TRAILING_USER_MESSAGE' }]);
    await sess.send('');
    expect(seenCrisisTexts).toEqual(['']);

    // Aborting send() while onDisclosureDue is suspended rejects immediately without starting onCrisisSignal
    let releaseDisclosure!: () => void;
    let markDisclosureEntered!: () => void;
    const disclosureEntered = new Promise<void>((r) => {
      markDisclosureEntered = r;
    });
    let crisisCalledAfterAbort = false;
    const abortAgent = agent({
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      relationship: {
        profile: 'companion',
        writeMode: 'sync',
        onDisclosureDue: () => {
          markDisclosureEntered();
          return new Promise<void>((r) => {
            releaseDisclosure = r;
          });
        },
        onCrisisSignal: () => {
          crisisCalledAfterAbort = true;
          return { active: false };
        },
      },
    });
    closables.push(abortAgent);

    const ac = new AbortController();
    const pendingSend = abortAgent
      .session('s-abort-disc', { userId: 'u-abort-disc' })
      .send('Hello there', { abortSignal: ac.signal });
    await disclosureEntered;
    ac.abort(new Error('caller cancelled during disclosure'));
    await expect(pendingSend).rejects.toThrow(/caller cancelled during disclosure/i);

    releaseDisclosure();
    await Promise.resolve();
    await Promise.resolve();
    expect(crisisCalledAfterAbort).toBe(false);
  });

  it('bounds exportUserMemory relationship drain with pendingWritesTimeoutMs and reports relationship store in unread on timeout', async () => {
    const apiKey = nextKey();
    script('openai', apiKey, { whole: true, replies: spareReplies() });
    const soul = makeSoulDir();

    const backing = new InMemoryRelationshipStore();
    let releaseWrite!: () => void;
    let markWriteEntered!: () => void;
    const writeEntered = new Promise<void>((r) => {
      markWriteEntered = r;
    });
    const writeBlocked = new Promise<void>((r) => {
      releaseWrite = r;
    });

    const stalledStore: IRelationshipStore = {
      persistence: 'memory',
      dialect: 'memory',
      getSnapshot: backing.getSnapshot.bind(backing),
      applyTransition: async (params) => {
        markWriteEntered();
        await writeBlocked;
        return backing.applyTransition(params);
      },
      listEvents: backing.listEvents.bind(backing),
      getEvent: backing.getEvent.bind(backing),
      sumDeltasSince: backing.sumDeltasSince.bind(backing),
      sumDeltasAfterCursor: backing.sumDeltasAfterCursor.bind(backing),
      resetPair: backing.resetPair.bind(backing),
      eraseUser: backing.eraseUser.bind(backing),
      exportUser: backing.exportUser.bind(backing),
      pruneExpiredEvents: backing.pruneExpiredEvents.bind(backing),
      listHeldUserIds: backing.listHeldUserIds.bind(backing),
    };

    const a = await souledAgent({
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      soul,
      retention: { traces: 'until-deletion' },
      tombstoneKey: 'k-export-timeout',
      pendingWritesTimeoutMs: 50,
      relationship: { profile: 'friendly', writeMode: 'tracked-async', store: stalledStore },
    });
    closables.push(a);

    try {
      await a
        .session('s-exp-stall', { userId: 'u-exp-stall' })
        .send('Thank you so much, you are amazing, brilliant, and wonderful!');
      await writeEntered;

      const exported = await a.exportUserMemory!('u-exp-stall');
      expect(exported.unread.some((u) => u.store === 'relationship store')).toBe(true);
      expect(exported.held.relationship).toBeUndefined();
    } finally {
      releaseWrite?.();
    }
  });

  it('scopes CognitiveMemoryBridge relationship PAD offset and salience multiplier to the matching user', async () => {
    const recorded: Array<{ scopeId?: string; pad: { valence: number; arousal: number; dominance: number }; salience?: number }> = [];
    const mockMemoryManager = {
      encode: async (
        _content: string,
        pad: { valence: number; arousal: number; dominance: number },
        _mood: string,
        opts?: { scopeId?: string; relationshipSalience?: number },
      ) => {
        recorded.push({ scopeId: opts?.scopeId, pad, salience: opts?.relationshipSalience });
        return { id: 'tr-scoped' };
      },
      assembleForPrompt: async () => ({ formattedText: '', tokensUsed: 0, includedMemoryIds: [] }),
    } as unknown as ConstructorParameters<typeof CognitiveMemoryBridge>[0];

    const bridge = new CognitiveMemoryBridge(
      mockMemoryManager,
      () => GMIMood.NEUTRAL,
      () => ({ userId: 'alice', preferences: {} } as unknown as ReturnType<ConstructorParameters<typeof CognitiveMemoryBridge>[2]>),
      () => 'persona-1',
      () => 'gmi-1',
      () => undefined,
      () => false,
      () => ({
        userId: 'alice',
        padOffset: { valence: 0.2, arousal: 0.1, dominance: 0.05 },
        salienceMultiplier: 1.3,
      }),
    );

    expect(bridge.getPadState('alice').valence).toBeCloseTo(0.2, 5);
    expect(bridge.getPadState('bob')).toEqual({ valence: 0, arousal: 0, dominance: 0 });

    await bridge.encode('Alice note', {
      type: 'episodic',
      sourceType: 'user_statement',
      role: 'user',
      scopeId: 'alice',
      relationshipUserId: 'alice',
    });
    await bridge.encode('Bob feedback', {
      type: 'episodic',
      sourceType: 'user_statement',
      role: 'user',
      scopeId: 'bob',
      relationshipUserId: 'bob',
    });

    expect(recorded).toHaveLength(2);
    expect(recorded[0]!.pad.valence).toBeCloseTo(0.2, 5);
    expect(recorded[0]!.salience).toBe(1.3);
    expect(recorded[1]!.pad).toEqual({ valence: 0, arousal: 0, dominance: 0 });
    expect(recorded[1]!.salience).toBeUndefined();
  });

  it('returns the committed reply when observeTurn clock fails on both legacy and gmi, and scopes session disclosure cleanup to openings and agent.close()', async () => {
    for (const runtime of ['legacy', 'gmi'] as const) {
      const apiKey = nextKey();
      script('openai', apiKey, { whole: true, replies: spareReplies() });
      let clockCalls = 0;
      const errors: Error[] = [];
      const a = agent({
        runtime,
        provider: 'openai',
        model: 'stub-model',
        apiKey,
        fallbackProviders: [],
        relationship: {
          profile: 'friendly',
          writeMode: 'sync',
          nowMs: () => {
            clockCalls += 1;
            if (clockCalls > 1) {
              throw new Error('post-commit clock fault');
            }
            return 1_700_000_000_000;
          },
          onError: (err) => errors.push(err),
        },
      });
      closables.push(a);

      const res = await a.session(`s-obs-err-${runtime}`, { userId: 'u-obs-err' }).send('Thank you so much!');
      expect(res.text).toBe('Response 0.');
      expect(errors.some((e) => e.message.includes('post-commit clock fault'))).toBe(true);
    }

    // Stale session.close() does not clear a reopened session's disclosure cadence, while agent.close() clears open sessions
    const apiKey = nextKey();
    script('openai', apiKey, { whole: true, replies: spareReplies() });
    const disclosures: Array<{ user: string; reason: string }> = [];
    const a = agent({
      runtime: 'legacy',
      provider: 'openai',
      model: 'stub-model',
      apiKey,
      fallbackProviders: [],
      relationship: {
        profile: 'companion',
        writeMode: 'sync',
        nowMs: () => 1_700_000_000_000,
        onDisclosureDue: ({ counterpartyId, reason }) => {
          disclosures.push({ user: counterpartyId, reason });
        },
      },
    });
    closables.push(a);

    const aliceOld = a.session('shared-chat', { userId: 'alice' });
    await aliceOld.send('Hi');
    await aliceOld.close();

    const bobSession = a.session('shared-chat', { userId: 'bob' });
    // Stale send on Alice's closed handle before Bob's first turn must NOT consume Bob's session_start disclosure
    await aliceOld.send('Late Alice message');
    await bobSession.send('Hi');
    // Stale close from Alice's old handle must NOT reset Bob's active opening disclosure cadence
    await aliceOld.close();
    await bobSession.send('Still Bob');
    expect(disclosures).toEqual([
      { user: 'alice', reason: 'session_start' },
      { user: 'bob', reason: 'session_start' },
    ]);

    // agent.close() resets open sessions' disclosure cadence so reopening the same ID fires session_start
    await a.close();
    const carolSession = a.session('shared-chat', { userId: 'carol' });
    await carolSession.send('Hello Carol');
    expect(disclosures).toEqual([
      { user: 'alice', reason: 'session_start' },
      { user: 'bob', reason: 'session_start' },
      { user: 'carol', reason: 'session_start' },
    ]);
  });
});
