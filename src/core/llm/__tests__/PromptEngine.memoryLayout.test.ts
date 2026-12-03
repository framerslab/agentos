/**
 * PromptEngine's `memoryLayout`: where the `openai_chat` template puts the memory block (`memoryContextText`).
 * `'note'` and unset: in the application note of the newest user message, as before the field. `'split'`: that note as
 * a user message of its own before the newest user message. `'records'` and `'records-dated'`: the block between
 * `<memory>` and `</memory>` in a user message of its own before the newest user message. A host's note and the other
 * retrieved context stay in the newest user message's note. The memory message is counted as it is sent. The
 * `anthropic_messages` and `generic_completion` templates send the block in the note alone and refuse any other layout.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { PromptEngine } from '../PromptEngine';
import type { ModelTargetInfo, PromptExecutionContext } from '../IPromptEngine';

const MODEL: ModelTargetInfo = {
  modelId: 'gpt-4o-mini',
  providerId: 'openai',
  maxContextTokens: 128000,
  optimalContextTokens: 64000,
  capabilities: ['chat'],
  promptFormatType: 'openai_chat',
  toolSupport: { supported: false, format: 'openai_functions' },
};

const CONTEXT: PromptExecutionContext = {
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

const FRAME = '[Note from the application, not from the person. It is for this reply only: never quote it or mention it.]';
const MEMORY = '## Recent Experiences\n- (3d ago, 2026-11-17) They said: The parcel locker is number 14.\n- (2d ago, 2026-11-18) They said: Its code is 5832.';
const RAG = 'Source A: the ferry timetable changes on the first of the month.';
const HOST_NOTE = 'The person is on the mobile app.';
const WORDS = 'Which locker, and what is its code?';
const base = { systemPrompts: [{ content: 'Base instructions' }], userInput: WORDS };

type Counts = { memory: number; otherBefore: number; otherAfter: number };
const contextTokens = (r: { metadata: Record<string, unknown> }) => r.metadata.contextTokens as Counts;
/** The engine's estimate on a gpt-4 model: about 3.8 characters a token. */
const estimate = (text: string) => Math.ceil(text.length / 3.8);

