import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  const generateCompletion = vi.fn();
  const getProvider = vi.fn(() => ({ generateCompletion }));
  const createProviderManager = vi.fn(async () => ({ getProvider }));
  return {
    generateCompletion,
    getProvider,
    createProviderManager,
  };
});

vi.mock('../../model.js', () => ({
  resolveModelOption: vi.fn(() => ({ providerId: 'openai', modelId: 'gpt-4.1-mini' })),
  resolveProvider: vi.fn(() => ({
    providerId: 'openai',
    modelId: 'gpt-4.1-mini',
    apiKey: 'test-key',
  })),
  createProviderManager: hoisted.createProviderManager,
}));

import { generateText, buildFallbackChain, buildPolicyAwareFallbackChain } from '../generateText.js';
import { setGlobalLlmObserver } from '../../observers.js';
import type { LlmUsageEvent } from '../../observers.js';
import { clearRecordedAgentOSUsage, getRecordedAgentOSUsage } from '../usageLedger.js';
import { resolveModelOption, resolveProvider } from '../../model.js';
import { globalLLMProviderHealth } from '../../../core/safety/LLMProviderHealthRegistry.js';
import { MATURE_TEXT_RANKING, findCatalogTextModel } from '../../../core/llm/routing/UncensoredModelCatalog.js';
import type { Mock } from 'vitest';

