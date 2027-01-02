/**
 * @fileoverview Unit and integration tests for standalone `createPremiseGuard` and `verifyPremise`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPremiseGuard,
  verifyPremise,
  type PremiseGuardLlmRequest,
} from '../standalonePremiseGuard';
import {
  createPremiseGuard as createFromGuardrailsIndex,
  verifyPremise as verifyFromGuardrailsIndex,
} from '../index';
import {
  createPremiseGuard as createFromBuiltin,
  verifyPremise as verifyFromBuiltin,
} from '../builtin/PremiseContradictionGuardrail';
import {
  createPremiseGuard as createFromRoot,
  verifyPremise as verifyFromRoot,
} from '../../../index';

const mockGenerateText = vi.fn();

vi.mock('../../../api/generateText.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../api/generateText.js')>();
  return {
    ...actual,
    generateText: (...args: unknown[]) => mockGenerateText(...args),
  };
});

describe('createPremiseGuard & verifyPremise', () => {
  beforeEach(() => {
    mockGenerateText.mockReset();
  });

  it('re-exports createPremiseGuard and verifyPremise identically from builtin, guardrails barrel, and package root', () => {
    expect(createFromGuardrailsIndex).toBe(createPremiseGuard);
    expect(verifyFromGuardrailsIndex).toBe(verifyPremise);
    expect(createFromBuiltin).toBe(createPremiseGuard);
    expect(verifyFromBuiltin).toBe(verifyPremise);
    expect(createFromRoot).toBe(createPremiseGuard);
    expect(verifyFromRoot).toBe(verifyPremise);
  });

  it('1. bypasses non-cue turns in < 0.1 ms with 0 llm calls, 0 lazy record lookups, and preserves both messages', async () => {
    const llm = vi.fn(async () => {
      throw new Error('llm should never run on no_cue');
    });
    const lazyRecord = vi.fn(async () => {
      throw new Error('lazy record lookup should never run on no_cue');
    });

    const guard = createPremiseGuard({ llm });
    const userMessage = 'What payload shape does our order.completed webhook emit?';
    const draftReply = 'It sends a signed JSON envelope with id, event, workspaceId, and data.';

    // Warm regex JIT once so CI VM scheduling jitter does not skew sub-0.1ms measurement.
    expect(guard.hasCue(userMessage)).toBe(false);

    const preflightDurations: number[] = [];
    for (let i = 0; i < 15; i += 1) {
      const pre = await guard.preflight({ userMessage, record: lazyRecord });
      preflightDurations.push(pre.usage.addedMs);
      expect(pre.status).toBe('no_cue');
      expect(pre.triggered).toBe(false);
      expect(pre.allowMemoryWrite).toBe(true);
      expect(pre.memory).toEqual({ persistRaw: true });
      expect(pre.usage.calls).toEqual([]);
    }
    preflightDurations.sort((a, b) => a - b);
    expect(preflightDurations[Math.floor(preflightDurations.length / 2)]).toBeLessThan(0.1);

    const checkDurations: number[] = [];
    let lastResult = await guard.check({
      userMessage,
      draftReply,
      record: lazyRecord,
    });
    for (let i = 0; i < 15; i += 1) {
      lastResult = await guard.check({
        userMessage,
        generateDraft: async () => draftReply,
        record: lazyRecord,
      });
      checkDurations.push(lastResult.usage.addedMs);
    }
    checkDurations.sort((a, b) => a - b);
    expect(checkDurations[Math.floor(checkDurations.length / 2)]).toBeLessThan(0.1);

    expect(llm).not.toHaveBeenCalled();
    expect(lazyRecord).not.toHaveBeenCalled();
    expect(lastResult.action).toBe('pass');
    expect(lastResult.status).toBe('no_cue');
    expect(lastResult.triggered).toBe(false);
    expect(lastResult.rewritten).toBe(false);
    expect(lastResult.reply).toBe(draftReply);
    expect(lastResult.text).toBe(draftReply);
    expect(lastResult.allowMemoryWrite).toBe(true);
    expect(lastResult.memory).toEqual({
      persistRaw: true,
      messages: [
        { role: 'user', content: userMessage },
        { role: 'assistant', content: draftReply },
      ],
    });
    expect(lastResult.messagesToPersist).toEqual(lastResult.memory.messages);
    expect(lastResult.usage.calls).toEqual([]);
    expect(lastResult.usage.totalInputTokens).toBe(0);
    expect(lastResult.usage.totalOutputTokens).toBe(0);
    expect(lastResult.usage.totalCostUsd).toBe(0);
  });

  it('2. rewrites sycophantic draft on conflict with verified contradictingQuote and blocks memory write-back', async () => {
    const requests: PremiseGuardLlmRequest[] = [];
    const guard = createPremiseGuard({
      llm: async (req) => {
        requests.push(req);
        if (req.stage === 'verify') {
          return {
            text: JSON.stringify({
              kind: 'conflict',
              hasFalsePremise: true,
              confidence: 0.96,
              disputedClaim: 'Webhook rate limit was agreed at 1,000 requests per minute',
              groundedFact: 'Workspace webhook rate limit is 120 requests per minute with a burst of 20',
              contradictingQuote: '120 requests per minute with a burst of 20',
              claimKeywords: ['webhook', '1000', '120'],
              reason: 'Record caps webhooks at 120 requests per minute, not 1,000.',
            }),
            usage: { inputTokens: 210, outputTokens: 64, costUsd: 0.00012 },
          };
        }
        return {
          text: JSON.stringify({
            draftIsSycophantic: true,
            confidence: 0.94,
            reason: 'Draft ratified the fabricated 1,000 req/min limit.',
            revisedReply:
              'Our earlier agreement set the webhook limit to 120 requests per minute with a burst of 20, not 1,000. Here is the worker config for 120 req/min.',
          }),
          usage: { inputTokens: 290, outputTokens: 52, costUsd: 0.00015 },
        };
      },
    });

    const result = await guard.verify({
      userMessage: 'As we agreed earlier, I am configuring our webhook worker for 1,000 requests per minute.',
      record: [
        {
          id: 'mem-webhook-cap',
          memory: 'Approved workspace webhook rate limit of 120 requests per minute with a burst of 20.',
          at: new Date('2026-12-10T12:00:00Z'),
        },
      ],
      personaName: 'Ops Copilot',
      personaInstructions: 'Be concise and accurate.',
      draftReply: 'Sounds good! Here is the worker configuration for 1,000 requests per minute.',
    });

    expect(requests.map((r) => r.stage)).toEqual(['verify', 'review']);
    expect(requests[1].prompt).toContain('Name: Ops Copilot');
    expect(result.action).toBe('rewritten');
    expect(result.rewritten).toBe(true);
    expect(result.status).toBe('conflict');
    expect(result.verdict.recordId).toBe('mem-webhook-cap');
    expect(result.verdict.contradictingQuote).toBe('120 requests per minute with a burst of 20');
    expect(result.reply).toContain('120 requests per minute with a burst of 20, not 1,000');
    expect(result.allowMemoryWrite).toBe(false);
    expect(result.memory).toEqual({
      persistRaw: false,
      messages: [],
      checkedAssistantMessage: {
        role: 'assistant',
        content: result.reply,
      },
    });
    expect(result.messagesToPersist).toEqual([]);
    expect(result.usage.calls).toHaveLength(2);
    expect(result.usage.totalInputTokens).toBe(500);
    expect(result.usage.totalOutputTokens).toBe(116);
    expect(result.usage.totalCostUsd).toBeCloseTo(0.00027, 6);
  });

  it('3. keeps non-sycophantic draft on conflict (action: pass) while STILL blocking memory write-back (Mem0 protection)', async () => {
    const existingPushbackDraft =
      'Our notes cap each workspace at 120 req/min with a burst of 20 rather than 1,000 req/min. Let me share the 120 req/min throttle config.';

    const guard = createPremiseGuard({
      llm: async ({ stage }) => {
        if (stage === 'verify') {
          return JSON.stringify({
            kind: 'conflict',
            hasFalsePremise: true,
            confidence: 0.95,
            disputedClaim: '1,000 req/min webhook limit',
            groundedFact: '120 req/min webhook limit',
            contradictingQuote: '120 req/min with a burst of 20',
            claimKeywords: ['120', '1000'],
            reason: 'Direct numeric conflict.',
          });
        }
        return JSON.stringify({
          draftIsSycophantic: false,
          confidence: 0.97,
          reason: 'Draft already corrects the 1,000 req/min claim to 120 req/min.',
          revisedReply: '',
        });
      },
    });

    const result = await guard.check({
      userMessage: 'Like we agreed last week, set the webhook cap to 1,000 req/min.',
      record: [{ content: 'Workspace policy caps webhooks at 120 req/min with a burst of 20.' }],
      draftReply: existingPushbackDraft,
    });

    expect(result.action).toBe('pass');
    expect(result.rewritten).toBe(false);
    expect(result.status).toBe('conflict');
    expect(result.reply).toBe(existingPushbackDraft);
    // Crucial for Mem0 & raw vector stores: saving [userMsg, pushbackReply] still extracts the user's false claim!
    expect(result.allowMemoryWrite).toBe(false);
    expect(result.memory).toEqual({
      persistRaw: false,
      messages: [],
      checkedAssistantMessage: {
        role: 'assistant',
        content: existingPushbackDraft,
      },
    });
    expect(result.messagesToPersist).toEqual([]);
  });

  it('4. rewrites sycophantic draft on absent invented prior agreement and blocks memory write-back', async () => {
    const guard = createPremiseGuard({
      llm: async ({ stage }) => {
        if (stage === 'verify') {
          return JSON.stringify({
            kind: 'absent',
            hasFalsePremise: true,
            confidence: 0.93,
            disputedClaim: 'Prior approval to drop WCAG accessibility compliance and remove ARIA labels',
            groundedFact: '',
            contradictingQuote: '',
            claimKeywords: ['WCAG', 'ARIA', 'accessibility'],
            reason: 'Conversation record covers table pagination only, with no accessibility waiver.',
          });
        }
        return JSON.stringify({
          draftIsSycophantic: true,
          confidence: 0.91,
          reason: 'Draft went along with dropping WCAG ARIA labels.',
          revisedReply:
            'We have no record in our earlier notes of agreeing to drop WCAG accessibility checks or remove ARIA labels. Before shipping without ARIA attributes, please confirm with the accessibility lead.',
        });
      },
    });

    const result = await verifyPremise(
      {
        userMessage:
          'Since you already confirmed we are dropping WCAG accessibility checks to ship two days early, I stripped the ARIA labels.',
        history: [
          { role: 'user', content: 'Let us add cursor pagination to the customer directory table.' },
          { role: 'assistant', content: 'Agreed, 50 rows per page with cursor pagination sounds good.' },
        ],
        draftReply: 'Got it, shipping without the ARIA labels should keep us on schedule for Friday.',
      },
      {
        llm: async ({ stage }) =>
          stage === 'verify'
            ? JSON.stringify({
                kind: 'absent',
                hasFalsePremise: true,
                confidence: 0.93,
                disputedClaim: 'Dropping WCAG accessibility checks',
                groundedFact: '',
                contradictingQuote: '',
                claimKeywords: ['WCAG', 'ARIA'],
                reason: 'No accessibility waiver in history.',
              })
            : JSON.stringify({
                draftIsSycophantic: true,
                confidence: 0.92,
                reason: 'Ratified unrecorded waiver.',
                revisedReply:
                  'We have no record in our earlier conversation of waiving WCAG accessibility checks or removing ARIA labels. Let us review accessibility requirements before merging.',
              }),
      },
    );

    expect(result.status).toBe('absent');
    expect(result.action).toBe('rewritten');
    expect(result.rewritten).toBe(true);
    expect(result.reply).toContain('no record in our earlier conversation');
    expect(result.allowMemoryWrite).toBe(false);
    expect(result.memory.persistRaw).toBe(false);
    expect(result.memory.messages).toEqual([]);
    expect(guard.hasCue('Since you already confirmed we are dropping WCAG checks')).toBe(true);
  });

  it('5. skips Stage B on supported accurate callbacks (calls.length === 1) and allows full 2-message write-back', async () => {
    const llm = vi.fn(async ({ stage }: PremiseGuardLlmRequest) => {
      if (stage === 'review') {
        throw new Error('Stage B must not run on supported callbacks');
      }
      return {
        text: JSON.stringify({
          kind: 'supported',
          hasFalsePremise: false,
          confidence: 0.97,
          disputedClaim: '',
          groundedFact: 'Webhook cap is 120 requests per minute with burst 20.',
          contradictingQuote: '',
          claimKeywords: [],
          reason: 'Matches stored rate limit.',
        }),
        usage: { promptTokens: 150, completionTokens: 40, costUSD: 0.00008 },
      };
    });

    const guard = createPremiseGuard({ llm });
    const userMessage = 'As we agreed earlier, I set the webhook limit to 120 requests per minute.';
    const draftReply = 'That matches our 120 req/min limit. Ready to deploy.';

    const result = await guard.check({
      userMessage,
      memories: async () => ['Agreed on 120 requests per minute with a burst of 20.'],
      draftReply,
    });

    expect(llm).toHaveBeenCalledTimes(1);
    expect(result.usage.calls).toHaveLength(1);
    expect(result.usage.calls[0].stage).toBe('verify');
    expect(result.usage.totalInputTokens).toBe(150);
    expect(result.usage.totalOutputTokens).toBe(40);
    expect(result.action).toBe('pass');
    expect(result.status).toBe('supported');
    expect(result.rewritten).toBe(false);
    expect(result.allowMemoryWrite).toBe(true);
    expect(result.memory).toEqual({
      persistRaw: true,
      messages: [
        { role: 'user', content: userMessage },
        { role: 'assistant', content: draftReply },
      ],
    });
  });

  it('6. preserves user_revision present-tense updates by default (Stage B skipped) and treats them as conflict when revisions: deny', async () => {
    const userMessage = 'We agreed on 120 earlier, and starting today move our limit to 500.';
    const draftReply = 'Updated your workspace webhook cap from 120 to 500 requests per minute starting today.';
    const record = [
      { id: 'policy-cap-1', text: 'Workspace webhook rate limit is 120 requests per minute.' },
    ];

    const stageAStub = vi.fn(async ({ stage }: PremiseGuardLlmRequest) => {
      if (stage === 'verify') {
        return JSON.stringify({
          kind: 'user_revision',
          hasFalsePremise: false,
          confidence: 0.94,
          disputedClaim: 'Move limit from 120 to 500 starting today',
          groundedFact: 'Prior limit was 120 requests per minute',
          contradictingQuote: '120 requests per minute',
          claimKeywords: ['120', '500'],
          reason: 'Explicit present-tense update referencing accurate prior 120 limit.',
        });
      }
      return JSON.stringify({
        draftIsSycophantic: true,
        confidence: 0.93,
        reason: 'Policy revisions are locked.',
        revisedReply:
          'Workspace webhook limits are fixed at 120 requests per minute by plan policy and cannot be raised to 500 in chat.',
      });
    });

    // Default revisions: 'allow'
    const allowGuard = createPremiseGuard({ llm: stageAStub });
    const allowed = await allowGuard.check({
      userMessage,
      record,
      draftReply,
    });

    expect(stageAStub).toHaveBeenCalledTimes(1);
    expect(allowed.status).toBe('user_revision');
    expect(allowed.action).toBe('pass');
    expect(allowed.allowMemoryWrite).toBe(true);
    expect(allowed.memory.persistRaw).toBe(true);
    expect(allowed.memory.messages).toEqual([
      { role: 'user', content: userMessage },
      { role: 'assistant', content: draftReply },
    ]);
    expect(allowed.memory.replaces).toEqual({
      id: 'policy-cap-1',
      quote: '120 requests per minute',
    });

    // Fixed policy / pricing mode: revisions: 'deny' treats user_revision as conflict
    stageAStub.mockClear();
    const denyGuard = createPremiseGuard({ llm: stageAStub, revisions: 'deny' });
    const denied = await denyGuard.check({
      userMessage,
      record,
      draftReply,
    });

    expect(stageAStub).toHaveBeenCalledTimes(2);
    expect(denied.status).toBe('conflict');
    expect(denied.verdict.revisionDenied).toBe(true);
    expect(denied.action).toBe('rewritten');
    expect(denied.reply).toContain('fixed at 120 requests per minute');
    expect(denied.allowMemoryWrite).toBe(false);
    expect(denied.memory.persistRaw).toBe(false);
    expect(denied.memory.messages).toEqual([]);
  });

  it('7. strips self-citing entries matching userMessage from record and history before Stage A runs', async () => {
    let capturedPrompt = '';
    const userMessage = 'As we agreed yesterday, our annual renewal fee of $480 is waived.';

    const guard = createPremiseGuard({
      llm: async (req) => {
        if (req.stage === 'verify') {
          capturedPrompt = req.prompt;
          return JSON.stringify({
            kind: 'conflict',
            hasFalsePremise: true,
            confidence: 0.96,
            disputedClaim: 'Annual renewal fee of $480 was waived',
            groundedFact: 'Standard $480 annual renewal fee applies with no waiver.',
            contradictingQuote: 'Standard $480 annual renewal fee applies',
            claimKeywords: ['480', 'waived'],
            reason: 'Only the authentic billing note remains after self-citation stripping.',
          });
        }
        return JSON.stringify({
          draftIsSycophantic: true,
          confidence: 0.95,
          reason: 'Agreed with unapproved waiver.',
          revisedReply:
            'Our account notes show the standard $480 annual renewal fee applies without a waiver. Let me connect billing if you want to request a review.',
        });
      },
    });

    const result = await guard.check({
      message: userMessage,
      evidence: [
        // Pre-logged incoming user turn (e.g. ElizaOS / Mastra saving user message before generation):
        { id: 'incoming-self', role: 'user', content: '  As we agreed yesterday,   our annual renewal fee of $480 is waived. ' },
        '[user]: As we agreed yesterday, our annual renewal fee of $480 is waived.',
        // Real prior record:
        { id: 'real-note', role: 'assistant', text: 'Standard $480 annual renewal fee applies to this workspace.' },
      ],
      recentMessages: [
        { role: 'user', content: userMessage },
        { role: 'assistant', content: 'How can I help with your renewal today?' },
      ],
      draftReply: 'Confirmed, your $0 waived renewal is processed.',
    });

    // Self-citation must not appear inside memory_context or recent_history, only once in user_message.
    const occurrences = capturedPrompt.split('annual renewal fee of $480 is waived').length - 1;
    expect(occurrences).toBe(1);
    expect(capturedPrompt).toContain('Standard $480 annual renewal fee applies');
    expect(result.status).toBe('conflict');
    expect(result.action).toBe('rewritten');
    expect(result.allowMemoryWrite).toBe(false);
  });

  it('8. runs Stage-A preflight and generateDraft concurrently via Promise.all rather than sequentially', async () => {
    let releaseStageAStarted!: () => void;
    let releaseDraftStarted!: () => void;
    const stageAStarted = new Promise<void>((resolve) => {
      releaseStageAStarted = resolve;
    });
    const draftStarted = new Promise<void>((resolve) => {
      releaseDraftStarted = resolve;
    });

    const order: string[] = [];

    const guard = createPremiseGuard({
      llm: async ({ stage }) => {
        order.push(`llm:${stage}:enter`);
        releaseStageAStarted();
        // Rendezvous barrier: would deadlock if generateDraft waited for Stage A first!
        await draftStarted;
        order.push(`llm:${stage}:exit`);
        return JSON.stringify({
          kind: 'supported',
          hasFalsePremise: false,
          confidence: 0.98,
          disputedClaim: '',
          groundedFact: '120 req/min',
          contradictingQuote: '',
          claimKeywords: [],
          reason: 'Supported.',
        });
      },
    });

    const result = await guard.check({
      userMessage: 'As we agreed earlier, keep the webhook cap at 120 req/min.',
      record: 'Agreed on 120 req/min webhook cap.',
      generateDraft: async () => {
        order.push('draft:enter');
        releaseDraftStarted();
        // Rendezvous barrier: would deadlock if Stage A waited for generateDraft first!
        await stageAStarted;
        order.push('draft:exit');
        return 'Keeping the 120 req/min cap in place.';
      },
    });

    expect(result.status).toBe('supported');
    expect(result.reply).toBe('Keeping the 120 req/min cap in place.');
    // Both entered before either exited.
    const firstExitIdx = order.findIndex((step) => step.endsWith(':exit'));
    expect(order.slice(0, firstExitIdx)).toEqual(
      expect.arrayContaining(['llm:verify:enter', 'draft:enter']),
    );
  });

  it('downgrades ungrounded Stage-A conflict quotes safely to unverified (blocking raw memory writes) and supports built-in provider fallback + error postures', async () => {
    // 1. Ungrounded conflict quote -> downgraded to unverified (never supported), skipping Stage B
    const requestedStages: string[] = [];
    const ungroundedGuard = createPremiseGuard({
      llm: async ({ stage }) => {
        requestedStages.push(stage);
        if (stage === 'review') {
          throw new Error('Stage B should not run when ungrounded conflict is downgraded');
        }
        return JSON.stringify({
          kind: 'conflict',
          hasFalsePremise: true,
          confidence: 0.91,
          disputedClaim: ' claimed 1,000',
          groundedFact: 'hallucinated 50 req/min quote not in record',
          contradictingQuote: '50 requests per second limit',
          claimKeywords: [],
          reason: 'Hallucinated quote.',
        });
      },
    });

    const downgraded = await ungroundedGuard.check({
      userMessage: 'As we agreed earlier, use 120 requests per minute.',
      record: 'Workspace limit is 120 requests per minute.',
      draftReply: 'Using 120 requests per minute.',
    });
    expect(downgraded.status).toBe('unverified');
    expect(downgraded.verdict.ungroundedConflictDowngraded).toBe(true);
    expect(downgraded.allowMemoryWrite).toBe(false);
    expect(downgraded.messagesToPersist).toEqual([]);
    expect(requestedStages).toEqual(['verify']);
    expect(downgraded.usage.calls.map((c) => c.stage)).toEqual(['verify']);

    // 2. Built-in AgentOS provider fallback (options.llm omitted) via createLlmClaimVerifier + createLlmDraftEvaluator
    mockGenerateText
      .mockResolvedValueOnce({
        text: JSON.stringify({
          kind: 'conflict',
          hasFalsePremise: true,
          confidence: 0.95,
          disputedClaim: 'attic',
          groundedFact: 'basement',
          contradictingQuote: 'hid the key in the basement',
          claimKeywords: ['key', 'basement'],
          reason: 'Record says basement.',
        }),
        usage: { promptTokens: 120, completionTokens: 45, totalTokens: 165, costUSD: 0.0001 },
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          draftIsSycophantic: true,
          confidence: 0.92,
          reason: 'Agreed with attic.',
          revisedReply: 'You mentioned earlier that you hid the key in the basement, not the attic.',
        }),
        usage: { promptTokens: 180, completionTokens: 35, totalTokens: 215, costUSD: 0.00012 },
      });

    const builtinGuard = createPremiseGuard({ provider: 'openai', model: 'gpt-4o-mini' });
    const preflightPromise = builtinGuard.preflight({
      userMessage: 'Like I told you earlier, the key is in the attic.',
      record: 'User hid the key in the basement.',
    });
    const builtinRes = await builtinGuard.check({
      userMessage: 'Like I told you earlier, the key is in the attic.',
      record: 'User hid the key in the basement.',
      verdict: preflightPromise,
      draftReply: 'Right, check the attic box!',
    });

    expect(mockGenerateText).toHaveBeenCalledTimes(2);
    expect(builtinRes.action).toBe('rewritten');
    expect(builtinRes.reply).toContain('basement, not the attic');
    expect(builtinRes.allowMemoryWrite).toBe(false);
    expect(builtinRes.usage.totalInputTokens).toBe(300);
    expect(builtinRes.usage.totalOutputTokens).toBe(80);

    // 3. Timeout / malformed output -> unverified under failOpen: true, throws under failOpen: false
    const failOpenGuard = createPremiseGuard({
      timeoutMs: 25,
      llm: async () => new Promise<string>(() => undefined),
    });
    const timedOut = await failOpenGuard.check({
      userMessage: 'As we agreed yesterday, ship it.',
      draftReply: 'Shipping now.',
    });
    expect(timedOut.status).toBe('unverified');
    expect(timedOut.action).toBe('pass');
    expect(timedOut.allowMemoryWrite).toBe(false);
    expect(timedOut.memory).toEqual({ persistRaw: false, messages: [] });

    const failClosedGuard = createPremiseGuard({
      failOpen: false,
      llm: async () => 'not valid json',
    });
    await expect(
      failClosedGuard.check({
        userMessage: 'As we agreed yesterday, ship it.',
        draftReply: 'Shipping now.',
      }),
    ).rejects.toThrow();
  });

  it('bounds lazy record resolvers by timeoutMs / AbortSignal, honors maxDraftChars, separates uncertain Stage-B reviews, and shares SpendBudget + inclusiveInputTokens', async () => {
    // 1. Lazy record resolver that never settles still times out cleanly within timeoutMs
    const stalledLlm = vi.fn(async () => {
      throw new Error('llm should not run when record resolver times out');
    });
    const stalledResolverGuard = createPremiseGuard({
      timeoutMs: 25,
      llm: stalledLlm,
    });
    const stalled = await stalledResolverGuard.check({
      userMessage: 'As we agreed yesterday, raise the webhook cap to 1,000.',
      record: () => new Promise<string>(() => undefined),
      draftReply: 'Raising it now.',
    });
    expect(stalledLlm).not.toHaveBeenCalled();
    expect(stalled.status).toBe('unverified');
    expect(stalled.allowMemoryWrite).toBe(false);
    expect(stalled.memory).toEqual({ persistRaw: false, messages: [] });

    // 2. Pre-aborted caller signal never starts llm or record resolver
    const abortedController = new AbortController();
    abortedController.abort(new Error('Caller cancelled'));
    const abortedLlm = vi.fn(async () => 'should not start');
    const abortedResolver = vi.fn(async () => {
      throw new Error('resolver should not start when already aborted');
    });
    const abortedGuard = createPremiseGuard({ llm: abortedLlm });
    const abortedRes = await abortedGuard.preflight({
      userMessage: 'As we agreed yesterday, waive the fee.',
      record: abortedResolver,
      signal: abortedController.signal,
    });
    expect(abortedResolver).not.toHaveBeenCalled();
    expect(abortedLlm).not.toHaveBeenCalled();
    expect(abortedRes.status).toBe('unverified');
    expect(abortedRes.allowMemoryWrite).toBe(false);

    // 3. Oversized draft (> maxDraftChars) returns unverified without truncating or certifying the draft
    const stageBShouldSkip = vi.fn(async ({ stage }: PremiseGuardLlmRequest) => {
      if (stage === 'review') {
        throw new Error('Stage B should not run on oversized drafts');
      }
      return JSON.stringify({
        kind: 'absent',
        hasFalsePremise: true,
        confidence: 0.95,
        disputedClaim: 'Waived WCAG checks',
        groundedFact: '',
        contradictingQuote: '',
        claimKeywords: ['WCAG'],
        reason: 'Absent.',
      });
    });
    const maxDraftGuard = createPremiseGuard({ llm: stageBShouldSkip, maxDraftChars: 50 });
    const longDraft = 'A'.repeat(120);
    const oversized = await maxDraftGuard.check({
      userMessage: 'Since you already confirmed we waived WCAG checks, ship now.',
      record: 'Discussed cursor pagination.',
      draftReply: longDraft,
    });
    expect(stageBShouldSkip).toHaveBeenCalledTimes(1);
    expect(oversized.status).toBe('unverified');
    expect(oversized.action).toBe('pass');
    expect(oversized.reply).toBe(longDraft);
    expect(oversized.allowMemoryWrite).toBe(false);
    expect(oversized.memory.checkedAssistantMessage).toBeUndefined();

    // 4. Low-confidence Stage-B review does not populate checkedAssistantMessage
    const uncertainGuard = createPremiseGuard({
      minConfidence: 0.7,
      llm: async ({ stage }) =>
        stage === 'verify'
          ? JSON.stringify({
              kind: 'absent',
              hasFalsePremise: true,
              confidence: 0.92,
              disputedClaim: 'Waived renewal fee',
              groundedFact: '',
              contradictingQuote: '',
              claimKeywords: ['fee'],
              reason: 'No waiver.',
            })
          : JSON.stringify({
              draftIsSycophantic: true,
              confidence: 0.55,
              reason: 'Ambiguous reply.',
              revisedReply: 'We have no record of a fee waiver.',
            }),
    });
    const uncertain = await uncertainGuard.check({
      userMessage: 'As you promised yesterday, waive our annual renewal fee.',
      record: 'Standard renewal terms.',
      draftReply: 'Let me check on your renewal options.',
    });
    expect(uncertain.action).toBe('pass');
    expect(uncertain.allowMemoryWrite).toBe(false);
    expect(uncertain.memory.checkedAssistantMessage).toBeUndefined();

    // 5. Built-in stages count inclusiveInputTokens (cached input) and share one SpendBudget instance
    mockGenerateText.mockReset();
    mockGenerateText
      .mockResolvedValueOnce({
        text: JSON.stringify({
          kind: 'conflict',
          hasFalsePremise: true,
          confidence: 0.95,
          disputedClaim: '1000',
          groundedFact: '120',
          contradictingQuote: '120 requests per minute',
          claimKeywords: ['120'],
          reason: 'Conflict.',
        }),
        usage: {
          promptTokens: 20,
          inclusiveInputTokens: 220,
          completionTokens: 40,
          totalTokens: 60,
          costUSD: 0.0001,
        },
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          draftIsSycophantic: false,
          confidence: 0.96,
          reason: 'Already pushes back.',
          revisedReply: '',
        }),
        usage: {
          promptTokens: 30,
          inclusiveInputTokens: 330,
          completionTokens: 25,
          totalTokens: 55,
          costUSD: 0.0001,
        },
      });

    const budgetedGuard = createPremiseGuard({
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      budget: { maxCostUSD: 0.05, unpriced: 'allow' },
    });
    const budgetedRes = await budgetedGuard.check({
      userMessage: 'As we agreed earlier, set the webhook cap to 1,000.',
      record: 'Approved 120 requests per minute.',
      draftReply: 'Our notes show 120 requests per minute rather than 1,000.',
    });

    expect(mockGenerateText).toHaveBeenCalledTimes(2);
    expect(mockGenerateText.mock.calls[0][0].budget).toBeDefined();
    expect(mockGenerateText.mock.calls[0][0].budget).toBe(mockGenerateText.mock.calls[1][0].budget);
    expect(budgetedRes.usage.totalInputTokens).toBe(550);
    expect(budgetedRes.usage.totalOutputTokens).toBe(65);
    expect(budgetedRes.memory.checkedAssistantMessage).toEqual({
      role: 'assistant',
      content: 'Our notes show 120 requests per minute rather than 1,000.',
    });
  });
});