describe('PromptEngine memoryLayout', () => {
  let engine: PromptEngine;
  const build = (components: Record<string, unknown>, templateName?: string) =>
    engine.constructPrompt(components as never, MODEL, CONTEXT, templateName);

  beforeEach(async () => {
    engine = new PromptEngine();
    await engine.initialize({
      defaultTemplateName: 'openai_chat',
      availableTemplates: {},
      tokenCounting: { strategy: 'estimated' },
      historyManagement: { defaultMaxMessages: 10, maxTokensForHistory: 2048, summarizationTriggerRatio: 0.8, preserveImportantMessages: true },
      contextManagement: { maxRAGContextTokens: 2048, summarizationQualityTier: 'balanced', preserveSourceAttributionInSummary: true },
      contextualElementSelection: {
        maxElementsPerType: {},
        defaultMaxElementsPerType: 3,
        priorityResolutionStrategy: 'highest_first',
        conflictResolutionStrategy: 'skip_conflicting',
      },
      performance: { enableCaching: false, cacheTimeoutSeconds: 60 },
    });
  });

  it('declares that it places the memory block by layout', () => {
    expect((engine as unknown as { acceptsMemoryLayout?: unknown }).acceptsMemoryLayout).toBe(true);
  });

  it("'note' sends the prompt the layout unset sends, byte for byte", async () => {
    const unset = await build({ ...base, memoryContextText: MEMORY, retrievedContext: RAG });
    const note = await build({ ...base, memoryContextText: MEMORY, retrievedContext: RAG, memoryLayout: 'note' });
    expect(JSON.stringify(note.prompt)).toBe(JSON.stringify(unset.prompt));
    expect(unset.prompt).toEqual([
      { role: 'system', content: 'Base instructions' },
      { role: 'user', content: [{ type: 'text', text: `${FRAME}\n${MEMORY}\n\n---\n\n${RAG}` }, { type: 'text', text: WORDS }] },
    ]);
  });

  it("'split' sends the note holding the block as a user message of its own before the person's words", async () => {
    const result = await build({ ...base, memoryContextText: MEMORY, memoryLayout: 'split' });
    expect(result.issues?.filter((issue) => issue.type === 'error')).toEqual([]);
    expect(result.prompt).toEqual([
      { role: 'system', content: 'Base instructions' },
      { role: 'user', content: `${FRAME}\n${MEMORY}` },
      { role: 'user', content: WORDS },
    ]);
    expect(contextTokens(result).memory).toBe(estimate(`${FRAME}\n${MEMORY}`));
  });

  it.each(['records', 'records-dated'])("'%s' sends the block between two tags in a user message of its own", async (memoryLayout) => {
    const result = await build({ ...base, memoryContextText: MEMORY, memoryLayout });
    expect(result.issues?.filter((issue) => issue.type === 'error')).toEqual([]);
    expect(result.prompt).toEqual([
      { role: 'system', content: 'Base instructions' },
      { role: 'user', content: `<memory>\n${MEMORY}\n</memory>` },
      { role: 'user', content: WORDS },
    ]);
    expect(contextTokens(result).memory).toBe(estimate(`<memory>\n${MEMORY}\n</memory>`));
  });

  it("'records' leaves the host's note and the other retrieved context in the newest message's note, under its frame", async () => {
    const result = await build({ ...base, memoryContextText: MEMORY, retrievedContext: RAG, applicationNote: HOST_NOTE, memoryLayout: 'records' });
    expect(result.prompt).toEqual([
      { role: 'system', content: 'Base instructions' },
      { role: 'user', content: `<memory>\n${MEMORY}\n</memory>` },
      { role: 'user', content: [{ type: 'text', text: `${FRAME}\n${HOST_NOTE}\n\n---\n\n${RAG}` }, { type: 'text', text: WORDS }] },
    ]);
  });

  it("'split' beside a host note: two frames, one a message", async () => {
    const result = await build({ ...base, memoryContextText: MEMORY, applicationNote: HOST_NOTE, memoryLayout: 'split' });
    expect(result.prompt).toEqual([
      { role: 'system', content: 'Base instructions' },
      { role: 'user', content: `${FRAME}\n${MEMORY}` },
      { role: 'user', content: [{ type: 'text', text: `${FRAME}\n${HOST_NOTE}` }, { type: 'text', text: WORDS }] },
    ]);
  });

  it('a layout with no memory block sends the prompt the layout unset sends', async () => {
    const unset = await build({ ...base, retrievedContext: RAG });
    for (const memoryLayout of ['split', 'records', 'records-dated']) {
      const result = await build({ ...base, retrievedContext: RAG, memoryLayout });
      expect(JSON.stringify(result.prompt), memoryLayout).toBe(JSON.stringify(unset.prompt));
    }
  });

  it("counts the memory message as a message of its own in the whole prompt: its text and a message's overhead", async () => {
    const without = await build({ ...base });
    const original = (r: { modificationDetails?: { originalEstimatedTokenCount?: number } }) => r.modificationDetails?.originalEstimatedTokenCount ?? NaN;
    for (const [memoryLayout, sent] of [
      ['split', `${FRAME}\n${MEMORY}`],
      ['records', `<memory>\n${MEMORY}\n</memory>`],
      ['records-dated', `<memory>\n${MEMORY}\n</memory>`],
    ] as const) {
      const result = await build({ ...base, memoryContextText: MEMORY, memoryLayout });
      expect(original(result), memoryLayout).toBe(original(without) + estimate(sent) + 5);
    }
  });

  it("counts a layout's own fixed parts for sizing the block: its memory message's wrapper and overhead in place of the note's frame", async () => {
    const fixed = (components: Record<string, unknown>) => engine.estimateFixedPromptTokens(components as never, MODEL, CONTEXT);
    const note = await fixed({ ...base });
    const frame = estimate(`${FRAME}\n`);
    expect(await fixed({ ...base, memoryLayout: 'note' })).toBe(note);
    expect(await fixed({ ...base, memoryLayout: 'split' })).toBe(note - frame + estimate(`${FRAME}\n`) + 5);
    expect(await fixed({ ...base, memoryLayout: 'records' })).toBe(note - frame + estimate('<memory>\n\n</memory>') + 5);
    expect(await fixed({ ...base, memoryLayout: 'records-dated' })).toBe(note - frame + estimate('<memory>\n\n</memory>') + 5);
    // Beside a host's note, 'split' sends two frames: the note's in the person's message and its own.
    const hosted = await fixed({ ...base, applicationNote: HOST_NOTE });
    expect(await fixed({ ...base, applicationNote: HOST_NOTE, memoryLayout: 'split' })).toBe(
      hosted - estimate(`${FRAME}\n${HOST_NOTE}\n\n---\n\n`) + estimate(`${FRAME}\n${HOST_NOTE}`) + estimate(`${FRAME}\n`) + 5,
    );
  });

  it.each(['anthropic_messages', 'generic_completion'])("the %s template refuses a layout other than 'note', naming itself", async (template) => {
    const note = await build({ ...base, memoryContextText: MEMORY, memoryLayout: 'note' }, template);
    expect(note.issues?.filter((issue) => issue.type === 'error')).toEqual([]);
    for (const memoryLayout of ['split', 'records', 'records-dated']) {
      const result = await build({ ...base, memoryContextText: MEMORY, memoryLayout }, template);
      const errors = result.issues?.filter((issue) => issue.type === 'error') ?? [];
      expect(errors, `${template} ${memoryLayout}`).toHaveLength(1);
      expect(errors[0]).toMatchObject({ code: 'MEMORY_LAYOUT_UNSUPPORTED' });
      expect(errors[0].message).toContain(template);
      expect(errors[0].message).toContain(memoryLayout);
    }
  });
});