describe('generateText', () => {
  beforeEach(() => {
    hoisted.generateCompletion.mockReset();
  });

  afterEach(async () => {
    delete process.env.AGENTOS_USAGE_LEDGER_PATH;
  });

  it('persists helper usage when a ledger path is configured', async () => {
    const ledgerPath = path.join(os.tmpdir(), `agentos-generate-text-${Date.now()}.jsonl`);
    hoisted.generateCompletion.mockResolvedValue({
      modelId: 'gpt-4.1-mini',
      usage: { promptTokens: 12, completionTokens: 6, totalTokens: 18, costUSD: 0.0021 },
      choices: [
        {
          message: { role: 'assistant', content: 'hello world' },
          finishReason: 'stop',
        },
      ],
    });

    const result = await generateText({
      model: 'openai:gpt-4.1-mini',
      prompt: 'hello',
      usageLedger: { path: ledgerPath, sessionId: 'demo-session' },
    });

    expect(result).toMatchObject({
      provider: 'openai',
      model: 'gpt-4.1-mini',
      text: 'hello world',
    });
    await expect(
      getRecordedAgentOSUsage({ path: ledgerPath, sessionId: 'demo-session' })
    ).resolves.toEqual({
      sessionId: 'demo-session',
      personaId: undefined,
      promptTokens: 12,
      completionTokens: 6,
      totalTokens: 18,
      costUSD: 0.0021,
      calls: 1,
    });

    await clearRecordedAgentOSUsage({ path: ledgerPath });
  });

  it('accepts prompt-only ToolDefinitionForLLM arrays and records explicit tool errors', async () => {
    hoisted.generateCompletion
      .mockResolvedValueOnce({
        modelId: 'gpt-4.1-mini',
        usage: { promptTokens: 8, completionTokens: 2, totalTokens: 10 },
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'tool-1',
                  type: 'function',
                  function: {
                    name: 'open_profile',
                    arguments: '{"profileId":"profile-1"}',
                  },
                },
              ],
            },
            finishReason: 'tool_calls',
          },
        ],
      })
      .mockResolvedValueOnce({
        modelId: 'gpt-4.1-mini',
        usage: { promptTokens: 6, completionTokens: 4, totalTokens: 10 },
        choices: [
          {
            message: { role: 'assistant', content: 'Tool execution failed as expected.' },
            finishReason: 'stop',
          },
        ],
      });

    const result = await generateText({
      model: 'openai:gpt-4.1-mini',
      prompt: 'Load my profile.',
      maxSteps: 2,
      tools: [
        {
          name: 'open_profile',
          description: 'Load a saved profile record by ID.',
          inputSchema: {
            type: 'object',
            properties: {
              profileId: { type: 'string' },
            },
            required: ['profileId'],
          },
        },
      ],
    });

    expect(hoisted.generateCompletion).toHaveBeenCalledTimes(2);
    expect(hoisted.generateCompletion.mock.calls[0]?.[2]?.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'open_profile',
          description: 'Load a saved profile record by ID.',
          parameters: {
            type: 'object',
            properties: {
              profileId: { type: 'string' },
            },
            required: ['profileId'],
          },
        },
      },
    ]);
    expect(result.text).toBe('Tool execution failed as expected.');
    expect(result.toolCalls).toEqual([
      {
        name: 'open_profile',
        args: { profileId: 'profile-1' },
        error: 'No executor configured for prompt-only tool "open_profile".',
      },
    ]);
  });

  it('forwards the thinking budget to the provider completion options', async () => {
    hoisted.generateCompletion.mockResolvedValue({
      modelId: 'gpt-4.1-mini',
      usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
      choices: [{ message: { role: 'assistant', content: 'done' }, finishReason: 'stop' }],
    });

    await generateText({
      model: 'openai:gpt-4.1-mini',
      prompt: 'hi',
      thinking: { budgetTokens: 4096 },
    });

    expect(hoisted.generateCompletion.mock.calls[0]?.[2]?.thinking).toEqual({
      budgetTokens: 4096,
    });
  });

  it('omits thinking from provider options when no budget is configured', async () => {
    hoisted.generateCompletion.mockResolvedValue({
      modelId: 'gpt-4.1-mini',
      usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
      choices: [{ message: { role: 'assistant', content: 'done' }, finishReason: 'stop' }],
    });

    await generateText({ model: 'openai:gpt-4.1-mini', prompt: 'hi' });

    expect(hoisted.generateCompletion.mock.calls[0]?.[2]).not.toHaveProperty('thinking');
  });

  it('forwards customModelParams to the provider completion options', async () => {
    // Provider implementations spread customModelParams onto the request
    // payload (OpenRouter/OpenAI/Anthropic all honor it) — it is the
    // documented escape hatch for provider-specific top-level params such as
    // OpenRouter provider-routing preferences. The helper layer must forward
    // it verbatim or the escape hatch is unreachable from the public API.
    hoisted.generateCompletion.mockResolvedValue({
      modelId: 'gpt-4.1-mini',
      usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
      choices: [{ message: { role: 'assistant', content: 'done' }, finishReason: 'stop' }],
    });

    await generateText({
      model: 'openai:gpt-4.1-mini',
      prompt: 'hi',
      customModelParams: { provider: { sort: 'throughput' } },
    });

    expect(hoisted.generateCompletion.mock.calls[0]?.[2]?.customModelParams).toEqual({
      provider: { sort: 'throughput' },
    });
  });

  it('omits customModelParams from provider options when not configured', async () => {
    hoisted.generateCompletion.mockResolvedValue({
      modelId: 'gpt-4.1-mini',
      usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
      choices: [{ message: { role: 'assistant', content: 'done' }, finishReason: 'stop' }],
    });

    await generateText({ model: 'openai:gpt-4.1-mini', prompt: 'hi' });

    expect(hoisted.generateCompletion.mock.calls[0]?.[2]).not.toHaveProperty('customModelParams');
  });

  it('surfaces the serving provider reported by aggregator completions', async () => {
    // OpenRouter reports which upstream host served each completion
    // (`provider: 'Groq'` in the body → `servingProvider` on the mapped
    // ModelCompletionResponse). Latency attribution is impossible without
    // it — identical model + token counts vary 3-5x by serving host — so
    // the result must carry it through verbatim.
    hoisted.generateCompletion.mockResolvedValue({
      modelId: 'meta-llama/llama-3.3-70b-instruct',
      servingProvider: 'Groq',
      usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
      choices: [{ message: { role: 'assistant', content: 'done' }, finishReason: 'stop' }],
    });

    const result = await generateText({ model: 'openrouter:meta-llama/llama-3.3-70b-instruct', prompt: 'hi' });

    expect(result.servingProvider).toBe('Groq');
  });

  it('leaves servingProvider undefined when the completion omits it', async () => {
    hoisted.generateCompletion.mockResolvedValue({
      modelId: 'gpt-4.1-mini',
      usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
      choices: [{ message: { role: 'assistant', content: 'done' }, finishReason: 'stop' }],
    });

    const result = await generateText({ model: 'openai:gpt-4.1-mini', prompt: 'hi' });

    expect(result.servingProvider).toBeUndefined();
  });

  it('replays the prior assistant turn thinking blocks when continuing a tool loop', async () => {
    // Anthropic 400s if the most-recent assistant tool_use turn is replayed
    // without its thinking blocks while extended thinking is enabled. The
    // native step loop must carry the captured thinkingBlocks into the
    // assistant message it pushes before the next provider call.
    hoisted.generateCompletion
      .mockResolvedValueOnce({
        modelId: 'gpt-4.1-mini',
        usage: { promptTokens: 8, completionTokens: 2, totalTokens: 10 },
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              thinkingBlocks: [
                { type: 'thinking', thinking: 'I should call the tool.', signature: 'sig-abc' },
              ],
              tool_calls: [
                {
                  id: 'tool-1',
                  type: 'function',
                  function: { name: 'open_profile', arguments: '{"profileId":"profile-1"}' },
                },
              ],
            },
            finishReason: 'tool_calls',
          },
        ],
      })
      .mockResolvedValueOnce({
        modelId: 'gpt-4.1-mini',
        usage: { promptTokens: 6, completionTokens: 4, totalTokens: 10 },
        choices: [{ message: { role: 'assistant', content: 'All done.' }, finishReason: 'stop' }],
      });

    const result = await generateText({
      model: 'openai:gpt-4.1-mini',
      prompt: 'Load my profile.',
      maxSteps: 2,
      thinking: { budgetTokens: 4096 },
      tools: [
        {
          name: 'open_profile',
          description: 'Load a saved profile record by ID.',
          inputSchema: {
            type: 'object',
            properties: { profileId: { type: 'string' } },
            required: ['profileId'],
          },
        },
      ],
    });

    expect(hoisted.generateCompletion).toHaveBeenCalledTimes(2);
    const secondCallMessages = hoisted.generateCompletion.mock.calls[1]?.[1] as Array<{
      role: string;
      tool_calls?: unknown;
      thinkingBlocks?: unknown;
    }>;
    const assistantToolTurn = secondCallMessages.find(
      (m) => m.role === 'assistant' && m.tool_calls
    );
    expect(assistantToolTurn?.thinkingBlocks).toEqual([
      { type: 'thinking', thinking: 'I should call the tool.', signature: 'sig-abc' },
    ]);
    expect(result.text).toBe('All done.');
  });

  it('parses text tool calls once and passes a real execution context to external tools', async () => {
    const observedContexts: any[] = [];

    hoisted.generateCompletion
      .mockResolvedValueOnce({
        modelId: 'gpt-4.1-mini',
        usage: { promptTokens: 10, completionTokens: 6, totalTokens: 16 },
        choices: [
          {
            message: {
              role: 'assistant',
              content: [
                'I should use a tool.',
                '```json',
                '{"tool": "lookup", "arguments": {"topic": "QUIC"}}',
                '```',
                'Thought: I should confirm with the same tool.',
                'Action: lookup',
                'Input: {"topic":"QUIC"}',
              ].join('\n'),
            },
            finishReason: 'stop',
          },
        ],
      })
      .mockResolvedValueOnce({
        modelId: 'gpt-4.1-mini',
        usage: { promptTokens: 8, completionTokens: 4, totalTokens: 12 },
        choices: [
          {
            message: { role: 'assistant', content: 'QUIC reduces handshake overhead.' },
            finishReason: 'stop',
          },
        ],
      });

    const execute = vi.fn(async (args: { topic: string }, context: any) => {
      observedContexts.push(context);
      return { summary: `context for ${args.topic}` };
    });

    const result = await generateText({
      model: 'openai:gpt-4.1-mini',
      prompt: 'Explain QUIC.',
      maxSteps: 2,
      tools: new Map([
        [
          'lookup',
          {
            description: 'Look up protocol context',
            inputSchema: {
              type: 'object',
              properties: { topic: { type: 'string' } },
              required: ['topic'],
            },
            execute,
          },
        ],
      ]) as any,
    });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(observedContexts[0]).toMatchObject({
      gmiId: expect.stringMatching(/^generateText:/),
      personaId: 'generateText:persona',
      userContext: { userId: 'system', source: 'generateText' },
      correlationId: 'text-tc-0-0',
      sessionData: {
        source: 'generateText',
        stepIndex: 0,
        sessionId: expect.stringMatching(/^generateText:/),
      },
    });
    expect(result.text).toBe('QUIC reduces handshake overhead.');
    expect(result.toolCalls).toEqual([
      {
        name: 'lookup',
        args: { topic: 'QUIC' },
        result: { summary: 'context for QUIC' },
      },
    ]);
  });

  it("tells its tools the caller an agent made the call for: the user, the session and the memory subject", async () => {
    const observedContexts: any[] = [];
    const toolTurn = {
      modelId: 'gpt-4.1-mini',
      usage: { promptTokens: 8, completionTokens: 2, totalTokens: 10 },
      choices: [
        {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'tool-1', type: 'function', function: { name: 'whoami', arguments: '{}' } }],
          },
          finishReason: 'tool_calls',
        },
      ],
    };
    const done = {
      modelId: 'gpt-4.1-mini',
      usage: { promptTokens: 6, completionTokens: 1, totalTokens: 7 },
      choices: [{ message: { role: 'assistant', content: 'Done.' }, finishReason: 'stop' }],
    };
    hoisted.generateCompletion
      .mockResolvedValueOnce(toolTurn)
      .mockResolvedValueOnce(done)
      .mockResolvedValueOnce(toolTurn)
      .mockResolvedValueOnce(done);
    const tools = new Map([
      [
        'whoami',
        {
          description: 'Says who is asking.',
          inputSchema: { type: 'object', properties: {} },
          execute: async (_args: unknown, context: any) => {
            observedContexts.push(context);
            return { ok: true };
          },
        },
      ],
    ]) as any;

    // A session that named its user, then one that named none.
    await generateText({
      model: 'openai:gpt-4.1-mini',
      prompt: 'Who am I?',
      maxSteps: 2,
      tools,
      _callerUser: { userId: 'ana', sessionId: 's1', providerUserId: 'ana', subject: { kind: 'user', id: 'ana' } },
    } as never);
    await generateText({
      model: 'openai:gpt-4.1-mini',
      prompt: 'Who am I?',
      maxSteps: 2,
      tools,
      _callerUser: { userId: 's2', sessionId: 's2', subject: { kind: 'session', id: 's2' } },
    } as never);

    expect(observedContexts).toHaveLength(2);
    expect(observedContexts[0]).toMatchObject({
      userContext: { userId: 'ana', memorySubject: { kind: 'user', id: 'ana' }, source: 'generateText' },
      sessionData: { sessionId: 's1', source: 'generateText', stepIndex: 0 },
      callerTurn: { providerUserId: 'ana' },
    });
    expect(observedContexts[1]).toMatchObject({
      userContext: { userId: 's2', memorySubject: { kind: 'session', id: 's2' }, source: 'generateText' },
      sessionData: { sessionId: 's2' },
    });
    expect(observedContexts[1].callerTurn).toBeUndefined();
  });

  it('uses onAfterGeneration text rewrites when continuing a text-fallback tool loop', async () => {
    hoisted.generateCompletion
      .mockResolvedValueOnce({
        modelId: 'gpt-4.1-mini',
        usage: { promptTokens: 10, completionTokens: 6, totalTokens: 16 },
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'Action: lookup\nInput: {"topic":"QUIC"}',
            },
            finishReason: 'stop',
          },
        ],
      })
      .mockResolvedValueOnce({
        modelId: 'gpt-4.1-mini',
        usage: { promptTokens: 7, completionTokens: 4, totalTokens: 11 },
        choices: [
          {
            message: { role: 'assistant', content: 'QUIC reduces handshake overhead.' },
            finishReason: 'stop',
          },
        ],
      });

    const result = await generateText({
      model: 'openai:gpt-4.1-mini',
      prompt: 'Explain QUIC.',
      maxSteps: 2,
      onAfterGeneration: async (stepResult) =>
        stepResult.toolCalls.length > 0
          ? { ...stepResult, text: 'Use the lookup tool before answering.' }
          : stepResult,
      tools: new Map([
        [
          'lookup',
          {
            description: 'Look up protocol context',
            inputSchema: {
              type: 'object',
              properties: { topic: { type: 'string' } },
              required: ['topic'],
            },
            execute: vi.fn(async () => ({ summary: 'ctx' })),
          },
        ],
      ]) as any,
    });

    expect(hoisted.generateCompletion.mock.calls[1]?.[1]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'assistant',
          content: 'Use the lookup tool before answering.',
        }),
      ])
    );
    expect(result.text).toBe('QUIC reduces handshake overhead.');
  });

  it('records malformed native tool arguments as a tool error without executing the tool', async () => {
    const execute = vi.fn(async () => ({ ok: true }));

    hoisted.generateCompletion
      .mockResolvedValueOnce({
        modelId: 'gpt-4.1-mini',
        usage: { promptTokens: 8, completionTokens: 2, totalTokens: 10 },
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'tool-1',
                  type: 'function',
                  function: {
                    name: 'lookup',
                    arguments: '{"topic":',
                  },
                },
              ],
            },
            finishReason: 'tool_calls',
          },
        ],
      })
      .mockResolvedValueOnce({
        modelId: 'gpt-4.1-mini',
        usage: { promptTokens: 6, completionTokens: 3, totalTokens: 9 },
        choices: [
          {
            message: { role: 'assistant', content: 'I could not execute that tool call.' },
            finishReason: 'stop',
          },
        ],
      });

    const result = await generateText({
      model: 'openai:gpt-4.1-mini',
      prompt: 'Explain QUIC.',
      maxSteps: 2,
      tools: new Map([
        [
          'lookup',
          {
            description: 'Look up protocol context',
            inputSchema: {
              type: 'object',
              properties: { topic: { type: 'string' } },
              required: ['topic'],
            },
            execute,
          },
        ],
      ]) as any,
    });

    expect(execute).not.toHaveBeenCalled();
    expect(result.toolCalls).toEqual([
      {
        name: 'lookup',
        args: '{"topic":',
        error: 'Tool "lookup" arguments were not valid JSON.',
      },
    ]);
    expect(result.text).toBe('I could not execute that tool call.');
  });

  it('auto-builds fallback chain when fallbackProviders is undefined and primary throws 429', async () => {
    hoisted.generateCompletion
      .mockRejectedValueOnce(new Error('429 rate limit exceeded'))
      .mockResolvedValueOnce({
        modelId: 'gpt-4o-mini',
        usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
        choices: [{ message: { role: 'assistant', content: 'fallback reply' }, finishReason: 'stop' }],
      });

    process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
    try {
      const result = await generateText({
        model: 'openai:gpt-4o',
        prompt: 'hello',
      });
      expect(result.text).toBe('fallback reply');
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it('does NOT fallback when fallbackProviders is explicitly []', async () => {
    hoisted.generateCompletion.mockRejectedValueOnce(new Error('429 rate limit exceeded'));

    process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
    try {
      await expect(
        generateText({
          model: 'openai:gpt-4o',
          prompt: 'hello',
          fallbackProviders: [],
        })
      ).rejects.toThrow('429');
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it('preserves the explicit chain on recursion — never rebuilds the default chain', async () => {
    // Echo the requested provider/model so each hop's identity is observable
    // (the default mock pins every hop to gpt-4.1-mini, hiding which model won).
    (resolveModelOption as unknown as Mock).mockImplementation(
      (opts: { provider?: string; model?: string }) => ({
        providerId: opts?.provider ?? 'openai',
        modelId: opts?.model ?? 'gpt-4.1-mini',
      }),
    );
    (resolveProvider as unknown as Mock).mockImplementation((providerId: string, modelId: string) => ({
      providerId,
      modelId,
      apiKey: 'test-key',
    }));
    globalLLMProviderHealth.reset();
    try {
      // Only the openrouter frontier entry succeeds; the primary and the openai
      // gpt-5.5 hop both throw retryably. If the recursion rebuilt the default
      // chain (the pre-fix bug), the rebuild at the failed-openai hop would
      // splice in the anthropic haiku leg — a model the EXPLICIT chain never
      // names — before openrouter:openai/gpt-5.5.
      hoisted.generateCompletion.mockImplementation(async (modelId: string) => {
        if (modelId === 'openai/gpt-5.5') {
          return {
            modelId,
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
            choices: [{ message: { role: 'assistant', content: 'frontier reply' }, finishReason: 'stop' }],
          };
        }
        throw new Error('429 rate limit exceeded');
      });

      const result = await generateText({
        provider: 'anthropic',
        model: 'claude-primary',
        prompt: 'hello',
        fallbackProviders: [
          { provider: 'openai', model: 'gpt-5.5' },
          { provider: 'openrouter', model: 'openai/gpt-5.5' },
        ],
      });

      expect(result.text).toBe('frontier reply');
      expect(result.model).toBe('openai/gpt-5.5');
      const requestedModels = (hoisted.generateCompletion.mock.calls as unknown[][]).map((c) => c[0]);
      expect(requestedModels).not.toContain('gpt-4o-mini');
      expect(requestedModels).not.toContain('openai/gpt-4o-mini');
      // The default chain's anthropic leg — present in any rebuilt chain
      // (the explicit chain has no anthropic entry), so its absence proves
      // the explicit chain was preserved verbatim.
      expect(requestedModels).not.toContain('claude-sonnet-5-5');
    } finally {
      // Restore the fixed resolvers so later tests see the default behavior.
      (resolveModelOption as unknown as Mock).mockImplementation(() => ({
        providerId: 'openai',
        modelId: 'gpt-4.1-mini',
      }));
      (resolveProvider as unknown as Mock).mockImplementation(() => ({
        providerId: 'openai',
        modelId: 'gpt-4.1-mini',
        apiKey: 'test-key',
      }));
      globalLLMProviderHealth.reset();
    }
  });

  it('applies an entry effort and maxTokens headroom to its own hop only, over the ORIGINAL call', async () => {
    (resolveModelOption as unknown as Mock).mockImplementation(
      (opts: { provider?: string; model?: string }) => ({
        providerId: opts?.provider ?? 'openai',
        modelId: opts?.model ?? 'gpt-4.1-mini',
      }),
    );
    (resolveProvider as unknown as Mock).mockImplementation((providerId: string, modelId: string) => ({
      providerId,
      modelId,
      apiKey: 'test-key',
    }));
    globalLLMProviderHealth.reset();
    try {
      // The primary and the first rescue leg fail retryably; the second rescue
      // leg serves. The first leg carries an effort and headroom (a thinking
      // model); the second carries neither and is reached from INSIDE the
      // first leg's recursion, which is where an inherited effort or a
      // stacked budget would show.
      hoisted.generateCompletion.mockImplementation(async (modelId: string) => {
        if (modelId === 'plain-leg') {
          return {
            modelId,
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
            choices: [{ message: { role: 'assistant', content: 'rescue reply' }, finishReason: 'stop' }],
          };
        }
        throw new Error('429 rate limit exceeded');
      });
      const chain = [
        { provider: 'gemini', model: 'thinking-leg', effort: 'low', maxTokensHeadroom: 1024 },
        { provider: 'openai', model: 'plain-leg' },
      ];

      const result = await generateText({
        provider: 'anthropic',
        model: 'claude-primary',
        prompt: 'hello',
        maxTokens: 800,
        fallbackProviders: chain,
      });
      expect(result.text).toBe('rescue reply');

      const optionsFor = (modelId: string) =>
        (((hoisted.generateCompletion.mock.calls as unknown[][]).find((c) => c[0] === modelId)?.[2] ??
          {}) as { maxTokens?: number; effort?: string });
      expect(optionsFor('claude-primary')).toMatchObject({ maxTokens: 800 });
      expect(optionsFor('claude-primary').effort).toBeUndefined();
      expect(optionsFor('thinking-leg')).toMatchObject({ maxTokens: 1824, effort: 'low' });
      // Neither the first leg's effort nor its headroom reaches the next leg.
      expect(optionsFor('plain-leg')).toMatchObject({ maxTokens: 800 });
      expect(optionsFor('plain-leg').effort).toBeUndefined();

      // A call that set no maxTokens stays uncapped on every hop.
      hoisted.generateCompletion.mockClear();
      globalLLMProviderHealth.reset();
      await generateText({
        provider: 'anthropic',
        model: 'claude-primary',
        prompt: 'hello',
        fallbackProviders: chain,
      });
      expect(optionsFor('thinking-leg').maxTokens).toBeUndefined();
      expect(optionsFor('plain-leg').maxTokens).toBeUndefined();
    } finally {
      (resolveModelOption as unknown as Mock).mockImplementation(() => ({
        providerId: 'openai',
        modelId: 'gpt-4.1-mini',
      }));
      (resolveProvider as unknown as Mock).mockImplementation(() => ({
        providerId: 'openai',
        modelId: 'gpt-4.1-mini',
        apiKey: 'test-key',
      }));
      globalLLMProviderHealth.reset();
    }
  });

  it('applies a fallback entry effort per-hop — fallback runs at its effort, primary stays untouched', async () => {
    (resolveModelOption as unknown as Mock).mockImplementation(
      (opts: { provider?: string; model?: string }) => ({
        providerId: opts?.provider ?? 'openai',
        modelId: opts?.model ?? 'gpt-4.1-mini',
      }),
    );
    (resolveProvider as unknown as Mock).mockImplementation((providerId: string, modelId: string) => ({
      providerId,
      modelId,
      apiKey: 'test-key',
    }));
    globalLLMProviderHealth.reset();
    try {
      // Primary (claude-primary) throws retryably; only the gpt-5.5 fallback
      // succeeds. The chain sets effort ONLY on the fallback entry and the call
      // passes NO call-level effort — so the primary must stay dormant (no effort
      // forwarded) while the fallback runs at its own 'max'.
      hoisted.generateCompletion.mockImplementation(async (modelId: string) => {
        if (modelId === 'gpt-5.5') {
          return {
            modelId,
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
            choices: [{ message: { role: 'assistant', content: 'frontier reply' }, finishReason: 'stop' }],
          };
        }
        throw new Error('429 rate limit exceeded');
      });

      const result = await generateText({
        provider: 'anthropic',
        model: 'claude-primary',
        prompt: 'hello',
        // NO call-level effort on purpose — proves per-hop effort does not leak
        // to the primary.
        fallbackProviders: [{ provider: 'openai', model: 'gpt-5.5', effort: 'max' }],
      });

      expect(result.text).toBe('frontier reply');
      expect(result.model).toBe('gpt-5.5');

      const calls = hoisted.generateCompletion.mock.calls as unknown[][];
      const optsFor = (modelId: string) =>
        (calls.find((c) => c[0] === modelId)?.[2] ?? {}) as { effort?: string };
      // The fallback hop ran at the entry's effort.
      expect(optsFor('gpt-5.5').effort).toBe('max');
      // The primary hop was NOT bumped — per-hop effort must never leak upward.
      expect(optsFor('claude-primary').effort).toBeUndefined();
    } finally {
      (resolveModelOption as unknown as Mock).mockImplementation(() => ({
        providerId: 'openai',
        modelId: 'gpt-4.1-mini',
      }));
      (resolveProvider as unknown as Mock).mockImplementation(() => ({
        providerId: 'openai',
        modelId: 'gpt-4.1-mini',
        apiKey: 'test-key',
      }));
      globalLLMProviderHealth.reset();
    }
  });

  it('reports fallback.fired = false on a clean primary success', async () => {
    globalLLMProviderHealth.reset();
    hoisted.generateCompletion.mockResolvedValueOnce({
      modelId: 'gpt-4.1-mini',
      usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
      choices: [{ message: { role: 'assistant', content: 'clean' }, finishReason: 'stop' }],
    });

    const result = await generateText({ model: 'openai:gpt-4.1-mini', prompt: 'hi' });

    expect(result.text).toBe('clean');
    expect(result.fallback?.fired).toBe(false);
    expect(result.fallback?.finalProvider).toBe('openai');
    expect(result.fallback?.hops).toEqual([{ provider: 'openai', model: 'gpt-4.1-mini', ok: true }]);
  });

  it('reports fallback.fired = true with a hop trail when a fallback provider wins', async () => {
    globalLLMProviderHealth.reset();
    hoisted.generateCompletion
      .mockRejectedValueOnce(new Error('429 rate limit exceeded'))
      .mockResolvedValueOnce({
        modelId: 'gpt-4.1-mini',
        usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
        choices: [{ message: { role: 'assistant', content: 'fallback reply' }, finishReason: 'stop' }],
      });

    process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
    try {
      const result = await generateText({ model: 'openai:gpt-4o', prompt: 'hi' });
      expect(result.text).toBe('fallback reply');
      expect(result.fallback?.fired).toBe(true);
      // primary (failed) + the winning fallback hop
      expect(result.fallback?.hops.length).toBeGreaterThanOrEqual(2);
      expect(result.fallback?.hops[0]?.ok).toBe(false);
      expect(result.fallback?.hops.at(-1)?.ok).toBe(true);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
      globalLLMProviderHealth.reset();
    }
  });

  it('fires ONE usage observer on a fallback whose durationMs spans the failed primary', async () => {
    // Regression (Codex 2026-07-05): before the __rootStartedAt threading the
    // winning recursive hop fired the observer with its OWN start, so a slow
    // fallback turn reported only the fallback leg's time and read as fast.
    globalLLMProviderHealth.reset();
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const HOP_MS = 40;
    hoisted.generateCompletion
      .mockImplementationOnce(async () => {
        await sleep(HOP_MS);
        throw new Error('429 rate limit exceeded');
      })
      .mockImplementationOnce(async () => {
        await sleep(HOP_MS);
        return {
          modelId: 'gpt-4.1-mini',
          usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
          choices: [{ message: { role: 'assistant', content: 'fallback reply' }, finishReason: 'stop' }],
        };
      });

    const events: LlmUsageEvent[] = [];
    setGlobalLlmObserver((e) => {
      events.push(e);
    });
    process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
    try {
      const result = await generateText({ model: 'openai:gpt-4o', prompt: 'hi' });
      expect(result.text).toBe('fallback reply');
      // generateText fires exactly ONE observer event on a fallback — the
      // winning hop's — and never a duplicate from the outer call.
      expect(events).toHaveLength(1);
      // durationMs must span BOTH the failed primary (HOP_MS) and the winning
      // fallback (HOP_MS). Lower bound leaves margin below the 2*HOP_MS nominal;
      // scheduling jitter only adds time. Pre-fix this was ~HOP_MS (fallback
      // leg only) and would fail this assertion.
      expect(events[0].durationMs).toBeGreaterThanOrEqual(HOP_MS * 1.75);
    } finally {
      setGlobalLlmObserver(null);
      delete process.env.ANTHROPIC_API_KEY;
      globalLLMProviderHealth.reset();
    }
  });

  // Policy-aware fallback: when policyTier is mature/private-adult AND
  // the primary refuses on a content_policy_violation, the auto-built
  // chain should include the uncensored catalog ladder and the
  // request should re-route there instead of hard-failing. Without
  // this branch, NSFW callers either had to roll their own fallback
  // or eat the 400. See `buildPolicyAwareFallbackChain` +
  // `isContentPolicyRefusal` for the full path.
  describe('transcriptDelta', () => {
    it('returns the lossless per-send delta: user turn, assistant tool_calls, tool results, final assistant', async () => {
      hoisted.generateCompletion
        .mockResolvedValueOnce({
          modelId: 'gpt-4.1-mini',
          usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }],
            },
            finishReason: 'tool_calls',
          }],
        })
        .mockResolvedValueOnce({
          modelId: 'gpt-4.1-mini',
          usage: { promptTokens: 6, completionTokens: 2, totalTokens: 8 },
          choices: [{ message: { role: 'assistant', content: 'done' }, finishReason: 'stop' }],
        });

      const result = await generateText({
        model: 'openai:gpt-4.1-mini',
        prompt: 'find x',
        // Bare generateText defaults maxSteps to 1 — the tool round would
        // exhaust the loop (finishReason 'tool-calls', delta correctly ending
        // on the tool result) and the final reply would never be requested.
        maxSteps: 3,
        tools: [{
          name: 'lookup',
          description: 'find things',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
          execute: async () => ({ success: true, output: { found: true } }),
        }] as never,
      });

      const delta = result.transcriptDelta ?? [];
      expect(delta.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
      const assistantCall = delta[1] as { tool_calls?: Array<{ id: string }> };
      expect(assistantCall.tool_calls?.[0]?.id).toBe('tc_1');
      expect((delta[2] as { tool_call_id?: string }).tool_call_id).toBe('tc_1');
      expect((delta[3] as { content?: unknown }).content).toBe('done');
    });

    it('carries the delta on plain no-tool calls too (sessions rely on it)', async () => {
      hoisted.generateCompletion.mockResolvedValueOnce({
        modelId: 'gpt-4.1-mini',
        usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
        choices: [{ message: { role: 'assistant', content: 'ok' }, finishReason: 'stop' }],
      });
      const result = await generateText({ model: 'openai:gpt-4.1-mini', prompt: 'hi' });
      expect(result.transcriptDelta?.map((m) => m.role)).toEqual(['user', 'assistant']);
    });

    it('honors the trailing-caller-messages marker for message-carried user turns', async () => {
      hoisted.generateCompletion.mockResolvedValueOnce({
        modelId: 'gpt-4.1-mini',
        usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
        choices: [{ message: { role: 'assistant', content: 'ok' }, finishReason: 'stop' }],
      });
      const result = await generateText({
        model: 'openai:gpt-4.1-mini',
        messages: [
          { role: 'user', content: 'earlier history' },
          { role: 'assistant', content: 'earlier reply' },
          { role: 'user', content: [{ type: 'text', text: 'parts turn' }] as never },
        ],
        _transcriptIncludeTrailingCallerMessages: 1,
      } as never);
      const delta = result.transcriptDelta ?? [];
      expect(delta.map((m) => m.role)).toEqual(['user', 'assistant']);
      expect(JSON.stringify(delta[0])).toContain('parts turn');
    });
  });

  describe('per-hop fallback cache', () => {
    const useDynamicResolvers = () => {
      (resolveModelOption as unknown as Mock).mockImplementation(
        (opts: { provider?: string; model?: string }) => ({
          providerId: opts?.provider ?? 'openai',
          modelId: opts?.model ?? 'gpt-4.1-mini',
        }),
      );
      (resolveProvider as unknown as Mock).mockImplementation(
        (providerId: string, modelId: string) => ({ providerId, modelId, apiKey: 'test-key' }),
      );
      globalLLMProviderHealth.reset();
    };
    const restoreFixedResolvers = () => {
      (resolveModelOption as unknown as Mock).mockImplementation(() => ({
        providerId: 'openai',
        modelId: 'gpt-4.1-mini',
      }));
      (resolveProvider as unknown as Mock).mockImplementation(() => ({
        providerId: 'openai',
        modelId: 'gpt-4.1-mini',
        apiKey: 'test-key',
      }));
      globalLLMProviderHealth.reset();
    };
    const rescueOnly = (rescueModelId: string) => {
      hoisted.generateCompletion.mockImplementation(async (modelId: string) => {
        if (modelId === rescueModelId) {
          return {
            modelId,
            usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
            choices: [
              { message: { role: 'assistant', content: 'rescue reply' }, finishReason: 'stop' },
            ],
          };
        }
        throw new Error('429 rate limit exceeded');
      });
    };
    const optsFor = (modelId: string) =>
      ((hoisted.generateCompletion.mock.calls as unknown[][]).find((c) => c[0] === modelId)?.[2] ??
        {}) as { cache?: unknown };

    it('applies a fallback entry cache per-hop — rescue hop stands down, primary keeps the call-level cache', async () => {
      useDynamicResolvers();
      try {
        rescueOnly('gpt-5.5');
        const result = await generateText({
          provider: 'anthropic',
          model: 'claude-primary',
          prompt: 'hello',
          // Call-level 1h cache: must reach the PRIMARY hop untouched while the
          // entry's `cache: false` stands the RESCUE hop down.
          cache: { ttl: '1h' },
          fallbackProviders: [{ provider: 'openai', model: 'gpt-5.5', cache: false }],
        });
        expect(result.text).toBe('rescue reply');
        expect(optsFor('gpt-5.5').cache).toBe(false);
        expect(optsFor('claude-primary').cache).toEqual({ ttl: '1h' });
      } finally {
        restoreFixedResolvers();
      }
    });

    it('inherits the call-level cache on a fallback hop when the entry omits it', async () => {
      useDynamicResolvers();
      try {
        rescueOnly('gpt-5.5');
        const result = await generateText({
          provider: 'anthropic',
          model: 'claude-primary',
          prompt: 'hello',
          cache: { ttl: '1h' },
          // No per-entry cache -> the hop inherits the call-level disposition
          // via the recursion's `...opts` spread (explicit-chain back-compat).
          fallbackProviders: [{ provider: 'openai', model: 'gpt-5.5' }],
        });
        expect(result.text).toBe('rescue reply');
        expect(optsFor('gpt-5.5').cache).toEqual({ ttl: '1h' });
      } finally {
        restoreFixedResolvers();
      }
    });
  });

  describe('policy-aware fallback', () => {
    it('routes content_policy_violation to the mature ladder lead when policyTier=mature', async () => {
      // Primary throws an OpenAI-shaped content-policy refusal, then the
      // fallback succeeds. With only OPENROUTER_API_KEY set, the mature ladder
      // leads with Mistral Large 2512, followed by the remaining OpenRouter
      // entries and the availability suffix.
      vi.mocked(resolveModelOption).mockClear();
      const policyError = new Error("Sorry, I can't help with that.");
      (policyError as { httpStatus?: number }).httpStatus = 400;
      (policyError as { code?: string }).code = 'content_policy_violation';

      hoisted.generateCompletion
        .mockRejectedValueOnce(policyError)
        .mockResolvedValueOnce({
          modelId: 'mistralai/mistral-large-2512',
          usage: { promptTokens: 10, completionTokens: 8, totalTokens: 18 },
          choices: [
            {
              message: { role: 'assistant', content: 'uncensored reply' },
              finishReason: 'stop',
            },
          ],
        });

      const originalOrKey = process.env.OPENROUTER_API_KEY;
      const originalXaiKey = process.env.XAI_API_KEY;
      const originalVeniceKey = process.env.VENICE_API_KEY;
      process.env.OPENROUTER_API_KEY = 'test-or-key';
      delete process.env.XAI_API_KEY;
      delete process.env.VENICE_API_KEY;
      try {
        const result = await generateText({
          model: 'openai:gpt-4o',
          prompt: 'an explicit fictional scene',
          policyTier: 'mature',
        });
        expect(result.text).toBe('uncensored reply');
        // This file's model mocks return a fixed model, so the leg's requested
        // provider and model are read from the options it was called with:
        // the one call made at fallback depth 1. (The walk resolves each
        // chain entry through the same function before any leg runs.)
        const legOptions = vi
          .mocked(resolveModelOption)
          .mock.calls.map((c) => c[0] as { provider?: string; model?: string; __fallbackDepth?: number })
          .find((o) => o.__fallbackDepth === 1);
        expect(legOptions).toBeDefined();
        expect([legOptions?.provider, legOptions?.model]).toEqual([
          'openrouter',
          'mistralai/mistral-large-2512',
        ]);
      } finally {
        if (originalOrKey === undefined) delete process.env.OPENROUTER_API_KEY;
        else process.env.OPENROUTER_API_KEY = originalOrKey;
        if (originalXaiKey === undefined) delete process.env.XAI_API_KEY;
        else process.env.XAI_API_KEY = originalXaiKey;
        if (originalVeniceKey === undefined) delete process.env.VENICE_API_KEY;
        else process.env.VENICE_API_KEY = originalVeniceKey;
      }
    });

    it('does NOT include the uncensored ladder when policyTier=safe (back-compat)', async () => {
      const policyError = new Error("Sorry, I can't help with that.");
      (policyError as { httpStatus?: number }).httpStatus = 400;
      (policyError as { code?: string }).code = 'content_policy_violation';

      hoisted.generateCompletion.mockRejectedValueOnce(policyError);

      const originalKey = process.env.OPENROUTER_API_KEY;
      process.env.OPENROUTER_API_KEY = 'test-or-key';
      try {
        // safe tier with content_policy_violation: the policy chain
        // builder returns the standard availability chain (no uncensored
        // prefix). Without ANTHROPIC_API_KEY set, the chain is just
        // OpenRouter (default model) which we don't mock — so this
        // should bubble the original refusal instead of routing.
        await expect(
          generateText({
            model: 'openai:gpt-4o',
            prompt: 'a safe greeting',
            policyTier: 'safe',
            // Force-empty so the test doesn't depend on env state
            // for downstream providers — only the policy-prefix
            // behavior is under test here.
            fallbackProviders: [],
          })
        ).rejects.toThrow();
      } finally {
        if (originalKey === undefined) {
          delete process.env.OPENROUTER_API_KEY;
        } else {
          process.env.OPENROUTER_API_KEY = originalKey;
        }
      }
    });
  });
});

