import { beforeEach, describe, expect, it } from 'vitest';
import { promptEngineConfig, systemTextOf } from '../../../cognition/substrate/__tests__/helpers/scriptedGmi';
import { APPLICATION_NOTE_FRAME, extractStaticPrefixBytes, PromptEngine } from '../PromptEngine';
import { recordCacheUsage, resetCacheLeakDetector } from '../providers/implementations/cacheLeakDetector';
import { ContextualElementType, type ModelTargetInfo } from '../IPromptEngine';
import type { ChatMessage } from '../providers/IProvider';

const target: ModelTargetInfo = {
  providerId: 'anthropic', modelId: 'claude-sonnet-4-6', maxContextTokens: 128000,
  capabilities: ['chat'], promptFormatType: 'openai_chat',
  toolSupport: { supported: false, format: 'anthropic_tools' },
};
const components = {
  promptCacheLayout: 'strict-prefix' as const,
  systemPrompts: [
    { content: 'Policy', priority: 1, stability: 'persona' as const },
    { content: 'Clock', priority: 5 },
    { content: 'Limits', priority: Number.MAX_SAFE_INTEGER, stability: 'persona' as const },
  ],
  staticMemoryPreambleText: 'Usage',
  persistentMemoryPrefixText: '## Persistent Memory\nWritable notes',
  memoryContextText: 'Recall',
  applicationNote: 'Note',
  retrievedContext: 'Context',
  userInput: 'Question',
  conversationHistory: [
    { role: 'summary', content: 'Compacted' },
    { role: 'assistant', content: 'Answer' },
  ] as never[],
  systemCacheMarker: { ttl: '1h' as const },
};
let engine: PromptEngine;
beforeEach(async () => {
  engine = new PromptEngine();
  await engine.initialize(promptEngineConfig());
});

