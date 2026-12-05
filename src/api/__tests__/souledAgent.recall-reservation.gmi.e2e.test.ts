/**
 * A souled agent of the GMI runtime with cognitive memory on sends each model call of a turn two recalls: the mind's
 * memory block, which the GMI sizes, and the soul's wiki recall, a `<memory_recall>` message the runtime's
 * `beforeModelCall` adds after the GMI builds the prompt. A later call of the turn reserves that message, so a tool
 * result that leaves the mind's block no room beside it gets a smaller block, and the request fits the model.
 *
 * End to end over the real souledAgent(), gmi(), GMI, cognitive memory manager, Memory store and Brain; only the
 * OpenAI provider class is stubbed (helpers/stubProviders.ts), at its module boundary. The stub model counts four
 * characters a token.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({ OpenAIProvider: (await import('./helpers/stubProviders')).stubProviderClass('openai') }));
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { souledAgent, type SouledAgentOptions } from '../souledAgent';
import type { MemoryRecallCapture } from '../../cognition/memory/retrieval/recall/capture';
import type { ChatMessage } from '../../core/llm/providers/IProvider';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry';
import { reply, script } from './helpers/stubProviders';

/** The model's context, in tokens. */
const WINDOW = 8_000;
/** The frame line the mind's memory message opens with. A smaller rendering may leave the assembler's preamble out. */
const FRAME = '[Note from the application, not from the person. It is for this reply only: never quote it or mention it.]';
const STATEMENTS = [
  'We packed the camping stove into the parcel locker at the downtown station on Monday.',
  'The downtown station parcel locker code for the camping stove is 5832.',
  'Which parcel locker holds the camping stove? Locker 14 at the downtown station, code 5832.',
];
const QUESTION = 'Which parcel locker holds the camping stove, and what is its code?';

let n = 0;
const dirs: string[] = [];

beforeEach(() => {
  globalLLMProviderHealth.reset();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** The texts of a message: its one string, or the text of each of its text parts. */
function textsOf(message: ChatMessage): string[] {
  const content = message.content as unknown;
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? [(part as { text: string }).text] : []));
}

/** The mind's memory block of a request: the text that opens with the frame line; '' when there is none. */
const mindBlockOf = (messages: readonly ChatMessage[]): string =>
  messages.flatMap(textsOf).find((text) => text.startsWith(`${FRAME}\n`)) ?? '';

/** What one question's turn gave. */
interface Turn {
  /** The question's requests, in order. */
  calls: ChatMessage[][];
  /** The turn's memory record. */
  capture: MemoryRecallCapture;
}

/**
 * A new souled agent whose soul holds one operator page about the stove, `pageNote` its last line, with one tool that
 * answers `toolOutput`. One session files {@link STATEMENTS}, clears its history and asks {@link QUESTION}; the model
 * asks for the tool once, then answers.
 */
async function ask(pageNote: string, toolOutput: string): Promise<Turn> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'souled-recall-reservation-'));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, 'SOUL.md'), '---\nname: Aria\nagentId: aria-1\n---\nYou are Aria.');
  fs.mkdirSync(path.join(dir, 'memory', 'concepts'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'memory', 'concepts', 'stove.md'),
    `---\nid: concepts/stove\ntype: concept\nsummary: The camping stove locker\n---\nThe camping stove sits in a parcel locker at the downtown station. ${pageNote}\n`,
  );
  const apiKey = `k-souled-recall-reservation-${++n}`;
  const embeddingKey = `k-souled-recall-reservation-embed-${n}`;
  const s = script('openai', apiKey, {
    window: WINDOW,
    replies: [
      ...STATEMENTS.map((_, i) => reply.text(`Noted ${i + 1}.`)),
      reply.tools([{ id: 'c1', name: 'read_locker_page', args: { id: 'entities/stove' } }]),
      reply.text('Locker 14.'),
    ],
  });
  script('openai', embeddingKey, { replies: [] });
  vi.stubEnv('OPENAI_API_KEY', embeddingKey);
  const a = await souledAgent({
    runtime: 'gmi',
    provider: 'openai',
    model: 'stub-model',
    apiKey,
    fallbackProviders: [],
    soul: dir,
    retention: { traces: 'until-deletion' },
    tombstoneKey: 'k-souled-recall-reservation-tombstones',
    tools: [{
      name: 'read_locker_page',
      description: 'Reads one page of notes about a parcel locker by its id.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      execute: async () => toolOutput,
    }],
    cognition: {
      memory: {
        embedding: { provider: 'openai' },
        recall: { retrieval: 'dense', rerank: 'none', budget: { totalTokens: 1600 }, capture: 'metadata+text' },
      },
      mechanisms: false,
    },
  } as unknown as SouledAgentOptions);
  try {
    const session = a.session('s', { userId: 'u-1' });
    for (const statement of STATEMENTS) await session.send(statement);
    session.clear();
    const asked = s.seen.length;
    const result = (await session.send(QUESTION)) as unknown as Record<string, unknown>;
    return {
      calls: s.seen.slice(asked).map((request) => request.messages),
      capture: result.memoryRecall as MemoryRecallCapture,
    };
  } finally {
    await a.close();
  }
}

describe("a souled agent's later model call beside the soul's wiki recall", () => {
  it("reserves the wiki recall the runtime's hook adds, so a tool result that binds the call gets a smaller mind block", async () => {
    const probe = await ask('Locker note: short.', 'page');
    expect(probe.calls).toHaveLength(2);
    const probeBlock = probe.capture.tokensUsed;
    expect(probeBlock).toBeGreaterThan(100);

    // A tool result that leaves the later call 24 tokens beside the probe's block, then a page whose recall costs about
    // half a block more than the probe's. Only reserving the larger recall can shrink the block.
    const paddingTokens = WINDOW - probe.capture.budget.fixedPromptTokens! - probeBlock - 24;
    const longNote = `Locker note: ${'y'.repeat(Math.floor(probeBlock / 2) * 4)}`;
    const bound = await ask(longNote, 'page' + 'x'.repeat(paddingTokens * 4));

    expect(bound.calls).toHaveLength(2);
    const [first, later] = bound.calls;
    // Both calls carry both recalls.
    for (const call of bound.calls) {
      expect(call.flatMap(textsOf)).toContainEqual(expect.stringContaining('y'.repeat(100)));
      expect(mindBlockOf(call).length).toBeGreaterThan(0);
    }
    expect(later.filter((message) => message.role === 'tool').flatMap(textsOf)).toContainEqual(expect.stringContaining('x'.repeat(100)));
    expect(mindBlockOf(later).length).toBeLessThan(mindBlockOf(first).length);
    expect(bound.capture.budget).toMatchObject({ clampReason: 'fixed_prompt', reassembled: true });
    expect(bound.capture.delivery?.issueCodes).toBeUndefined();
  });
});
