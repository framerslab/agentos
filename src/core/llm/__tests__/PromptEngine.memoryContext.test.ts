/**
 * PromptEngine's `memoryContextText`: the cognitive memory block the GMI hands
 * in beside `retrievedContext`. PromptEngine counts it into the prompt's tokens
 * and never summarises or truncates it; only the other retrieved context is
 * reduced, to what the retrieved-context share leaves beside the block. With
 * nothing to reduce, the prompt is the one the GMI's own join gave.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { APPLICATION_NOTE_FRAME, PromptEngine } from '../PromptEngine';
import { DEFAULT_BUDGET_ALLOCATION } from '../../../cognition/memory/core/config';
import { ContextualElementType, type ModelTargetInfo, type PromptExecutionContext } from '../IPromptEngine';

const baseModelInfo: ModelTargetInfo = {
  modelId: 'gpt-4o-mini',
  providerId: 'openai',
  maxContextTokens: 128000,
  optimalContextTokens: 64000,
  capabilities: ['chat'],
  promptFormatType: 'openai_chat',
  toolSupport: { supported: false, format: 'openai_functions' },
};

const baseExecutionContext: PromptExecutionContext = {
  activePersona: {
    id: 'persona-test',
    name: 'Test Persona',
    description: 'Test persona',
    baseSystemPrompt: 'You are helpful.',
    contextualPromptElements: [],
  } as any,
  workingMemory: {
    id: 'wm-test',
    initialize: async () => undefined,
    set: async () => undefined,
    get: async () => undefined,
    delete: async () => undefined,
    getAll: async () => ({}),
    clear: async () => undefined,
    size: async () => 0,
    has: async () => false,
    close: async () => undefined,
  } as any,
};

/** A 4,000-token model: the retrieved-context share is 800 tokens. */
const SMALL: ModelTargetInfo = { ...baseModelInfo, maxContextTokens: 4000, optimalContextTokens: 4000 };
const MEMORY =
  '## How To Use Your Memories\nUse them.\n\n## Relevant Memories\n' +
  Array.from({ length: 12 }, (_, i) => `- [episodic] The island ferry leaves pier ${i + 3} at ${6 + i}:15.`).join('\n');
const assembledMemoryContext = {
  contextText: MEMORY,
  tokensUsed: Math.ceil(MEMORY.length / 4),
  allocation: DEFAULT_BUDGET_ALLOCATION,
  includedMemoryIds: [],
};
const RAG_SHORT = 'Source A: the ferry timetable changes on the first of the month.';
const RAG_LONG = Array.from(
  { length: 200 },
  (_, i) => `Timetable row ${i}: the harbor office lists another crossing for the island route.`,
).join('\n');
const base = { systemPrompts: [{ content: 'Base instructions' }], userInput: 'When does the ferry leave?' };

type Counts = { memory: number; otherBefore: number; otherAfter: number };
const contextTokens = (r: { metadata: Record<string, unknown> }) => r.metadata.contextTokens as Counts;