describe('strict prompt prefix', () => {
  it('keeps the last limit after the preamble and marks history before all turn data', async () => {
    const result = await engine.constructPrompt(components, target);
    const messages = result.prompt as ChatMessage[];
    expect(systemTextOf(messages)).toBe('Policy\n\nUsage\n\nLimits');
    expect(messages[1]).toEqual({ role: 'user', content: expect.stringMatching(/^\[Persistent memory notes .*\]\n## Persistent Memory\nWritable notes$/) });
    expect(messages[2]).toEqual({ role: 'user', content: 'Conversation summary (older context):\nCompacted' });
    expect(messages[3]).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'Answer', cache_control: { type: 'ephemeral', ttl: '1h' } }] });
    expect(messages[4].role).toBe('user');
    expect(messages[4].content).toContain(APPLICATION_NOTE_FRAME);
    expect(messages[4].content).toMatch(/## Turn Directives.*Clock.*Recall.*Note.*Context/s);
    expect(messages[5]).toEqual({ role: 'user', content: 'Question' });
    expect(result.metadata.systemSplit).toEqual({ fixedEntries: 3, restEntries: 1, marked: true });
    expect(result.metadata.cachePrefix).toMatchObject({ layout: 'strict-prefix', historyBreakpointIndex: 3, hasPersistentMemoryMessage: true });
    const fixed = { ...components, staticMemoryPreambleText: undefined, persistentMemoryPrefixText: undefined, memoryContextText: undefined };
    expect(await engine.estimateFixedPromptTokens(components, target)).toBe(await engine.estimateFixedPromptTokens(fixed, target));
    const costs = await Promise.all([components.staticMemoryPreambleText, components.persistentMemoryPrefixText, components.memoryContextText]
      .map((text) => engine.estimateTokenCount(text, target.modelId)));
    expect(result.metadata.contextTokens?.memory).toBe(costs.reduce((sum, cost) => sum + cost, 0));
  });

  it('replays the full marked history as the next turn grows, across twelve turns', async () => {
    const history = [{ role: 'summary', content: 'Compacted' }];
    const tools = [{ name: 'lookup' }];
    const warnings: string[] = [];
    let previous = '';
    let staticDigest: string | undefined;
    resetCacheLeakDetector();
    try {
      for (let turn = 0; turn < 12; turn++) {
        const result = await engine.constructPrompt({
          ...components, conversationHistory: history as never[], toolSchemas: tools,
          staticMemoryPreambleText: 'Immutable instructions. '.repeat(1000),
          memoryContextText: 'Recall ' + turn, userInput: 'Question ' + turn,
        }, target);
        const prefix = extractStaticPrefixBytes(result.prompt, tools);
        const metadata = result.metadata.cachePrefix!;
        staticDigest ??= metadata.staticPrefixDigest;
        expect(metadata.staticPrefixDigest).toBe(staticDigest);
        expect(metadata.historyPrefixDigest).toBe(prefix.digest);
        expect(metadata.historyBreakpointIndex).toBe(history.length + 1);
        const cached = JSON.stringify([prefix.toolsJson, prefix.systemPrefix, prefix.persistentMemoryPrefix]) + prefix.preTurnHistoryJson.slice(0, -1);
        expect(cached.startsWith(previous)).toBe(true);
        // Simulate accounting from the actual matching bytes. No provider traffic in CI.
        const read = cached.startsWith(previous) ? Math.floor(previous.length / 4) : 0;
        recordCacheUsage({
          model: target.modelId, systemPrefix: prefix.systemPrefix, uncachedInputTokens: 100,
          cacheReadTokens: read, cacheCreationTokens: Math.ceil(cached.length / 4) - read,
        }, (message) => warnings.push(message));
        previous = cached;
        history.push({ role: 'user', content: 'Question ' + turn }, { role: 'assistant', content: 'Answer ' + turn });
      }
      expect(warnings).toEqual([]);
    } finally { resetCacheLeakDetector(); }
  });

  it.each([false, true])('keeps the Anthropic system field separate (marker %s)', async (marked) => {
    const result = await engine.constructPrompt({ ...components, systemCacheMarker: marked ? {} : undefined },
      { ...target, promptFormatType: 'anthropic_messages' });
    const formatted = result.prompt;
    if (typeof formatted === 'string' || Array.isArray(formatted)) throw new Error('Expected Anthropic messages');
    const text = 'Policy\n\nUsage\n\nLimits';
    expect(formatted.system).toEqual(marked ? [{ type: 'text', text, cache_control: { type: 'ephemeral' } }] : text);
    expect(formatted.messages.some((message) => message.role === 'system')).toBe(false);
    expect(formatted.messages.slice(0, 2).map(({ role }) => role)).toEqual(['user', 'user']);
    expect(JSON.stringify(formatted.messages[0])).toContain('Writable notes');
    expect(JSON.stringify(formatted.messages[1])).toContain('Compacted');
    expect(JSON.stringify(formatted.messages[3])).toMatch(/Clock.*Recall.*Note.*Context/);
    expect(JSON.stringify(formatted.messages[4])).toContain('Question');
  });

  it('moves a note alone before the original user message, including after a tool round', async () => {
    const plain = { promptCacheLayout: 'strict-prefix' as const, userInput: 'Question' };
    expect((await engine.constructPrompt(plain, target)).prompt).toEqual([{ role: 'user', content: 'Question' }]);
    const first = await engine.constructPrompt({ ...plain, applicationNote: 'Note' }, target);
    const later = await engine.constructPrompt({
      ...plain, applicationNote: 'Note', userInput: null, currentTurnMessageCount: 3,
      conversationHistory: [{ role: 'user', content: 'Question' }, { role: 'assistant', content: 'Calling' },
        { role: 'tool', tool_call_id: 'call', content: 'Result' }] as never[],
    }, target);
    expect(first.prompt).toEqual([{ role: 'user', content: expect.stringContaining('Note') }, { role: 'user', content: 'Question' }]);
    expect((later.prompt as ChatMessage[]).slice(0, 2)).toEqual(first.prompt);
  });

  it('keeps a contextual instruction with the envelope across tool calls', async () => {
    const context = { activePersona: { contextualPromptElements: [{
      id: 'length', type: ContextualElementType.USER_PROMPT_AUGMENTATION, criteria: {}, content: 'One sentence.',
    }] } } as never;
    const first = await engine.constructPrompt(components, target, context);
    const later = await engine.constructPrompt({
      ...components, userInput: null, currentTurnMessageCount: 3,
      conversationHistory: [...components.conversationHistory, { role: 'user', content: 'Question' },
        { role: 'assistant', content: 'Checking' }, { role: 'tool', tool_call_id: 'call', content: 'Result' }] as never[],
    }, target, context);
    const messages = first.prompt as ChatMessage[];
    expect(messages.at(-2)?.content).toContain('One sentence.');
    expect(messages.at(-1)).toEqual({ role: 'user', content: 'Question' });
    expect((later.prompt as ChatMessage[]).slice(0, messages.length)).toEqual(messages);
    expect((later.prompt as ChatMessage[]).at(-1)?.role).toBe('tool');
  });

  it('drops a RAG-only frame when it cannot fit beside the request', async () => {
    const userInput = 'q'.repeat(3920);
    const result = await engine.constructPrompt({
      promptCacheLayout: 'strict-prefix', userInput, retrievedContext: 'r'.repeat(120),
    }, { ...target, providerId: 'openai', modelId: 'generic', maxContextTokens: 1000 });
    expect(result.prompt).toEqual([{ role: 'user', content: userInput }]);
    expect(result.metadata.contextTokens?.otherAfter).toBe(0);
    expect(result.issues?.some(({ code }) => code === 'TOKEN_BUDGET_EXCEEDED_POST_OPT')).toBe(false);
  });

  it('hashes the native tool catalog even without external tool schemas', async () => {
    const native = { ...target, promptFormatType: 'anthropic_messages', toolSupport: { supported: true, format: 'anthropic_tools' } };
    const build = (type: string) => engine.constructPrompt({
      ...components, tools: [{ id: 'find', name: 'find', description: 'Find', inputSchema: { type } }] as never[],
    }, native);
    const first = await build('object');
    const second = await build('string');
    expect(first.metadata.cachePrefix?.staticPrefixDigest).toBeTruthy();
    expect(first.metadata.cachePrefix?.staticPrefixDigest).not.toBe(second.metadata.cachePrefix?.staticPrefixDigest);
  });

  it('protects a tool-only continuation and counts the arguments that native messages carry', async () => {
    const native = { ...target, promptFormatType: 'anthropic_messages' };
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } };
    const turn = (q: string) => ({
      ...components, userInput: null, currentTurnMessageCount: 1,
      conversationHistory: [
        { role: 'assistant', content: 'Prior' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'find', name: 'lookup', arguments: { q } }] },
        { role: 'tool', tool_call_id: 'find', content: [image] },
      ] as never[],
    });
    const short = await engine.estimateFixedPromptTokens(turn('x'), native);
    expect(await engine.estimateFixedPromptTokens(turn('x'.repeat(4200)), native)).toBeGreaterThan(short + 990);
    const result = await engine.constructPrompt(turn('x'), native);
    const formatted = result.prompt;
    if (typeof formatted === 'string' || Array.isArray(formatted)) throw new Error('Expected native messages');
    expect(result.metadata.cachePrefix?.historyBreakpointIndex).toBe(1);
    expect(formatted.messages[2].content).toContain(APPLICATION_NOTE_FRAME);
    expect(formatted.messages[3].role).toBe('assistant');
    expect(formatted.messages[4].content).toEqual([{ type: 'tool_result', tool_use_id: 'find', content: [image] }]);
  });
});