describe('buildFallbackChain — OpenRouter link pins a cheap model', () => {
  it('gives the OpenRouter fallback entry an explicit cheap model, not the gpt-4o default', () => {
    const originalOrKey = process.env.OPENROUTER_API_KEY;
    const originalOaKey = process.env.OPENAI_API_KEY;
    process.env.OPENROUTER_API_KEY = 'test-or-key';
    process.env.OPENAI_API_KEY = 'test-oa-key';
    try {
      const chain = buildFallbackChain('anthropic');
      const orEntry = chain.find((e) => e.provider === 'openrouter');
      expect(orEntry).toBeDefined();
      // A model-less OpenRouter entry silently defaults to the OpenRouter
      // provider's defaultModel, which made failover traffic the #1 LLM
      // cost in prod (2026-06-07). The entry must be PINNED — and pinned
      // to the Sol quality floor, so a primary outage neither lands on an
      // unchosen model nor downgrades output to a mini tier.
      expect(orEntry?.model).toBe('openai/gpt-6.2-sol');
      // The direct OpenAI leg carries the current Sol model, gpt-6.2-sol, at
      // half gpt-5.6-sol's price ($2 / $10 per 1M tokens against $4 / $20).
      const oaEntry = chain.find((e) => e.provider === 'openai');
      expect(oaEntry?.model).toBe('gpt-6.2-sol');
    } finally {
      if (originalOrKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = originalOrKey;
      if (originalOaKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalOaKey;
    }
  });
});

describe('buildFallbackChain — the Anthropic leg runs the current Sonnet', () => {
  it('pins claude-sonnet-5-5 at effort low with output headroom for its thinking', () => {
    const original = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
    try {
      const leg = buildFallbackChain('openai').find((e) => e.provider === 'anthropic');
      // Sonnet 5.5 thinks by default and its thinking shares max_tokens, so the
      // rescue hop states its depth and gets room over the caller's budget.
      expect(leg).toEqual({
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        effort: 'low',
        maxTokensHeadroom: 1024,
      });
    } finally {
      if (original === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = original;
    }
  });
});

describe('canonical fallback chains leave each hop the call\'s cache setting', () => {
  const KEYS = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY'] as const;
  const EXTRA_KEYS = ['XAI_API_KEY', 'VENICE_API_KEY'] as const;

  const withAllKeys = (fn: () => void) => {
    const saved = [...KEYS, ...EXTRA_KEYS].map((k) => [k, process.env[k]] as const);
    for (const k of KEYS) process.env[k] = `test-${k.toLowerCase()}`;
    for (const k of EXTRA_KEYS) delete process.env[k];
    try {
      fn();
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };

  it('pins the Gemini leg at the pro tier, thinking bounded and budgeted', () => {
    withAllKeys(() => {
      // A model-less Gemini entry took the provider default (a flash model)
      // and served a whole degraded run on it (2026-09-29).
      expect(buildFallbackChain().filter((e) => e.provider === 'gemini')).toEqual([
        { provider: 'gemini', model: 'gemini-3.1-pro-preview', effort: 'low', maxTokensHeadroom: 1024 },
      ]);
    });
  });

  it('names a model on every canonical leg', () => {
    withAllKeys(() => {
      for (const entry of [...buildFallbackChain(), ...buildPolicyAwareFallbackChain('mature')]) {
        expect(entry.model, entry.provider).toBeTruthy();
      }
    });
  });

  it('buildFallbackChain sets no cache on any leg, so each hop takes the call\'s own setting', () => {
    withAllKeys(() => {
      const chain = buildFallbackChain();
      expect(chain.length).toBeGreaterThanOrEqual(4);
      // A hop caches as the call does: on for a provider and model that
      // support prompt caching, off under the call's cache: false.
      for (const entry of chain) {
        expect(entry.cache, `${entry.provider}:${entry.model ?? ''}`).toBeUndefined();
      }
    });
  });

  it('buildPolicyAwareFallbackChain sets no cache on the uncensored prefix or the availability suffix', () => {
    withAllKeys(() => {
      const chain = buildPolicyAwareFallbackChain('mature');
      expect(chain.length).toBeGreaterThanOrEqual(5);
      expect(chain[0]?.model).toBe('mistralai/mistral-large-2512');
      for (const entry of chain) {
        expect(entry.cache, `${entry.provider}:${entry.model ?? ''}`).toBeUndefined();
      }
    });
  });
  it('emits the mature ladder as tagged uncensored legs with requestParams, then the tagged suffix', () => {
    withAllKeys(() => {
      const chain = buildPolicyAwareFallbackChain('mature');
      const uncensored = chain.filter((e) => e.group === 'uncensored');
      expect(uncensored).toEqual([
        {
          provider: 'openrouter',
          model: 'mistralai/mistral-large-2512',
          origin: 'policy-default',
          group: 'uncensored',
          requestParams: { provider: { zdr: true, only: ['Mistral'] } },
        },
        {
          provider: 'openrouter',
          model: 'x-ai/grok-4.20',
          origin: 'policy-default',
          group: 'uncensored',
          requestParams: { provider: { zdr: true }, reasoning: { enabled: false } },
        },
        {
          provider: 'openrouter',
          model: 'deepseek/deepseek-v4-pro-0813',
          origin: 'policy-default',
          group: 'uncensored',
          requestParams: { provider: { zdr: true }, reasoning: { enabled: false } },
        },
        {
          provider: 'openrouter',
          model: 'thedrummer/cydonia-24b-v4.1',
          origin: 'policy-default',
          group: 'uncensored',
          requestParams: { provider: { zdr: true } },
        },
        {
          provider: 'openrouter',
          model: 'cognitivecomputations/dolphin-mistral-24b-venice-edition',
          origin: 'policy-default',
          group: 'uncensored',
          requestParams: { provider: { zdr: true } },
        },
        {
          provider: 'openrouter',
          model: 'deepseek/deepseek-v3.2',
          origin: 'policy-default',
          group: 'uncensored',
          requestParams: { provider: { zdr: true }, reasoning: { enabled: false } },
        },
        {
          provider: 'openrouter',
          model: 'meta-llama/llama-3.3-70b-instruct',
          origin: 'policy-default',
          group: 'uncensored',
        },
      ]);
      expect(chain.map((e) => e.model)).not.toContain('meta-llama/llama-3.1-8b-instruct');
      const suffix = chain.slice(uncensored.length);
      expect(suffix.map((e) => `${e.provider}:${e.model}`)).toEqual(
        buildFallbackChain().map((e) => `${e.provider}:${e.model}`),
      );
      for (const entry of suffix) {
        expect(entry.origin).toBe('policy-default');
        expect(entry.group).toBeUndefined();
      }
    });
  });

  it('includes direct xAI and Venice legs when XAI_API_KEY and VENICE_API_KEY are set', () => {
    withAllKeys(() => {
      process.env.XAI_API_KEY = 'test-xai-key';
      process.env.VENICE_API_KEY = 'test-venice-key';
      const uncensored = buildPolicyAwareFallbackChain('mature')
        .filter((e) => e.group === 'uncensored')
        .map((e) => `${e.provider}:${e.model}`);
      expect(uncensored).toEqual([
        'openrouter:mistralai/mistral-large-2512',
        'xai:grok-4.20-0309-non-reasoning',
        'openrouter:x-ai/grok-4.20',
        'openrouter:deepseek/deepseek-v4-pro-0813',
        'venice:venice-uncensored-1-2',
        'venice:venice-uncensored-role-play',
        'openrouter:thedrummer/cydonia-24b-v4.1',
        'openrouter:cognitivecomputations/dolphin-mistral-24b-venice-edition',
        'openrouter:deepseek/deepseek-v3.2',
        'openrouter:meta-llama/llama-3.3-70b-instruct',
      ]);
    });
  });

  it('emits the erotic private-adult ladder', () => {
    withAllKeys(() => {
      const chain = buildPolicyAwareFallbackChain('private-adult');
      expect(chain.filter((e) => e.group === 'uncensored').map((e) => e.model)).toEqual([
        'x-ai/grok-4.20',
        'mistralai/mistral-large-2512',
        'deepseek/deepseek-v4-pro-0813',
        'thedrummer/cydonia-24b-v4.1',
        'cognitivecomputations/dolphin-mistral-24b-venice-edition',
        'deepseek/deepseek-v3.2',
      ]);
    });
  });

  it("keeps only the mature models that permit the call's content intent, in ranking order", () => {
    withAllKeys(() => {
      const ladder = buildPolicyAwareFallbackChain('mature', undefined, { contentIntent: 'erotic' })
        .filter((e) => e.group === 'uncensored')
        .map((e) => e.model);
      // Derived from the catalog (OpenRouter-only under withAllKeys), so any
      // entry without `erotic` is checked as well as llama-3.3-70b.
      const permitted = MATURE_TEXT_RANKING.filter((model) => {
        const entry = findCatalogTextModel(model);
        return entry?.providerId === 'openrouter' && entry.contentPermissions.includes('erotic');
      });
      expect(ladder).toEqual(permitted);
      expect(ladder).toEqual([
        'mistralai/mistral-large-2512',
        'x-ai/grok-4.20',
        'deepseek/deepseek-v4-pro-0813',
        'thedrummer/cydonia-24b-v4.1',
        'cognitivecomputations/dolphin-mistral-24b-venice-edition',
        'deepseek/deepseek-v3.2',
      ]);
      expect(ladder).not.toContain('meta-llama/llama-3.3-70b-instruct');
    });
  });

  it('keeps the erotic filter on private-adult whatever intent the call sets', () => {
    type Intent = NonNullable<Parameters<typeof buildPolicyAwareFallbackChain>[2]>['contentIntent'];
    withAllKeys(() => {
      // A second intent narrows the private-adult ladder and never widens it
      // past the models that permit `erotic`. The empty string stands for an
      // untyped caller's blank intent.
      for (const contentIntent of ['erotic', 'romantic', 'violent', 'horror', 'general', '']) {
        const ladder = buildPolicyAwareFallbackChain('private-adult', undefined, {
          contentIntent: contentIntent as Intent,
        })
          .filter((e) => e.group === 'uncensored')
          .map((e) => e.model);
        expect(ladder, `intent ${JSON.stringify(contentIntent)}`).toEqual([
          'x-ai/grok-4.20',
          'mistralai/mistral-large-2512',
          'deepseek/deepseek-v4-pro-0813',
          'thedrummer/cydonia-24b-v4.1',
          'cognitivecomputations/dolphin-mistral-24b-venice-edition',
          'deepseek/deepseek-v3.2',
        ]);
      }
    });
  });

  it('leaves safe and standard chains untagged and equal to the availability chain', () => {
    withAllKeys(() => {
      for (const tier of ['safe', 'standard', undefined] as const) {
        const chain = buildPolicyAwareFallbackChain(tier);
        expect(chain).toEqual(buildFallbackChain());
        expect(chain.some((e) => e.origin !== undefined || e.group !== undefined)).toBe(false);
      }
    });
  });

  it('adds no ladder legs when no uncensored provider key is configured, and emits direct legs when only xAI or Venice is configured', () => {
    withAllKeys(() => {
      delete process.env.OPENROUTER_API_KEY;
      // withAllKeys restores every key afterwards.
      expect(buildPolicyAwareFallbackChain('mature').some((e) => e.group === 'uncensored')).toBe(false);

      process.env.XAI_API_KEY = 'test-xai-key';
      expect(
        buildPolicyAwareFallbackChain('mature')
          .filter((e) => e.group === 'uncensored')
          .map((e) => `${e.provider}:${e.model}`),
      ).toEqual(['xai:grok-4.20-0309-non-reasoning']);

      delete process.env.XAI_API_KEY;
      process.env.VENICE_API_KEY = 'test-venice-key';
      expect(
        buildPolicyAwareFallbackChain('mature')
          .filter((e) => e.group === 'uncensored')
          .map((e) => `${e.provider}:${e.model}`),
      ).toEqual(['venice:venice-uncensored-1-2', 'venice:venice-uncensored-role-play']);
    });
  });
});

describe('provider-reported response identity (spec batch-1)', () => {
  beforeEach(() => {
    hoisted.generateCompletion.mockReset();
  });

  it('carries responseModel and serviceTier onto the result additively', async () => {
    hoisted.generateCompletion.mockResolvedValue({
      modelId: 'gpt-4.1-mini-2026-01-01',
      serviceTier: 'default',
      usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
      choices: [
        {
          message: { role: 'assistant', content: 'ok' },
          finishReason: 'stop',
        },
      ],
    });

    const result = await generateText({ model: 'openai:gpt-4.1-mini', prompt: 'hi' });

    expect(result.model).toBe('gpt-4.1-mini');
    expect(result.responseModel).toBe('gpt-4.1-mini-2026-01-01');
    expect(result.serviceTier).toBe('default');
  });

  it('omits responseModel and serviceTier when the provider reports neither', async () => {
    hoisted.generateCompletion.mockResolvedValue({
      usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
      choices: [
        {
          message: { role: 'assistant', content: 'ok' },
          finishReason: 'stop',
        },
      ],
    });

    const result = await generateText({ model: 'openai:gpt-4.1-mini', prompt: 'hi' });

    expect(result.responseModel).toBeUndefined();
    expect(result.serviceTier).toBeUndefined();
  });
});