describe('PromptEngine memoryContextText', () => {
  let engine: PromptEngine;
  const build = (components: Record<string, unknown>, model: ModelTargetInfo = SMALL) =>
    engine.constructPrompt(components as never, model, baseExecutionContext);

  beforeEach(async () => {
    engine = new PromptEngine();
    await engine.initialize({
      defaultTemplateName: 'openai_chat',
      availableTemplates: {},
      tokenCounting: { strategy: 'estimated' },
      historyManagement: {
        defaultMaxMessages: 10,
        maxTokensForHistory: 2048,
        summarizationTriggerRatio: 0.8,
        preserveImportantMessages: true,
      },
      contextManagement: {
        maxRAGContextTokens: 2048,
        summarizationQualityTier: 'balanced',
        preserveSourceAttributionInSummary: true,
      },
      contextualElementSelection: {
        maxElementsPerType: {},
        defaultMaxElementsPerType: 3,
        priorityResolutionStrategy: 'highest_first',
        conflictResolutionStrategy: 'skip_conflicting',
      },
      performance: {
        enableCaching: true,
        cacheTimeoutSeconds: 60,
      },
    });
  });

  it("with nothing to reduce, the prompt is byte-identical to today's join of memory and retrieved context", async () => {
    const split = await build({ ...base, memoryContextText: MEMORY, retrievedContext: RAG_SHORT }, baseModelInfo);
    const joined = await build({ ...base, retrievedContext: [MEMORY, RAG_SHORT].join('\n\n---\n\n') }, baseModelInfo);
    expect(JSON.stringify(split.prompt)).toBe(JSON.stringify(joined.prompt));
    expect(split.wasTruncatedOrSummarized).toBe(false);
    expect(contextTokens(split).otherAfter).toBe(contextTokens(split).otherBefore);
    expect(contextTokens(split).memory).toBeGreaterThan(0);
  });

  it('memory with no other context is the prompt the same text gives as retrievedContext', async () => {
    const split = await build({ ...base, memoryContextText: MEMORY }, baseModelInfo);
    const joined = await build({ ...base, retrievedContext: MEMORY }, baseModelInfo);
    expect(JSON.stringify(split.prompt)).toBe(JSON.stringify(joined.prompt));
    expect(contextTokens(split)).toMatchObject({ otherBefore: 0, otherAfter: 0 });
  });

  it('puts framed memory before the user message, with other context still attached to the question', async () => {
    const result = await build({ ...base, memoryContextText: MEMORY, assembledMemoryContext, retrievedContext: RAG_SHORT }, baseModelInfo);
    expect(result.prompt).toEqual([
      { role: 'system', content: 'Base instructions' },
      { role: 'user', content: `${APPLICATION_NOTE_FRAME}\n${MEMORY}` },
      {
        role: 'user',
        content: [
          { type: 'text', text: `${APPLICATION_NOTE_FRAME}\n${RAG_SHORT}` },
          { type: 'text', text: base.userInput },
        ],
      },
    ]);
    expect(result.wasTruncatedOrSummarized).toBe(false);
    expect(contextTokens(result).otherAfter).toBe(contextTokens(result).otherBefore);
    expect(contextTokens(result).memory).toBeGreaterThan(0);
  });

  it('charges the memory frame and its additional message overhead to the prompt', async () => {
    const withMemory = await build({ ...base, memoryContextText: MEMORY, assembledMemoryContext }, baseModelInfo);
    const withoutMemory = await build(base, baseModelInfo);
    const memoryTextTokens = await engine.estimateTokenCount(`${APPLICATION_NOTE_FRAME}\n${MEMORY}`, baseModelInfo.modelId);
    const tokensWithoutMemory = withoutMemory.modificationDetails?.originalEstimatedTokenCount;
    expect(tokensWithoutMemory).toBeTypeOf('number');
    expect(withMemory.modificationDetails?.originalEstimatedTokenCount).toBe(
      (tokensWithoutMemory ?? 0) + memoryTextTokens + 5,
    );
    expect(contextTokens(withMemory)).toMatchObject({ otherBefore: 0, otherAfter: 0 });
  });

  it('over the retrieved-context share, the memory text is unchanged and first and only the other context is reduced', async () => {
    const r = await build({ ...base, memoryContextText: MEMORY, retrievedContext: RAG_LONG });
    const text = JSON.stringify(r.prompt);
    expect(text).toContain(JSON.stringify(MEMORY).slice(1, -1));
    expect(text.indexOf('How To Use Your Memories')).toBeLessThan(text.indexOf('Timetable row 0'));
    expect(text).not.toContain('Timetable row 199');
    expect(r.modificationDetails?.truncatedComponents).toEqual(['retrievedContext']);
    const t = contextTokens(r);
    expect(t.otherAfter).toBeLessThan(t.otherBefore);
    expect(t.memory + t.otherAfter).toBeLessThanOrEqual(800);
  });

  it('a memory text larger than the whole share stays whole; the other context is removed and the change is reported', async () => {
    const big =
      MEMORY +
      '\n' +
      Array.from(
        { length: 80 },
        (_, i) => `- [semantic] Harbor note ${i}: the ticket desk opens forty minutes before each crossing.`,
      ).join('\n');
    const r = await build({ ...base, memoryContextText: big, retrievedContext: RAG_SHORT });
    const text = JSON.stringify(r.prompt);
    expect(text).toContain('Harbor note 79');
    expect(text).toContain(JSON.stringify(big).slice(1, -1));
    expect(text).not.toContain('Source A');
    expect(r.modificationDetails?.removedComponents).toEqual(['retrievedContext']);
    expect(contextTokens(r).otherAfter).toBe(0);
  });

  it('a prompt over its budget with no other context keeps the memory text whole and reports the overrun', async () => {
    const tiny: ModelTargetInfo = { ...baseModelInfo, maxContextTokens: 120, optimalContextTokens: 120 };
    const r = await build({ ...base, memoryContextText: MEMORY }, tiny);
    expect(JSON.stringify(r.prompt)).toContain(JSON.stringify(MEMORY).slice(1, -1));
    expect(r.issues?.map((issue) => issue.code)).toContain('TOKEN_BUDGET_EXCEEDED_POST_OPT');
    expect(contextTokens(r)).toMatchObject({ otherBefore: 0, otherAfter: 0 });
  });

  it('estimateFixedPromptTokens counts what the budget step never reduces: a memory text of the context less that count leaves the prompt within its budget', async () => {
    // About 3,300 tokens of question on the 4,000-token model, with earlier history and other retrieved context, both
    // of which the budget step reduces before it reports a prompt over its budget.
    const userInput = 'Which crossing suits a morning ferry? '.repeat(330);
    const conversationHistory = Array.from({ length: 30 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Earlier message ${i}: the harbor office lists another crossing for the island route.`,
    }));
    const components = { ...base, userInput, conversationHistory, retrievedContext: RAG_LONG };
    const fixed = await engine.estimateFixedPromptTokens(components as never, SMALL, baseExecutionContext);
    // The question, and beside it the system prompt and the frame line that opens the note a memory text is sent in.
    const questionTokens = await engine.estimateTokenCount(userInput, SMALL.modelId);
    expect(fixed).toBeGreaterThan(questionTokens);
    expect(fixed).toBeLessThan(questionTokens + 100);
    // The same count with no history and no other context: neither is a fixed part.
    expect(await engine.estimateFixedPromptTokens({ ...base, userInput } as never, SMALL, baseExecutionContext)).toBe(fixed);

    const room = 4000 - fixed;
    expect(room).toBeGreaterThan(400);
    // A text PromptEngine counts as `tokens` on this model (3.8 characters a token).
    const memoryOf = (tokens: number) => 'm'.repeat(Math.floor(tokens * 3.8));
    expect(await engine.estimateTokenCount(memoryOf(room), SMALL.modelId)).toBe(room);

    const fits = await build({ ...components, memoryContextText: memoryOf(room) });
    expect(fits.issues?.map((issue) => issue.code) ?? []).not.toContain('TOKEN_BUDGET_EXCEEDED_POST_OPT');
    expect(JSON.stringify(fits.prompt)).toContain(memoryOf(room));
    expect(contextTokens(fits)).toMatchObject({ memory: room, otherAfter: 0 });

    // A memory text 40 tokens larger, more than the frame line's own count, takes the prompt over its budget.
    const over = await build({ ...components, memoryContextText: memoryOf(room + 40) });
    expect(over.issues?.map((issue) => issue.code)).toContain('TOKEN_BUDGET_EXCEEDED_POST_OPT');
  });

  it('estimateFixedPromptTokens counts the current turn\'s messages, the tools and the host\'s note, and leaves the history before the turn out', async () => {
    const earlier = Array.from({ length: 6 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: `Earlier message ${i}: the harbor office lists another crossing.` }));
    const turn = [{ role: 'user', content: 'When does the ferry leave? '.repeat(40) }];
    const count = (components: Record<string, unknown>) => engine.estimateFixedPromptTokens(components as never, SMALL, baseExecutionContext);
    const system = { systemPrompts: base.systemPrompts };
    const withTurn = await count({ ...system, conversationHistory: [...earlier, ...turn], currentTurnMessageCount: 1 });
    // The turn's message and its five tokens of overhead, as the budget step counts a message.
    const turnTokens = (await engine.estimateTokenCount(turn[0].content, SMALL.modelId)) + 5;
    expect(withTurn).toBe((await count({ ...system, userInput: 'x' })) - 1 + turnTokens);
    // The history before the turn changes nothing.
    expect(await count({ ...system, conversationHistory: turn, currentTurnMessageCount: 1 })).toBe(withTurn);
    // Each tool counts 50, as in the budget step.
    expect(await count({ ...system, conversationHistory: turn, currentTurnMessageCount: 1, tools: [{ name: 'lookup' }, { name: 'route' }] })).toBe(withTurn + 100);
    // The host's note counts with its frame line and the separator after it, in place of the frame line alone.
    const withNote = await count({ ...system, conversationHistory: turn, currentTurnMessageCount: 1, applicationNote: 'The harbor is closed on Mondays.' });
    expect(withNote).toBeGreaterThan(withTurn);
  });

  it('a prompt over its budget whose other context fits beside the memory text leaves that context as it is and reports no cut', async () => {
    // About 4,000 tokens of question on a 4,000-token model: the prompt is a few hundred tokens over its budget, and
    // the share less the memory text and the overrun still holds the short retrieved context.
    const userInput = 'Which crossing suits a morning ferry? '.repeat(400);
    const r = await build({ ...base, userInput, memoryContextText: MEMORY, retrievedContext: RAG_SHORT });
    const t = contextTokens(r);
    expect(t.otherAfter).toBe(t.otherBefore);
    expect(r.modificationDetails?.truncatedComponents ?? []).not.toContain('retrievedContext');
    expect(r.modificationDetails?.summarizedComponents ?? []).not.toContain('retrievedContext');
    expect(r.modificationDetails?.removedComponents ?? []).not.toContain('retrievedContext');
    expect(JSON.stringify(r.prompt)).toContain(RAG_SHORT);
    expect(r.issues?.map((issue) => issue.code)).toContain('TOKEN_BUDGET_EXCEEDED_POST_OPT');
  });

  it('beside a list of retrieved context the memory entry is counted as the template sends it, labels included', async () => {
    const memoryTokens = await engine.estimateTokenCount(MEMORY, SMALL.modelId);
    const room = 800 - memoryTokens;
    // Fits the share beside the bare memory text, not beside the labelled entry the template renders.
    const content = 'r'.repeat(Math.floor(room * 3.8));
    expect(await engine.estimateTokenCount(content, SMALL.modelId)).toBeLessThanOrEqual(room);
    const r = await build({ ...base, memoryContextText: MEMORY, retrievedContext: [{ source: 'timetable', content }] });
    const labelled = await engine.estimateTokenCount(`Source: cognitive_memory\nContent: ${MEMORY}\n\n`, SMALL.modelId);
    const t = contextTokens(r);
    expect(t.memory).toBe(labelled);
    expect(r.modificationDetails?.truncatedComponents).toEqual(['retrievedContext']);
    expect(t.memory + t.otherAfter).toBeLessThanOrEqual(800);
    expect(JSON.stringify(r.prompt)).toContain(JSON.stringify(MEMORY).slice(1, -1));
  });

  it('estimateFixedPromptTokens counts the labels a list of retrieved context puts on the memory entry: beside an empty list, a memory text of the context less that count leaves the prompt within its budget', async () => {
    // About 3,300 tokens of question on the 4,000-token model, and a host note, which the budget step counts as the
    // estimate does. The retrieved context is a list with no entry: the template still sends the memory text as the
    // list's first entry, under its `Source:` and `Content:` labels.
    const components = {
      ...base,
      userInput: 'Which crossing suits a morning ferry? '.repeat(330),
      applicationNote: 'The harbor office is closed on Mondays.',
    };
    const count = (c: Record<string, unknown>) => engine.estimateFixedPromptTokens(c as never, SMALL, baseExecutionContext);
    const fixed = await count({ ...components, retrievedContext: [] });
    const room = 4000 - fixed;
    expect(room).toBeGreaterThan(400);
    // A text PromptEngine counts as `tokens` on this model (3.8 characters a token).
    const memoryOf = (tokens: number) => 'm'.repeat(Math.floor(tokens * 3.8));
    const fits = await build({ ...components, retrievedContext: [], memoryContextText: memoryOf(room) });
    expect(JSON.stringify(fits.prompt)).toContain(`Source: cognitive_memory\\nContent: ${memoryOf(room)}`);
    expect(fits.issues?.map((issue) => issue.code) ?? []).not.toContain('TOKEN_BUDGET_EXCEEDED_POST_OPT');

    // The labels are the count's difference from the same prompt with no list.
    const withoutList = await count(components);
    const labels = await engine.estimateTokenCount('Source: cognitive_memory\nContent: ', SMALL.modelId);
    expect(labels).toBe(9);
    expect(fixed).toBe(withoutList + labels);
    // Beside entries, the blank line after the memory entry is counted too; the entries themselves are no fixed part.
    expect(await count({ ...components, retrievedContext: [{ source: 'timetable', content: RAG_LONG }] })).toBe(
      withoutList + (await engine.estimateTokenCount('Source: cognitive_memory\nContent: \n\n', SMALL.modelId)),
    );
  });

  it.each(['anthropic_messages', 'generic_completion'])('the %s template sends the memory block and the other context in front of the query', async (template) => {
    const model = { ...baseModelInfo, promptFormatType: template } as ModelTargetInfo;
    const r = await build({ ...base, memoryContextText: MEMORY, retrievedContext: RAG_SHORT }, model);
    expect(r.metadata.templateUsed).toBe(template);
    const text = JSON.stringify(r.prompt);
    expect(text).toContain(JSON.stringify(MEMORY).slice(1, -1));
    expect(text).toContain(RAG_SHORT);
    expect(text.indexOf('How To Use Your Memories')).toBeLessThan(text.indexOf(RAG_SHORT));
    expect(text.indexOf(RAG_SHORT)).toBeLessThan(text.indexOf('When does the ferry leave?'));
  });

  it('on a CLI provider that writes its own request as tagged messages, counts the note, the memory block and the other context as the provider escapes them', async () => {
    // A host gateway that writes the request for the same provider sends the text as it is.
    const cli: ModelTargetInfo = { ...baseModelInfo, modelId: 'gemini-3.5-flash', providerId: 'gemini-cli', requestWrittenByProvider: true };
    const asGiven: ModelTargetInfo = { ...cli, requestWrittenByProvider: false };
    // 400 ampersands: `&amp;` is four characters more each, 400 tokens at four characters a token.
    const codes = '&'.repeat(400);
    const note = `Harbor office codes: ${codes}`;
    const block = `## Relevant Memories\n- Gate codes ${codes}`;
    const rag = `Timetable codes: ${codes}`;
    const withBlock = { ...assembledMemoryContext, contextText: block, tokensUsed: Math.ceil(block.length / 4) };
    // The memory block goes as a message of its own, so the request holds two messages.
    const fixedOf = (model: ModelTargetInfo) =>
      engine.estimateFixedPromptTokens({ ...base, applicationNote: note, assembledMemoryContext: withBlock } as never, model, baseExecutionContext);
    expect((await fixedOf(cli)) - (await fixedOf(asGiven))).toBe(400);

    const parts = { ...base, memoryContextText: block, assembledMemoryContext: withBlock, retrievedContext: rag };
    const sent = contextTokens(await build(parts, cli));
    const given = contextTokens(await build(parts, asGiven));
    expect(sent.memory - given.memory).toBe(400);
    expect(sent.otherBefore - given.otherBefore).toBe(400);
  });

  it('on a CLI provider, a request of one user message is counted as its raw text, as the provider sends it', async () => {
    const cli: ModelTargetInfo = { ...SMALL, modelId: 'gemini-3.5-flash', providerId: 'gemini-cli', requestWrittenByProvider: true };
    const asGiven: ModelTargetInfo = { ...cli, requestWrittenByProvider: false };
    const parts = { systemPrompts: [{ content: 'Base instructions' }], userInput: '&'.repeat(3_600), retrievedContext: RAG_SHORT };
    const fixedOf = (model: ModelTargetInfo) => engine.estimateFixedPromptTokens({ ...parts, applicationNote: `Codes ${'&'.repeat(400)}` } as never, model, baseExecutionContext);
    expect(await fixedOf(cli)).toBe(await fixedOf(asGiven));
    // 3,600 ampersands are 900 tokens raw and 4,500 escaped: counted raw, the other context fits beside them whole.
    const r = await build(parts, cli);
    expect(contextTokens(r).otherAfter).toBe(contextTokens(r).otherBefore);
    expect(JSON.stringify(r.prompt)).toContain(RAG_SHORT);
  });

  it('on a CLI provider, retrieved context cut to its share is measured escaped, so the kept part fits the share', async () => {
    const cli: ModelTargetInfo = { ...SMALL, modelId: 'gemini-3.5-flash', providerId: 'gemini-cli', requestWrittenByProvider: true };
    // An earlier exchange makes the request tagged messages. The context's ampersands come first: a cut by length
    // alone keeps all of them, and the kept part counts for more than the 800-token share once escaped.
    const r = await build({
      ...base,
      conversationHistory: [{ role: 'user', content: 'Earlier question.' }, { role: 'assistant', content: 'Earlier answer.' }],
      retrievedContext: `${'&'.repeat(400)}${'r'.repeat(6_400)}`,
    }, cli);
    const counts = contextTokens(r);
    expect(counts.otherBefore).toBe(2_100);
    expect(counts.otherAfter).toBeGreaterThan(0);
    expect(counts.otherAfter).toBeLessThanOrEqual(800);
  });

  it('does not serve a prompt cached for another memory text', async () => {
    await build({ ...base, memoryContextText: 'The user prefers tea.' }, baseModelInfo);
    const second = await build({ ...base, memoryContextText: 'The user prefers coffee.' }, baseModelInfo);
    expect(JSON.stringify(second.prompt)).toContain('coffee');
    expect(JSON.stringify(second.prompt)).not.toContain('tea.');
  });
});

describe('PromptEngine memory message on a later model call of a turn', () => {
  let engine: PromptEngine;
  const QUESTION = 'When does the ferry leave?';
  const HOST_NOTE = 'The harbor office is closed on Mondays.';
  const framedMemory = `${APPLICATION_NOTE_FRAME}\n${MEMORY}`;
  /** A tool round the turn added after its own user message. */
  const toolRound = [
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', name: 'read_page', arguments: { id: 'ferry' } }] },
    { role: 'tool', content: '{"message":"No page found with id \\"ferry\\"."}', tool_call_id: 'c1', name: 'read_page' },
  ];
  /** A later call: the question as a history message, the tool round after it, and no `userInput`. */
  const later = {
    systemPrompts: base.systemPrompts,
    conversationHistory: [{ role: 'user', content: QUESTION }, ...toolRound],
    currentTurnMessageCount: 3,
    userInput: null,
    memoryContextText: MEMORY,
    assembledMemoryContext,
  };
  const build = (components: Record<string, unknown>, model: ModelTargetInfo = baseModelInfo, context: PromptExecutionContext = baseExecutionContext) =>
    engine.constructPrompt(components as never, model, context);
  const count = (components: Record<string, unknown>, context: PromptExecutionContext = baseExecutionContext) =>
    engine.estimateFixedPromptTokens(components as never, SMALL, context);
  const rolesOf = (r: { prompt: unknown }) => (r.prompt as Array<{ role: string }>).map((message) => message.role);
  const messagesOf = (r: { prompt: unknown }) => r.prompt as Array<{ role: string; content: unknown }>;
  const codesOf = (r: { issues?: Array<{ code: string }> }) => (r.issues ?? []).map((issue) => issue.code);

  beforeEach(async () => {
    engine = new PromptEngine();
    await engine.initialize({
      defaultTemplateName: 'openai_chat',
      availableTemplates: {},
      tokenCounting: { strategy: 'estimated' },
      historyManagement: { defaultMaxMessages: 10, maxTokensForHistory: 2048, summarizationTriggerRatio: 0.8, preserveImportantMessages: true },
      contextManagement: { maxRAGContextTokens: 2048, summarizationQualityTier: 'balanced', preserveSourceAttributionInSummary: true },
      contextualElementSelection: { maxElementsPerType: {}, defaultMaxElementsPerType: 3, priorityResolutionStrategy: 'highest_first', conflictResolutionStrategy: 'skip_conflicting' },
      performance: { enableCaching: false, cacheTimeoutSeconds: 60 },
    });
  });

  it("goes right before the turn's own user message, with the tool round after it", async () => {
    const r = await build(later);
    expect(rolesOf(r)).toEqual(['system', 'user', 'user', 'assistant', 'tool']);
    expect(messagesOf(r)[1].content).toBe(framedMemory);
    expect(messagesOf(r)[2].content).toBe(QUESTION);

    // Earlier history stays in front of both.
    const earlier = [{ role: 'user', content: 'Is the harbor open?' }, { role: 'assistant', content: 'Yes.' }];
    const withEarlier = await build({ ...later, conversationHistory: [...earlier, ...later.conversationHistory] });
    expect(rolesOf(withEarlier)).toEqual(['system', 'user', 'assistant', 'user', 'user', 'assistant', 'tool']);
    expect(messagesOf(withEarlier)[3].content).toBe(framedMemory);
    expect(messagesOf(withEarlier)[4].content).toBe(QUESTION);
  });

  it('keeps the seat of every other prompt: a first call, and a continuation with no user message of its own', async () => {
    const first = await build({ ...base, memoryContextText: MEMORY, assembledMemoryContext });
    expect(rolesOf(first)).toEqual(['system', 'user', 'user']);
    expect(messagesOf(first)[1].content).toBe(framedMemory);
    expect(messagesOf(first)[2].content).toBe(base.userInput);

    // The turn's messages start with an assistant's: there is no turn anchor, and the message goes last, as before.
    const continuation = await build({ ...later, conversationHistory: [{ role: 'user', content: QUESTION }, ...toolRound], currentTurnMessageCount: 2 });
    expect(rolesOf(continuation)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    expect(messagesOf(continuation)[4].content).toBe(framedMemory);
  });

  it("leaves the host's note in its own seat: a message of its own after the tool result, or in front of a repair prompt", async () => {
    const afterTool = await build({ ...later, applicationNote: HOST_NOTE });
    expect(rolesOf(afterTool)).toEqual(['system', 'user', 'user', 'assistant', 'tool', 'user']);
    expect(messagesOf(afterTool)[1].content).toBe(framedMemory);
    expect(messagesOf(afterTool)[2].content).toBe(QUESTION);
    expect(messagesOf(afterTool)[5].content).toBe(`${APPLICATION_NOTE_FRAME}\n${HOST_NOTE}`);

    const repairTail = [{ role: 'user', content: QUESTION }, { role: 'assistant', content: 'At some point.' }, { role: 'user', content: 'Answer with a time.' }];
    const repair = await build({ ...later, conversationHistory: repairTail, applicationNote: HOST_NOTE });
    expect(rolesOf(repair)).toEqual(['system', 'user', 'user', 'assistant', 'user']);
    expect(messagesOf(repair)[1].content).toBe(framedMemory);
    expect(messagesOf(repair)[2].content).toBe(QUESTION);
    // The note rides the newest user message, the repair prompt, as two text parts on this provider.
    expect(messagesOf(repair)[4].content).toEqual([
      { type: 'text', text: `${APPLICATION_NOTE_FRAME}\n${HOST_NOTE}` },
      { type: 'text', text: 'Answer with a time.' },
    ]);
  });

  it("is not moved by a contextual element's user text, which arrives after the tool result", async () => {
    const augmentation = 'Answer in one sentence.';
    const context = {
      ...baseExecutionContext,
      activePersona: {
        ...(baseExecutionContext.activePersona as object),
        contextualPromptElements: [{ id: 'one-sentence', type: ContextualElementType.USER_PROMPT_AUGMENTATION, content: augmentation, criteria: {} }],
      },
    } as never as PromptExecutionContext;
    const r = await build(later, baseModelInfo, context);
    expect(rolesOf(r)).toEqual(['system', 'user', 'user', 'assistant', 'tool', 'user']);
    expect(messagesOf(r)[1].content).toBe(framedMemory);
    expect(messagesOf(r)[2].content).toBe(QUESTION);
    expect(messagesOf(r)[5].content).toBe(augmentation);
  });

  it('finds the turn anchor in a history the budget step cut', async () => {
    // Twelve earlier messages of about 300 tokens each: more than the history's share of the 4,000-token model.
    const earlier = Array.from({ length: 12 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Earlier line ${i}: ${'the harbor office lists another crossing. '.repeat(28)}`,
    }));
    const r = await build({ ...later, conversationHistory: [...earlier, ...later.conversationHistory] }, SMALL);
    expect(r.modificationDetails?.historyOmitted?.messages ?? 0).toBeGreaterThan(0);
    expect(JSON.stringify(r.prompt)).not.toContain('Earlier line 0:');
    const messages = messagesOf(r);
    const questionAt = messages.findIndex((message) => message.role === 'user' && message.content === QUESTION);
    expect(questionAt).toBeGreaterThan(0);
    expect(messages[questionAt - 1].content).toBe(framedMemory);
    expect(messages.slice(questionAt + 1).map((message) => message.role)).toEqual(['assistant', 'tool']);
  });

  it("counts a note sent as a message of its own after the tool result: the note's text and one message's overhead", async () => {
    const noteTokens = await engine.estimateTokenCount(`${APPLICATION_NOTE_FRAME}\n${HOST_NOTE}`, SMALL.modelId);
    const { memoryContextText: _block, ...laterParts } = later;
    // After a tool result the note is one more message: its text and five tokens of overhead.
    expect((await count({ ...laterParts, applicationNote: HOST_NOTE })) - (await count(laterParts))).toBe(noteTokens + 5);
    // In front of a repair prompt it is part of that message: its text alone.
    const repairParts = { ...laterParts, conversationHistory: [{ role: 'user', content: QUESTION }, { role: 'assistant', content: 'At some point.' }, { role: 'user', content: 'Answer with a time.' }] };
    expect((await count({ ...repairParts, applicationNote: HOST_NOTE })) - (await count(repairParts))).toBe(noteTokens);
  });

  it("counts what a contextual element's user text adds on a later call: its own message, and the blank line that joins the note to it on a provider that takes one string", async () => {
    const augmentation = 'Answer in one sentence.';
    const context = {
      ...baseExecutionContext,
      activePersona: {
        ...(baseExecutionContext.activePersona as object),
        contextualPromptElements: [{ id: 'one-sentence', type: ContextualElementType.USER_PROMPT_AUGMENTATION, content: augmentation, criteria: {} }],
      },
    } as never as PromptExecutionContext;
    const on = (providerId: string): ModelTargetInfo => ({ ...SMALL, providerId });
    const fixedOn = (components: Record<string, unknown>, model: ModelTargetInfo, ctx: PromptExecutionContext) =>
      engine.estimateFixedPromptTokens(components as never, model, ctx);
    const { memoryContextText: _block, ...laterParts } = later;
    const elementTokens = await engine.estimateTokenCount(augmentation, SMALL.modelId);
    // The element's text is a user message of its own after the tool result: its text and one message's overhead.
    expect((await fixedOn(laterParts, on('openai'), context)) - (await fixedOn(laterParts, on('openai'), baseExecutionContext))).toBe(elementTokens + 5);
    // A host note rides that message. On a provider that takes one string the two are joined with a blank line, which
    // is one token more than on a provider that sends the note as a text part of its own.
    const withNote = { ...laterParts, applicationNote: HOST_NOTE };
    expect((await fixedOn(withNote, on('ollama'), context)) - (await fixedOn(withNote, on('openai'), context))).toBe(1);
    const sent = await build({ ...withNote, memoryContextText: MEMORY }, on('ollama'), context);
    expect(rolesOf(sent)).toEqual(['system', 'user', 'user', 'assistant', 'tool', 'user']);
    expect(messagesOf(sent)[5].content).toBe(`${APPLICATION_NOTE_FRAME}\n${HOST_NOTE}\n\n${augmentation}`);
    // The same blank line in front of a repair prompt.
    const repairParts = { ...laterParts, applicationNote: HOST_NOTE, conversationHistory: [{ role: 'user', content: QUESTION }, { role: 'assistant', content: 'At some point.' }, { role: 'user', content: 'Answer with a time.' }] };
    expect((await fixedOn(repairParts, on('ollama'), baseExecutionContext)) - (await fixedOn(repairParts, on('openai'), baseExecutionContext))).toBe(1);
  });

  it('a block sized to what the fixed parts leave fits the built prompt, host note included, and a larger one does not', async () => {
    // About 3,000 tokens of tool result on the 4,000-token model, and a host note that is a message of its own.
    const bigRound = [toolRound[0], { ...toolRound[1], content: 'Timetable row. '.repeat(760) }];
    const { memoryContextText: _block, ...parts } = { ...later, conversationHistory: [{ role: 'user', content: QUESTION }, ...bigRound], applicationNote: HOST_NOTE };
    const room = 4000 - (await count(parts));
    expect(room).toBeGreaterThan(300);
    // A text PromptEngine counts as `tokens` on this model (3.8 characters a token).
    const memoryOf = (tokens: number) => 'm'.repeat(Math.floor(tokens * 3.8));
    const fits = await build({ ...parts, memoryContextText: memoryOf(room) }, SMALL);
    expect(codesOf(fits)).not.toContain('TOKEN_BUDGET_EXCEEDED_POST_OPT');
    expect(rolesOf(fits)).toEqual(['system', 'user', 'user', 'assistant', 'tool', 'user']);
    const over = await build({ ...parts, memoryContextText: memoryOf(room + 2) }, SMALL);
    expect(codesOf(over)).toContain('TOKEN_BUDGET_EXCEEDED_POST_OPT');
  });

  it('charges no text separator when a later note rides an image-only message', async () => {
    const image = { type: 'image_url', image_url: { url: 'https://example.test/ferry.png' } };
    const parts = {
      ...later,
      applicationNote: HOST_NOTE,
      currentTurnMessageCount: 4,
      conversationHistory: [...later.conversationHistory, { role: 'user', content: [image] }],
    };
    const ollama = { ...SMALL, providerId: 'ollama' };
    const sent = await build(parts, ollama);
    expect(messagesOf(sent).at(-1)?.content).toEqual([
      { type: 'text', text: `${APPLICATION_NOTE_FRAME}\n${HOST_NOTE}` },
      image,
    ]);
    const noteTokens = await engine.estimateTokenCount(`${APPLICATION_NOTE_FRAME}\n${HOST_NOTE}`, ollama.modelId);
    const withNote = await engine.estimateFixedPromptTokens(parts as never, ollama, baseExecutionContext);
    const withoutNote = await engine.estimateFixedPromptTokens({ ...parts, applicationNote: undefined } as never, ollama, baseExecutionContext);
    expect(withNote - withoutNote).toBe(noteTokens);
  });

  it('a note whose retrieved text the budget step removed is not sent, and is not counted', async () => {
    // A memory block as large as the whole retrieved-context share leaves the other context nothing.
    const memory = 'm'.repeat(Math.floor(820 * 3.8));
    const r = await build({ ...later, memoryContextText: memory, retrievedContext: RAG_SHORT }, SMALL);
    expect(r.modificationDetails?.removedComponents).toContain('retrievedContext');
    expect(rolesOf(r)).toEqual(['system', 'user', 'user', 'assistant', 'tool']);
    expect(JSON.stringify(r.prompt)).not.toContain(RAG_SHORT);
    expect(codesOf(r)).not.toContain('TOKEN_BUDGET_EXCEEDED_POST_OPT');
  });
});
