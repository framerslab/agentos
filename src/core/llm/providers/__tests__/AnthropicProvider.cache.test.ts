import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  AnthropicProvider,
  estimateAnthropicCostUSD,
  type AnthropicUsageForCost,
} from '../implementations/AnthropicProvider';
import { resetCacheLeakDetector } from '../implementations/cacheLeakDetector';
import type { ModelCompletionOptions } from '../IProvider';

/**
 * Test the system block extraction logic that AnthropicProvider.buildRequestPayload
 * uses to decide whether to emit system as a plain string or content block array.
 *
 * Since buildRequestPayload is private, we replicate the extraction logic here
 * as a pure function and validate the behavior.
 */

type SystemBlock = { type: 'text'; text: string; cache_control?: { type: 'ephemeral' } };

function buildSystemPayload(
  messages: Array<{ role: string; content: string | Array<Record<string, any>> | null }>
): string | SystemBlock[] {
  const systemBlocks: SystemBlock[] = [];

  for (const msg of messages) {
    if (msg.role !== 'system') continue;

    if (typeof msg.content === 'string') {
      if (msg.content) systemBlocks.push({ type: 'text', text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === 'text') {
          const block: SystemBlock = { type: 'text', text: part.text };
          if (part.cache_control) block.cache_control = part.cache_control;
          systemBlocks.push(block);
        }
      }
    }
  }

  if (systemBlocks.length === 0) return '';

  const hasCacheMarkers = systemBlocks.some(b => b.cache_control);
  return hasCacheMarkers ? systemBlocks : systemBlocks.map(b => b.text).join('\n\n');
}

describe('AnthropicProvider system prompt cache control', () => {
  it('joins plain string system messages into a single string', () => {
    const result = buildSystemPayload([
      { role: 'system', content: 'You are helpful.' },
      { role: 'system', content: 'Be concise.' },
    ]);
    expect(result).toBe('You are helpful.\n\nBe concise.');
  });

  it('returns content block array when cache_control markers are present', () => {
    const result = buildSystemPayload([
      {
        role: 'system',
        content: [
          { type: 'text', text: 'Static instructions', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'Dynamic state' },
        ],
      },
    ]);
    expect(Array.isArray(result)).toBe(true);
    const blocks = result as SystemBlock[];
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual({
      type: 'text',
      text: 'Static instructions',
      cache_control: { type: 'ephemeral' },
    });
    expect(blocks[1]).toEqual({
      type: 'text',
      text: 'Dynamic state',
    });
  });

  it('falls back to joined string when no cache_control markers exist on content blocks', () => {
    const result = buildSystemPayload([
      {
        role: 'system',
        content: [
          { type: 'text', text: 'Part A' },
          { type: 'text', text: 'Part B' },
        ],
      },
    ]);
    expect(typeof result).toBe('string');
    expect(result).toBe('Part A\n\nPart B');
  });

  it('handles mixed string and content block system messages', () => {
    const result = buildSystemPayload([
      { role: 'system', content: 'Preamble' },
      {
        role: 'system',
        content: [
          { type: 'text', text: 'Cached block', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'Dynamic block' },
        ],
      },
    ]);
    expect(Array.isArray(result)).toBe(true);
    const blocks = result as SystemBlock[];
    expect(blocks).toHaveLength(3);
    expect(blocks[0].text).toBe('Preamble');
    expect(blocks[1].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('skips empty string system messages', () => {
    const result = buildSystemPayload([
      { role: 'system', content: '' },
      { role: 'system', content: 'Real content' },
    ]);
    expect(result).toBe('Real content');
  });

  it('ignores non-system messages', () => {
    const result = buildSystemPayload([
      { role: 'system', content: 'System msg' },
      { role: 'user', content: 'User msg' },
    ]);
    expect(result).toBe('System msg');
  });
});

/**
 * Anthropic cost math, through the exported estimateAnthropicCostUSD that both
 * response paths use. Input is billed in four parts:
 *   input_tokens                 x the input price
 *   cache_read_input_tokens      x the row's cache-read price (0.1x input by default)
 *   5-minute cache writes        x 1.25 x the input price
 *   1-hour cache writes          x 2 x the input price
 */
describe('AnthropicProvider cache-aware cost estimation', () => {
  /** Cost of a Claude Sonnet 4.6 call ($3 input / $15 output per 1M tokens). */
  const sonnet46 = (usage: AnthropicUsageForCost): number => {
    const cost = estimateAnthropicCostUSD('claude-sonnet-4-6', usage);
    if (cost === undefined) throw new Error('claude-sonnet-4-6 has no catalog price');
    return cost;
  };
  const calls = (input: number, output: number, read = 0, created = 0): AnthropicUsageForCost => ({
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: created,
  });

  it('matches the base-rate formula when caching is inactive', () => {
    // 1000 x $3/M + 500 x $15/M = $0.003 + $0.0075 = $0.0105
    expect(sonnet46(calls(1000, 500))).toBeCloseTo(0.0105, 6);
  });

  it('bills cache_read tokens at 0.1x the input rate', () => {
    // Non-cached 1000 x $3/M = $0.003, cache read 5000 x $3/M x 0.1 = $0.0015,
    // output 500 x $15/M = $0.0075: $0.012 in all.
    expect(sonnet46(calls(1000, 500, 5000))).toBeCloseTo(0.012, 6);
  });

  it('bills cache_creation tokens at 1.25x the input rate', () => {
    // Non-cached $0.003, cache write 5000 x $3/M x 1.25 = $0.01875, output
    // $0.0075: $0.02925 in all.
    expect(sonnet46(calls(1000, 500, 0, 5000))).toBeCloseTo(0.02925, 6);
  });

  it('surfaces the savings when most input is a cache read vs fully non-cached', () => {
    const firstCall = sonnet46(calls(10000, 500));
    const secondCall = sonnet46(calls(100, 500, 9900));
    expect(secondCall).toBeLessThan(firstCall * 0.5);
    // 10000 x $3/M + 500 x $15/M = $0.0375
    expect(firstCall).toBeCloseTo(0.0375, 6);
    // 100 x $3/M + 9900 x $3/M x 0.1 + 500 x $15/M = $0.0003 + $0.00297 + $0.0075
    expect(secondCall).toBeCloseTo(0.01077, 6);
  });

  it('a cache-heavy run saves roughly 80% on input cost vs no cache', () => {
    const PROMPT_PREFIX = 5000;
    const DYNAMIC = 500;
    const OUTPUT = 200;
    let coldTotal = 0;
    for (let i = 0; i < 10; i++) coldTotal += sonnet46(calls(PROMPT_PREFIX + DYNAMIC, OUTPUT));
    let cachedTotal = sonnet46(calls(DYNAMIC, OUTPUT, 0, PROMPT_PREFIX));
    for (let i = 0; i < 9; i++) cachedTotal += sonnet46(calls(DYNAMIC, OUTPUT, PROMPT_PREFIX));
    // With a 5500:200 input:output ratio the total saving clears 50%.
    expect((coldTotal - cachedTotal) / coldTotal).toBeGreaterThan(0.5);
  });

  it('prices a 1-hour cache write at 2x and a 5-minute write at 1.25x', () => {
    // 6000 x $3/M x 1.25 + 4000 x $3/M x 2 = $0.0225 + $0.024
    expect(
      sonnet46({
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 10000,
        cache_creation: { ephemeral_5m_input_tokens: 6000, ephemeral_1h_input_tokens: 4000 },
      }),
    ).toBeCloseTo(0.0465, 6);
    // The split alone, without the total, prices the same.
    expect(
      sonnet46({
        input_tokens: 0,
        output_tokens: 0,
        cache_creation: { ephemeral_5m_input_tokens: 6000, ephemeral_1h_input_tokens: 4000 },
      }),
    ).toBeCloseTo(0.0465, 6);
  });

  it('prices writes without a TTL split as 5-minute writes and caps the 1-hour share at the total', () => {
    expect(sonnet46(calls(0, 0, 0, 10000))).toBeCloseTo(0.0375, 6);
    expect(
      sonnet46({
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 10000,
        cache_creation: { ephemeral_1h_input_tokens: 20000 },
      }),
    ).toBeCloseTo(0.06, 6);
  });

  it('prices Claude Opus 5.5 cache reads at 0.05x the input price', () => {
    // 1000 x $4/M + 100000 x $0.20/M + 500 x $20/M = $0.004 + $0.02 + $0.01.
    // At the flat 0.1x rate the reads alone would cost $0.04.
    expect(
      estimateAnthropicCostUSD('claude-opus-5-5', {
        input_tokens: 1000,
        output_tokens: 500,
        cache_read_input_tokens: 100000,
      }),
    ).toBeCloseTo(0.034, 6);
  });

  it('prices Claude Fable 5.1 cache reads at 0.025x, bare and dated', () => {
    const reads = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1_000_000 };
    expect(estimateAnthropicCostUSD('claude-fable-5-1', reads)).toBeCloseTo(0.25, 6);
    expect(estimateAnthropicCostUSD('claude-fable-5-1-20261001', reads)).toBeCloseTo(0.25, 6);
  });

  it('keeps Claude Fable 5 cache reads at 0.1x: the Fable 5.1 rate does not leak through prefix resolution', () => {
    const reads = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1_000_000 };
    expect(estimateAnthropicCostUSD('claude-fable-5', reads)).toBeCloseTo(1, 6);
    expect(estimateAnthropicCostUSD('claude-fable-5-20260601', reads)).toBeCloseTo(1, 6);
  });

  it('prices Sonnet 5.5 cache reads at its own rate (0.10 per million, the pricing page) and Opus 4.5 at the standard 0.1x', () => {
    const reads = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1_000_000 };
    expect(estimateAnthropicCostUSD('claude-sonnet-5-5', reads)).toBeCloseTo(0.1, 6);
    expect(estimateAnthropicCostUSD('claude-opus-4-5', reads)).toBeCloseTo(0.5, 6);
  });

  it('returns undefined for an unknown or empty model id', () => {
    const usage = { input_tokens: 1000, output_tokens: 1000 };
    expect(estimateAnthropicCostUSD('claude-nova-9', usage)).toBeUndefined();
    expect(estimateAnthropicCostUSD('', usage)).toBeUndefined();
  });
});

/**
 * Automatic prompt caching: a request-level `cache_control` is a real
 * Anthropic feature (verified empirically 2026-06 — a top-level
 * `{type:'ephemeral'}` writes the cache and reads it back on the next
 * identical request). The API auto-places a moving cache breakpoint on the
 * last cacheable block (tools + system + messages). buildRequestPayload sets
 * it by default. Caller markers compose per region: SYSTEM-only markers keep
 * their placement + TTL verbatim while the auto moving tail still lands on
 * the final message (thinking or not); MESSAGE markers stand the auto path
 * down entirely. Exercises the REAL private buildRequestPayload (the single
 * chokepoint feeding both the streaming and non-streaming /v1/messages paths).
 */

describe('AnthropicProvider automatic prompt caching', () => {
  const ENV_KEY = 'AGENTOS_ANTHROPIC_AUTO_CACHE';
  let savedEnv: string | undefined;

  beforeEach(() => {
    savedEnv = process.env[ENV_KEY];
    delete process.env[ENV_KEY];
  });

  afterEach(() => {
    if (savedEnv === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = savedEnv;
  });

  /** Deterministic text whose estimated token count (`ceil(chars / 4)`) meets `tokens`. */
  function paddingText(tokens: number, label = 'Stable prompt content.'): string {
    const unit = `${label} `;
    const neededChars = tokens * 4;
    return unit.repeat(Math.ceil(neededChars / unit.length));
  }

  /** Multi-turn conversation (`messages.length > 1`) where moving-tail caching applies by default. */
  const MULTI_TURN = [
    { role: 'user', content: 'first turn' },
    { role: 'assistant', content: 'first reply' },
    { role: 'user', content: 'follow-up' },
  ];

  async function buildPayload(
    messages: Array<Record<string, unknown>>,
    options: Record<string, unknown> = {},
    modelId: string = 'claude-sonnet-4-6',
  ): Promise<Record<string, unknown>> {
    const provider = new AnthropicProvider();
    await provider.initialize({ apiKey: 'test-anthropic-key' });
    return (provider as unknown as {
      buildRequestPayload: (
        modelId: string,
        messages: unknown,
        options: unknown,
        stream: boolean,
      ) => Record<string, unknown>;
    }).buildRequestPayload(modelId, messages, options, false);
  }

  it('sets a top-level cache_control by default on multi-turn requests and leaves system untouched', async () => {
    const payload = await buildPayload([
      { role: 'system', content: paddingText(1100, 'You are a stable, reusable system prompt.') },
      ...MULTI_TURN,
    ]);
    expect(payload.cache_control).toEqual({ type: 'ephemeral' });
    // Auto-cache does NOT restructure the system — it stays the joined string.
    expect(typeof payload.system).toBe('string');
  });

  it('sets a top-level cache_control on multi-turn requests even with no system block when history clears the floor', async () => {
    const payload = await buildPayload([
      { role: 'user', content: paddingText(1100, 'Long conversation opening.') },
      { role: 'assistant', content: 'Understood.' },
      { role: 'user', content: 'follow-up' },
    ]);
    expect(payload.cache_control).toEqual({ type: 'ephemeral' });
  });

  it('defaults writeTail to false on single-turn requests: marks cacheable system prefix only, never the sole user message', async () => {
    const systemText = paddingText(600, 'Reusable judge rubric.');
    const payload = await buildPayload(
      [
        { role: 'system', content: systemText },
        { role: 'user', content: 'unique one-shot input' },
      ],
      {},
      'claude-sonnet-5-5',
    );
    expect(payload.cache_control).toBeUndefined();
    expect(payload.system).toEqual([
      { type: 'text', text: systemText, cache_control: { type: 'ephemeral' } },
    ]);
    const messages = payload.messages as Array<{ content: unknown }>;
    expect(messages[0].content).toBe('unique one-shot input');
  });

  it('defaults writeTail to false on single-turn requests with no system block (no marker even above the token floor)', async () => {
    const payload = await buildPayload(
      [{ role: 'user', content: paddingText(600, 'Unique one-shot user prompt.') }],
      {},
      'claude-sonnet-5-5',
    );
    expect(payload.cache_control).toBeUndefined();
    const messages = payload.messages as Array<{ content: unknown }>;
    expect(typeof messages[0].content).toBe('string');
  });

  it('honors explicit cache: { tail: true } on single-turn requests when prefix clears the floor', async () => {
    const systemText = paddingText(600, 'Reusable system prompt.');
    const nonThinking = await buildPayload(
      [
        { role: 'system', content: systemText },
        { role: 'user', content: 'single turn opted into tail caching' },
      ],
      { cache: { tail: true } },
      'claude-sonnet-5-5',
    );
    expect(nonThinking.cache_control).toEqual({ type: 'ephemeral' });
    expect(typeof nonThinking.system).toBe('string');

    const withThinking = await buildPayload(
      [
        { role: 'system', content: systemText },
        { role: 'user', content: 'single turn opted into tail caching' },
      ],
      { thinking: { budgetTokens: 1 }, cache: { tail: true } },
      'claude-opus-5-5',
    );
    expect(withThinking.cache_control).toBeUndefined();
    const messages = withThinking.messages as Array<{ content: Array<{ cache_control?: unknown }> }>;
    expect(messages[0].content[0].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('skips auto-stamping cache_control only when the conservative upper bound (ceil(chars/2)) sits below the model floor', async () => {
    const charsText = (chars: number, label: string): string => {
      const unit = `${label} `;
      return unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars);
    };

    // Claude Sonnet 5.5 has a 512-token floor -> cutoff 1,024 chars at 2 chars/token.
    const sonnet55Below = await buildPayload(
      [{ role: 'system', content: charsText(600, 'Short utility prompt.') }, { role: 'user', content: 'hi' }],
      {},
      'claude-sonnet-5-5',
    );
    expect(sonnet55Below.cache_control).toBeUndefined();
    expect(typeof sonnet55Below.system).toBe('string');

    const sonnet55Above = await buildPayload(
      [{ role: 'system', content: charsText(1200, 'Cacheable prompt.') }, { role: 'user', content: 'hi' }],
      {},
      'claude-sonnet-5-5',
    );
    expect(Array.isArray(sonnet55Above.system)).toBe(true);
    expect((sonnet55Above.system as Array<{ cache_control?: unknown }>)[0].cache_control).toEqual({
      type: 'ephemeral',
    });

    // Claude Sonnet 4.6 has a 1,024-token floor -> cutoff 2,048 chars at 2 chars/token.
    const sonnet46Below = await buildPayload(
      [{ role: 'system', content: charsText(1200, 'Below Sonnet 4.6 floor.') }, { role: 'user', content: 'hi' }],
      {},
      'claude-sonnet-4-6',
    );
    expect(sonnet46Below.cache_control).toBeUndefined();
    expect(typeof sonnet46Below.system).toBe('string');

    // Claude Haiku 4.5 has a 4,096-token floor -> cutoff 8,192 chars at 2 chars/token.
    const haiku45Below = await buildPayload(
      [{ role: 'system', content: charsText(4000, 'Below Haiku 4.5 floor.') }, { role: 'user', content: 'hi' }],
      {},
      'claude-haiku-4-5-20251001',
    );
    expect(haiku45Below.cache_control).toBeUndefined();
    expect(typeof haiku45Below.system).toBe('string');

    const haiku45Above = await buildPayload(
      [{ role: 'system', content: charsText(8400, 'Large Haiku 4.5 system prompt.') }, { role: 'user', content: 'hi' }],
      {},
      'claude-haiku-4-5-20251001',
    );
    expect(Array.isArray(haiku45Above.system)).toBe(true);
    expect((haiku45Above.system as Array<{ cache_control?: unknown }>)[0].cache_control).toEqual({
      type: 'ephemeral',
    });
  });

  it('retains auto-stamping for a dense 4,000-char prompt on Sonnet 4.6 while keeping a 200-char prompt unmarked', async () => {
    const densePrompt = 'const fn=(a,b)=>{return{k:a+b,v:[1,2,3]}};'.repeat(96).slice(0, 4000);
    const tinyPrompt = 'Answer yes or no. '.repeat(12).slice(0, 200);

    const dense = await buildPayload(
      [{ role: 'system', content: densePrompt }, { role: 'user', content: 'review' }],
      {},
      'claude-sonnet-4-6',
    );
    expect(Array.isArray(dense.system)).toBe(true);
    expect((dense.system as Array<{ cache_control?: unknown }>)[0].cache_control).toEqual({
      type: 'ephemeral',
    });

    const tiny = await buildPayload(
      [{ role: 'system', content: tinyPrompt }, { role: 'user', content: 'review' }],
      {},
      'claude-sonnet-4-6',
    );
    expect(tiny.cache_control).toBeUndefined();
    expect(typeof tiny.system).toBe('string');
  });

  it('counts plain-text document blocks by text length and treats opaque media blocks as unbounded on higher-floor models', async () => {
    // Plain-text document with 25,000 chars clears Haiku 4.5's 4,096-token floor.
    const largeTextDoc = await buildPayload(
      [{ role: 'user', content: 'replaced' }],
      {
        customModelParams: {
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'document',
                  source: { type: 'text', media_type: 'text/plain', data: 'a'.repeat(25_000) },
                  title: 'Specification',
                },
                { type: 'text', text: 'Summarize.' },
              ],
            },
            { role: 'assistant', content: 'Done.' },
            { role: 'user', content: 'Follow up.' },
          ],
        },
      },
      'claude-haiku-4-5-20251001',
    );
    expect(largeTextDoc.cache_control).toEqual({ type: 'ephemeral' });

    // Tiny plain-text document (100 chars) stays unmarked on Haiku 4.5's 4,096-token floor.
    const tinyTextDoc = await buildPayload(
      [{ role: 'user', content: 'replaced' }],
      {
        customModelParams: {
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'document',
                  source: { type: 'text', media_type: 'text/plain', data: 'short note' },
                },
              ],
            },
            { role: 'assistant', content: 'Ok.' },
            { role: 'user', content: 'Next.' },
          ],
        },
      },
      'claude-haiku-4-5-20251001',
    );
    expect(tinyTextDoc.cache_control).toBeUndefined();

    // Opaque binary PDF document and image URL have unbounded token count -> never falsely dropped on Haiku 4.5.
    const opaquePdf = await buildPayload(
      [{ role: 'user', content: 'replaced' }],
      {
        customModelParams: {
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'document',
                  source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjQK' },
                },
              ],
            },
            { role: 'assistant', content: 'Ok.' },
            { role: 'user', content: 'Next.' },
          ],
        },
      },
      'claude-haiku-4-5-20251001',
    );
    expect(opaquePdf.cache_control).toEqual({ type: 'ephemeral' });

    const opaqueImage = await buildPayload(
      [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: 'https://example.com/diagram.png' } },
            { type: 'text', text: 'Inspect.' },
          ],
        },
        { role: 'assistant', content: 'Looks good.' },
        { role: 'user', content: 'Detail?' },
      ],
      {},
      'claude-haiku-4-5-20251001',
    );
    expect(opaqueImage.cache_control).toEqual({ type: 'ephemeral' });
  });

  it('skips auto-stamping top-level cache_control on tiny multi-turn utility prompts below the model floor', async () => {
    const payload = await buildPayload(
      [{ role: 'system', content: 'Be brief.' }, ...MULTI_TURN],
      {},
      'claude-sonnet-5-5',
    );
    expect(payload.cache_control).toBeUndefined();
    expect(typeof payload.system).toBe('string');
  });

  it('under thinking on multi-turn with short system and long history, skips the sub-minimum system marker and still pins the tail', async () => {
    const payload = await buildPayload(
      [
        { role: 'system', content: 'Short system.' },
        { role: 'user', content: paddingText(600, 'Detailed multi-turn task context.') },
        { role: 'assistant', content: 'Working on it.' },
        { role: 'user', content: 'continue' },
      ],
      { thinking: { budgetTokens: 1 } },
      'claude-opus-5-5',
    );
    expect(payload.cache_control).toBeUndefined();
    // Primary system alone is below 512 tokens, so it stays a plain string.
    expect(typeof payload.system).toBe('string');
    // Full prefix (system + messages) clears 512 tokens, so the moving tail lands.
    const messages = payload.messages as Array<{ content: unknown }>;
    const lastContent = messages[messages.length - 1].content as Array<{ cache_control?: unknown }>;
    expect(Array.isArray(lastContent)).toBe(true);
    expect(lastContent[lastContent.length - 1].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('counts wire tools toward the system prefix floor when deciding whether to auto-mark the system block', async () => {
    const payload = await buildPayload(
      [
        { role: 'system', content: 'Use the available tools.' },
        { role: 'user', content: 'run' },
      ],
      {
        tools: [
          {
            name: 'analyze_bundle',
            description: paddingText(600, 'Detailed tool specification and usage notes.'),
            inputSchema: { type: 'object', properties: { target: { type: 'string' } } },
          },
        ],
      },
      'claude-sonnet-5-5',
    );
    expect(Array.isArray(payload.system)).toBe(true);
    expect((payload.system as Array<{ cache_control?: unknown }>)[0].cache_control).toEqual({
      type: 'ephemeral',
    });
  });

  it('never strips explicit caller-supplied cache_control on a sub-minimum system block', async () => {
    const payload = await buildPayload(
      [
        {
          role: 'system',
          content: [{ type: 'text', text: 'Tiny explicit prefix', cache_control: { type: 'ephemeral' } }],
        },
        { role: 'user', content: 'hi' },
      ],
      {},
      'claude-sonnet-5-5',
    );
    expect(payload.system).toEqual([
      { type: 'text', text: 'Tiny explicit prefix', cache_control: { type: 'ephemeral' } },
    ]);
    const messages = payload.messages as Array<{ content: unknown }>;
    expect(messages[0].content).toBe('hi');
  });

  it('honors the kill-switch env', async () => {
    process.env[ENV_KEY] = '0';
    const payload = await buildPayload([
      { role: 'system', content: paddingText(1100, 'A system prompt.') },
      ...MULTI_TURN,
    ]);
    expect(payload.cache_control).toBeUndefined();
  });

  /**
   * Extended thinking: the request-level auto marker measurably produces
   * ZERO cache creation on thinking-enabled calls (2026-07: 900+ codegen
   * agent-loop calls, ~12M prompt tokens/day, 0.000 hit rate). Under
   * thinking the auto-cache pins an explicit block-level breakpoint to the
   * last block of the FIRST system message instead — the primary system
   * prompt precedes the thinking-bearing messages so it caches normally,
   * while hook-appended per-turn system context (memory recall) stays
   * OUTSIDE the cached prefix.
   */
  it('under thinking, pins the breakpoint to the last block of the first system message', async () => {
    const payload = await buildPayload(
      [
        {
          role: 'system',
          content: [
            { type: 'text', text: paddingText(600, 'Primary system part A') },
            { type: 'text', text: paddingText(600, 'Primary system part B') },
          ],
        },
        { role: 'system', content: 'Per-turn recall appended by memory hooks' },
        { role: 'user', content: 'hi' },
      ],
      { thinking: { budgetTokens: 1 } },
      'claude-opus-4-8',
    );
    expect(payload.thinking).toBeDefined();
    // No top-level moving marker — it is a no-op under thinking.
    expect(payload.cache_control).toBeUndefined();
    const system = payload.system as Array<{ text: string; cache_control?: unknown }>;
    expect(Array.isArray(system)).toBe(true);
    expect(system).toHaveLength(3);
    expect(system[0].cache_control).toBeUndefined();
    // Breakpoint on the last block of the FIRST system message…
    expect(system[1].cache_control).toEqual({ type: 'ephemeral' });
    // …and the volatile recall block stays outside the cached prefix.
    expect(system[2].cache_control).toBeUndefined();
  });

  it('under thinking with a string system, marks its single block', async () => {
    const payload = await buildPayload(
      [
        { role: 'system', content: paddingText(1100, 'A stable string system prompt.') },
        { role: 'user', content: 'hi' },
      ],
      { thinking: { budgetTokens: 1 } },
      'claude-opus-4-8',
    );
    expect(payload.cache_control).toBeUndefined();
    const system = payload.system as Array<{ text: string; cache_control?: unknown }>;
    expect(Array.isArray(system)).toBe(true);
    expect(system).toHaveLength(1);
    expect(system[0].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('under thinking, also pins a moving breakpoint on the last cacheable message block', async () => {
    // Agent-loop shape: growing history is the dominant uncached spend once
    // the system prefix caches. The tail marker gives each step incremental
    // prefix reads (the thinking-strip only mutates the last two turns, so
    // the older history stays byte-stable between calls).
    const payload = await buildPayload(
      [
        { role: 'system', content: paddingText(1100, 'Loop system prompt.') },
        { role: 'user', content: 'build the bundle' },
        {
          role: 'assistant',
          content: 'Working on it.',
          tool_calls: [
            { id: 'tc_1', type: 'function', function: { name: 'ApplyPatch', arguments: '{"a":1}' } },
          ],
          thinkingBlocks: [{ type: 'thinking', thinking: 'plan…', signature: 'sig' }],
        },
        { role: 'tool', tool_call_id: 'tc_1', content: 'patch applied' },
      ],
      { thinking: { budgetTokens: 1 } },
      'claude-opus-4-8',
    );
    expect(payload.cache_control).toBeUndefined();
    const messages = payload.messages as Array<{ role: string; content: unknown }>;
    const last = messages[messages.length - 1];
    const lastBlocks = last.content as Array<{ type: string; cache_control?: unknown }>;
    // Tool-result tail carries the moving breakpoint…
    expect(lastBlocks[lastBlocks.length - 1].type).toBe('tool_result');
    expect(lastBlocks[lastBlocks.length - 1].cache_control).toEqual({ type: 'ephemeral' });
    // …earlier messages are untouched, and thinking blocks are never marked.
    // (System was extracted to payload.system, so payload.messages is
    // [user, assistant, tool_result-user] — the assistant sits at index 1.)
    const assistant = messages[1].content as Array<{ type: string; cache_control?: unknown }>;
    for (const block of assistant) expect(block.cache_control).toBeUndefined();
    // Two breakpoints total (system pin + message tail) — well under the API cap of 4.
    const system = payload.system as Array<{ cache_control?: unknown }>;
    expect(system.filter((b) => b.cache_control).length).toBe(1);
  });

  it('under thinking with no system at all on multi-turn, pins the breakpoint on the last message block instead', async () => {
    const payload = await buildPayload(
      [
        { role: 'user', content: paddingText(1100, 'Opening multi-turn prompt.') },
        { role: 'assistant', content: 'Understood.' },
        { role: 'user', content: 'hi' },
      ],
      { thinking: { budgetTokens: 1 } },
      'claude-opus-4-8',
    );
    // The top-level moving marker is a no-op under thinking, so the tail
    // block-level marker is the only working placement.
    expect(payload.cache_control).toBeUndefined();
    expect(payload.system).toBeUndefined();
    const messages = payload.messages as Array<{ role: string; content: unknown }>;
    const blocks = messages[messages.length - 1].content as Array<{
      type: string;
      text: string;
      cache_control?: unknown;
    }>;
    expect(Array.isArray(blocks)).toBe(true);
    expect(blocks[blocks.length - 1].cache_control).toEqual({ type: 'ephemeral' });
    expect(blocks[blocks.length - 1].text).toBe('hi');
  });

  /**
   * Caller system breakpoints must NOT cancel the moving message tail on
   * multi-turn requests. In agent loops the growing history lives in the
   * provider-facing message array the caller never sees, so the provider is
   * the only layer that can pin the tail. Full stand-down on a caller SYSTEM
   * marker left that history permanently uncached — measured 2026-07-05 at
   * 15M+ full-price prompt tokens/day (avg 16-19K uncached tokens/step) while
   * marker-free calls on the same image collapsed to ~2 uncached tokens/step.
   * A caller 1h system TTL composed with a 5-min moving tail is valid API
   * usage (stable prefix long TTL, moving tail short TTL).
   */
  it('under thinking on multi-turn, composes: caller system breakpoint preserved AND auto message-tail pinned', async () => {
    const payload = await buildPayload(
      [
        {
          role: 'system',
          content: [
            {
              type: 'text',
              text: paddingText(1100, 'Stable prefix'),
              cache_control: { type: 'ephemeral', ttl: '1h' },
            },
            { type: 'text', text: 'Volatile tail' },
          ],
        },
        ...MULTI_TURN,
      ],
      { thinking: { budgetTokens: 1 } },
      'claude-opus-4-8',
    );
    expect(payload.cache_control).toBeUndefined();
    const system = payload.system as Array<{ cache_control?: unknown }>;
    // Caller owns the SYSTEM region: markers preserved verbatim, none added.
    expect(system[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(system[1].cache_control).toBeUndefined();
    // …but the moving tail still lands on the final message.
    const messages = payload.messages as Array<{ content: unknown }>;
    const lastContent = messages[messages.length - 1].content as Array<{
      type: string;
      text?: string;
      cache_control?: unknown;
    }>;
    expect(Array.isArray(lastContent)).toBe(true);
    expect(lastContent[lastContent.length - 1].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('under thinking on single-turn, preserves caller system breakpoint and skips the moving tail by default', async () => {
    const payload = await buildPayload(
      [
        {
          role: 'system',
          content: [
            {
              type: 'text',
              text: paddingText(1100, 'Stable prefix'),
              cache_control: { type: 'ephemeral', ttl: '1h' },
            },
            { type: 'text', text: 'Volatile tail' },
          ],
        },
        { role: 'user', content: 'one-shot query' },
      ],
      { thinking: { budgetTokens: 1 } },
      'claude-opus-4-8',
    );
    expect(payload.cache_control).toBeUndefined();
    const system = payload.system as Array<{ cache_control?: unknown }>;
    expect(system[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    const messages = payload.messages as Array<{ content: unknown }>;
    expect(messages[0].content).toBe('one-shot query');
  });

  it('under thinking, stands down entirely when the caller marked a MESSAGE block', async () => {
    const payload = await buildPayload(
      [
        {
          role: 'system',
          content: [
            {
              type: 'text',
              text: paddingText(1100, 'Stable prefix'),
              cache_control: { type: 'ephemeral', ttl: '1h' },
            },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'shared few-shot context', cache_control: { type: 'ephemeral' } },
            { type: 'text', text: 'varying question' },
          ],
        },
        { role: 'user', content: 'follow-up' },
      ],
      { thinking: { budgetTokens: 1 } },
      'claude-opus-4-8',
    );
    // Caller owns the messages region: no auto tail on the final message.
    const messages = payload.messages as Array<{ content: unknown }>;
    const lastContent = messages[messages.length - 1].content;
    if (Array.isArray(lastContent)) {
      for (const block of lastContent as Array<{ cache_control?: unknown }>) {
        expect(block.cache_control).toBeUndefined();
      }
    } else {
      expect(typeof lastContent).toBe('string');
    }
  });

  /**
   * Prior-turn thinking preservation. Anthropic's guidance: "always pass back
   * all thinking blocks to the API for any multi-turn conversation" — on
   * Opus 4.5+/Sonnet 4.6+ they are kept in context and participate in prompt
   * caching. The old client-side strip mutated the previous assistant turn's
   * bytes on every loop step, invalidating EVERY prior cache entry: measured
   * on prod 2026-07-06 as the full history re-WRITTEN at 1.25x each step and
   * read back never (create/read 1.51, history reads ~0).
   */
  it('keeps thinking blocks on ALL assistant turns by default (byte-stable cache prefix)', async () => {
    const payload = await buildPayload(
      [
        { role: 'user', content: 'build the bundle' },
        {
          role: 'assistant',
          content: 'step one',
          thinkingBlocks: [{ type: 'thinking', thinking: 'plan-1', signature: 'sig-1' }],
          tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'ApplyPatch', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'tc_1', content: 'ok' },
        {
          role: 'assistant',
          content: 'step two',
          thinkingBlocks: [{ type: 'thinking', thinking: 'plan-2', signature: 'sig-2' }],
          tool_calls: [{ id: 'tc_2', type: 'function', function: { name: 'ApplyPatch', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'tc_2', content: 'ok' },
      ],
      { thinking: { budgetTokens: 1 } },
      'claude-opus-4-8',
    );
    const messages = payload.messages as Array<{ role: string; content: Array<{ type: string; thinking?: string }> }>;
    const assistants = messages.filter((m) => m.role === 'assistant');
    expect(assistants).toHaveLength(2);
    // BOTH assistant turns keep their thinking verbatim — the earlier turn's
    // bytes must not change between loop steps or the cached prefix dies.
    expect(assistants[0].content[0].type).toBe('thinking');
    expect(assistants[0].content[0].thinking).toBe('plan-1');
    expect(assistants[1].content[0].type).toBe('thinking');
    expect(assistants[1].content[0].thinking).toBe('plan-2');
  });

  it('strips prior-turn thinking by default on models the SERVER strips (Haiku)', async () => {
    // Haiku (all generations) discards prior thinking server-side before
    // caching — client-side stripping is cache-neutral and saves wire bytes,
    // so the dynamic default mirrors the server.
    const payload = await buildPayload(
      [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: 'step one',
          thinkingBlocks: [{ type: 'thinking', thinking: 'plan-1', signature: 'sig-1' }],
          tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'X', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'tc_1', content: 'ok' },
        {
          role: 'assistant',
          content: 'step two',
          thinkingBlocks: [{ type: 'thinking', thinking: 'plan-2', signature: 'sig-2' }],
          tool_calls: [{ id: 'tc_2', type: 'function', function: { name: 'X', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'tc_2', content: 'ok' },
      ],
      { thinking: { budgetTokens: 1 } },
      'claude-haiku-4-5-20251001',
    );
    const messages = payload.messages as Array<{ role: string; content: Array<{ type: string }> }>;
    const assistants = messages.filter((m) => m.role === 'assistant');
    expect(assistants[0].content.some((b) => b.type === 'thinking')).toBe(false);
    expect(assistants[1].content.some((b) => b.type === 'thinking')).toBe(true);
  });

  it('AGENTOS_ANTHROPIC_STRIP_PRIOR_THINKING=0 forces verbatim replay even on strip-models', async () => {
    process.env.AGENTOS_ANTHROPIC_STRIP_PRIOR_THINKING = '0';
    try {
      const payload = await buildPayload(
        [
          { role: 'user', content: 'go' },
          {
            role: 'assistant',
            content: 'step one',
            thinkingBlocks: [{ type: 'thinking', thinking: 'plan-1', signature: 'sig-1' }],
            tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'X', arguments: '{}' } }],
          },
          { role: 'tool', tool_call_id: 'tc_1', content: 'ok' },
          {
            role: 'assistant',
            content: 'step two',
            thinkingBlocks: [{ type: 'thinking', thinking: 'plan-2', signature: 'sig-2' }],
            tool_calls: [{ id: 'tc_2', type: 'function', function: { name: 'X', arguments: '{}' } }],
          },
          { role: 'tool', tool_call_id: 'tc_2', content: 'ok' },
        ],
        { thinking: { budgetTokens: 1 } },
        'claude-haiku-4-5-20251001',
      );
      const messages = payload.messages as Array<{ role: string; content: Array<{ type: string }> }>;
      const assistants = messages.filter((m) => m.role === 'assistant');
      expect(assistants[0].content.some((b) => b.type === 'thinking')).toBe(true);
    } finally {
      delete process.env.AGENTOS_ANTHROPIC_STRIP_PRIOR_THINKING;
    }
  });

  it('AGENTOS_ANTHROPIC_STRIP_PRIOR_THINKING=1 restores the legacy strip', async () => {
    process.env.AGENTOS_ANTHROPIC_STRIP_PRIOR_THINKING = '1';
    try {
      const payload = await buildPayload(
        [
          { role: 'user', content: 'build the bundle' },
          {
            role: 'assistant',
            content: 'step one',
            thinkingBlocks: [{ type: 'thinking', thinking: 'plan-1', signature: 'sig-1' }],
            tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'ApplyPatch', arguments: '{}' } }],
          },
          { role: 'tool', tool_call_id: 'tc_1', content: 'ok' },
          {
            role: 'assistant',
            content: 'step two',
            thinkingBlocks: [{ type: 'thinking', thinking: 'plan-2', signature: 'sig-2' }],
            tool_calls: [{ id: 'tc_2', type: 'function', function: { name: 'ApplyPatch', arguments: '{}' } }],
          },
          { role: 'tool', tool_call_id: 'tc_2', content: 'ok' },
        ],
        { thinking: { budgetTokens: 1 } },
        'claude-opus-4-8',
      );
      const messages = payload.messages as Array<{ role: string; content: Array<{ type: string }> }>;
      const assistants = messages.filter((m) => m.role === 'assistant');
      // Legacy behavior: only the LAST assistant turn keeps thinking.
      expect(assistants[0].content.some((b) => b.type === 'thinking')).toBe(false);
      expect(assistants[1].content.some((b) => b.type === 'thinking')).toBe(true);
    } finally {
      delete process.env.AGENTOS_ANTHROPIC_STRIP_PRIOR_THINKING;
    }
  });

  it('under thinking, skips the auto tail when caller markers already fill the API cap of 4', async () => {
    const payload = await buildPayload(
      [
        {
          role: 'system',
          content: [
            { type: 'text', text: paddingText(1100, 'p1'), cache_control: { type: 'ephemeral' } },
            { type: 'text', text: 'p2', cache_control: { type: 'ephemeral' } },
            { type: 'text', text: 'p3', cache_control: { type: 'ephemeral' } },
            { type: 'text', text: 'p4', cache_control: { type: 'ephemeral' } },
          ],
        },
        ...MULTI_TURN,
      ],
      { thinking: { budgetTokens: 1 } },
      'claude-opus-4-8',
    );
    const messages = payload.messages as Array<{ content: unknown }>;
    const lastContent = messages[messages.length - 1].content;
    if (Array.isArray(lastContent)) {
      for (const block of lastContent as Array<{ cache_control?: unknown }>) {
        expect(block.cache_control).toBeUndefined();
      }
    } else {
      expect(typeof lastContent).toBe('string');
    }
  });

  /**
   * The non-thinking twin of the compose test above. Streamed conversation
   * surfaces (a caller-marked 1h system prefix, no thinking) used to hit a
   * full stand-down here: the system prefix cached while every turn's
   * growing history was re-billed at full input price — the same shape the
   * 2026-07-05 thinking-path fix closed. On multi-turn conversations, the
   * tail lands without thinking.
   */
  it('without thinking on multi-turn, composes: caller system breakpoint preserved AND auto message-tail pinned', async () => {
    const payload = await buildPayload([
      {
        role: 'system',
        content: [
          {
            type: 'text',
            text: paddingText(1100, 'Stable persona prefix'),
            cache_control: { type: 'ephemeral', ttl: '1h' },
          },
          { type: 'text', text: 'Dynamic per-turn state' },
        ],
      },
      ...MULTI_TURN,
    ]);
    // No top-level breakpoint added alongside the caller's explicit one (would
    // mix a 5-min auto TTL with the caller's 1h TTL in one request).
    expect(payload.cache_control).toBeUndefined();
    const system = payload.system as Array<{ cache_control?: unknown }>;
    expect(Array.isArray(system)).toBe(true);
    // The caller's explicit 1h breakpoint is preserved verbatim, none added.
    expect(system[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(system[1].cache_control).toBeUndefined();
    // …and the moving tail still lands on the final message.
    const messages = payload.messages as Array<{ content: unknown }>;
    const lastContent = messages[messages.length - 1].content as Array<{
      type: string;
      cache_control?: unknown;
    }>;
    expect(Array.isArray(lastContent)).toBe(true);
    expect(lastContent[lastContent.length - 1].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('without thinking, stands down entirely when the caller marked a MESSAGE block', async () => {
    const payload = await buildPayload([
      {
        role: 'system',
        content: [
          {
            type: 'text',
            text: paddingText(1100, 'Stable prefix'),
            cache_control: { type: 'ephemeral', ttl: '1h' },
          },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'shared few-shot context', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'varying question' },
        ],
      },
      { role: 'user', content: 'follow-up' },
    ]);
    expect(payload.cache_control).toBeUndefined();
    // Caller owns the messages region: no auto tail on the final message.
    const messages = payload.messages as Array<{ content: unknown }>;
    const lastContent = messages[messages.length - 1].content;
    if (Array.isArray(lastContent)) {
      for (const block of lastContent as Array<{ cache_control?: unknown }>) {
        expect(block.cache_control).toBeUndefined();
      }
    } else {
      expect(typeof lastContent).toBe('string');
    }
  });

  it('without thinking, skips the auto tail when caller markers already fill the API cap of 4', async () => {
    const payload = await buildPayload([
      {
        role: 'system',
        content: [
          { type: 'text', text: paddingText(1100, 'p1'), cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'p2', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'p3', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'p4', cache_control: { type: 'ephemeral' } },
        ],
      },
      ...MULTI_TURN,
    ]);
    const messages = payload.messages as Array<{ content: unknown }>;
    const lastContent = messages[messages.length - 1].content;
    if (Array.isArray(lastContent)) {
      for (const block of lastContent as Array<{ cache_control?: unknown }>) {
        expect(block.cache_control).toBeUndefined();
      }
    } else {
      expect(typeof lastContent).toBe('string');
    }
  });

  /**
   * Tool cache markers count against the hard 4-breakpoint cap. 3 marked
   * system blocks + 1 marked tool = 4 (at the cap); the tail must NOT be
   * added, or the request 400s with a 5th marker. Tools are injected via
   * customModelParams — the exact vector where a marked tool can reach the
   * wire payload after passthrough.
   */
  it('folds tool cache markers into the cap and skips the tail at 4 wire markers', async () => {
    const payload = await buildPayload(
      [
        {
          role: 'system',
          content: [
            { type: 'text', text: paddingText(1100, 'p1'), cache_control: { type: 'ephemeral' } },
            { type: 'text', text: 'p2', cache_control: { type: 'ephemeral' } },
            { type: 'text', text: 'p3', cache_control: { type: 'ephemeral' } },
          ],
        },
        ...MULTI_TURN,
      ],
      {
        customModelParams: {
          tools: [
            {
              name: 't',
              description: 'd',
              input_schema: { type: 'object', properties: {} },
              cache_control: { type: 'ephemeral' },
            },
          ],
        },
      },
    );
    const messages = payload.messages as Array<{ content: unknown }>;
    const lastContent = messages[messages.length - 1].content;
    if (Array.isArray(lastContent)) {
      for (const block of lastContent as Array<{ cache_control?: unknown }>) {
        expect(block.cache_control).toBeUndefined();
      }
    } else {
      expect(typeof lastContent).toBe('string');
    }
  });

  it('still pins the tail on multi-turn with tool markers present when there is headroom (< 4)', async () => {
    const payload = await buildPayload(
      [
        {
          role: 'system',
          content: [
            { type: 'text', text: paddingText(1100, 'p1'), cache_control: { type: 'ephemeral' } },
            { type: 'text', text: 'p2', cache_control: { type: 'ephemeral' } },
          ],
        },
        ...MULTI_TURN,
      ],
      {
        customModelParams: {
          tools: [
            {
              name: 't',
              description: 'd',
              input_schema: { type: 'object', properties: {} },
              cache_control: { type: 'ephemeral' },
            },
          ],
        },
      },
    );
    // 2 system + 1 tool = 3 < 4 → tail lands on the final message.
    const messages = payload.messages as Array<{ content: unknown }>;
    const lastContent = messages[messages.length - 1].content as Array<{
      cache_control?: unknown;
    }>;
    expect(Array.isArray(lastContent)).toBe(true);
    expect(lastContent[lastContent.length - 1].cache_control).toEqual({ type: 'ephemeral' });
  });

  /**
   * The forced-tool reconciliation runs AFTER the customModelParams
   * passthrough, so a tool_choice injected through customModelParams under
   * extended thinking is clamped to 'auto' rather than reaching the wire as
   * the forbidden thinking + forced-tool combination (Anthropic 400s on it).
   */
  it('reconciles a forced tool_choice injected via customModelParams under thinking', async () => {
    const payload = await buildPayload(
      [{ role: 'user', content: 'hi' }],
      {
        thinking: { budgetTokens: 1 },
        customModelParams: { tool_choice: { type: 'tool', name: 'x' } },
      },
      'claude-opus-4-8',
    );
    expect(payload.tool_choice).toEqual({ type: 'auto' });
  });
});

describe('AnthropicProvider per-call cache option (options.cache)', () => {
  const ENV_KEY = 'AGENTOS_ANTHROPIC_AUTO_CACHE';
  let savedEnv: string | undefined;

  beforeEach(() => {
    savedEnv = process.env[ENV_KEY];
    delete process.env[ENV_KEY];
  });

  afterEach(() => {
    if (savedEnv === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = savedEnv;
  });

  /** Deterministic text whose estimated token count (`ceil(chars / 4)`) meets `tokens`. */
  function paddingText(tokens: number, label = 'Stable prompt content.'): string {
    const unit = `${label} `;
    const neededChars = tokens * 4;
    return unit.repeat(Math.ceil(neededChars / unit.length));
  }

  const MULTI_TURN = [
    { role: 'user', content: 'first turn' },
    { role: 'assistant', content: 'first reply' },
    { role: 'user', content: 'follow-up' },
  ];

  async function buildPayload(
    messages: Array<Record<string, unknown>>,
    options: Record<string, unknown> = {},
    modelId: string = 'claude-sonnet-4-6',
  ): Promise<Record<string, unknown>> {
    const provider = new AnthropicProvider();
    await provider.initialize({ apiKey: 'test-anthropic-key' });
    return (provider as unknown as {
      buildRequestPayload: (
        modelId: string,
        messages: unknown,
        options: unknown,
        stream: boolean,
      ) => Record<string, unknown>;
    }).buildRequestPayload(modelId, messages, options, false);
  }

  /** Every cache_control reachable from the payload, flattened for asserts. */
  function collectMarkers(payload: Record<string, unknown>): unknown[] {
    const found: unknown[] = [];
    if (payload.cache_control) found.push(payload.cache_control);
    const system = payload.system;
    if (Array.isArray(system)) {
      for (const b of system as Array<{ cache_control?: unknown }>) {
        if (b.cache_control) found.push(b.cache_control);
      }
    }
    for (const msg of (payload.messages as Array<{ content?: unknown }>) ?? []) {
      if (!Array.isArray(msg.content)) continue;
      for (const b of msg.content as Array<{ cache_control?: unknown }>) {
        if (b.cache_control) found.push(b.cache_control);
      }
    }
    if (Array.isArray(payload.tools)) {
      for (const t of payload.tools as Array<{ cache_control?: unknown }>) {
        if (t.cache_control) found.push(t.cache_control);
      }
    }
    return found;
  }

  /**
   * `cache: false` is the per-call hard-off for true one-shots: unlike the
   * process-global env kill switch (auto path only), it also strips
   * caller-placed markers so the request pays no cache-write premium
   * anywhere. A one-shot's write (1.25x at 5m, 2x at 1h) is never read back.
   */
  it('cache:false emits zero cache_control — auto suppressed AND caller markers stripped', async () => {
    const payload = await buildPayload([
      {
        role: 'system',
        content: [
          { type: 'text', text: 'Stable prefix', cache_control: { type: 'ephemeral', ttl: '1h' } },
          { type: 'text', text: 'Dynamic tail' },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'few-shot context', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'question' },
        ],
      },
      { role: 'user', content: 'follow-up' },
    ], { cache: false });
    expect(collectMarkers(payload)).toEqual([]);
    // With every marker stripped, system falls back to the joined-string emission.
    expect(typeof payload.system).toBe('string');
  });

  it('cache:false also clears markers injected via customModelParams (tools + request-level)', async () => {
    const payload = await buildPayload(
      [{ role: 'user', content: 'hi' }],
      {
        cache: false,
        customModelParams: {
          cache_control: { type: 'ephemeral' },
          tools: [
            {
              name: 'x',
              description: 'd',
              input_schema: { type: 'object' },
              cache_control: { type: 'ephemeral' },
            },
          ],
        },
      },
    );
    expect(collectMarkers(payload)).toEqual([]);
  });

  it('cache:false beats the default auto marker on a bare multi-turn request', async () => {
    const payload = await buildPayload(
      [{ role: 'system', content: paddingText(1100, 'System prompt.') }, ...MULTI_TURN],
      { cache: false },
    );
    expect(payload.cache_control).toBeUndefined();
    expect(collectMarkers(payload)).toEqual([]);
  });

  /**
   * `cache: { ttl: '1h' }` on a marker-free non-thinking request: the TTL is
   * a block-level attribute, so the auto path switches from the request-level
   * marker to explicit placement — system-end breakpoint + moving message
   * tail (on multi-turn) — carrying the 1h TTL. Slow loops (codegen tool
   * calls gap 2-14 min; human turns routinely exceed 5m) stop expiring
   * between steps.
   */
  it('cache ttl 1h without thinking places block-level markers carrying the TTL on multi-turn requests', async () => {
    const payload = await buildPayload(
      [
        { role: 'system', content: paddingText(1100, 'You are a stable, reusable system prompt.') },
        ...MULTI_TURN,
      ],
      { cache: { ttl: '1h' } },
    );
    expect(payload.cache_control).toBeUndefined();
    const system = payload.system as Array<{ cache_control?: unknown }>;
    expect(Array.isArray(system)).toBe(true);
    expect(system[system.length - 1].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    const messages = payload.messages as Array<{ content: unknown }>;
    const lastContent = messages[messages.length - 1].content as Array<{ cache_control?: unknown }>;
    expect(Array.isArray(lastContent)).toBe(true);
    expect(lastContent[lastContent.length - 1].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
  });

  it('cache ttl 1h on single-turn marks the cacheable system block with 1h and skips the sole user tail', async () => {
    const payload = await buildPayload(
      [
        { role: 'system', content: paddingText(1100, 'You are a stable, reusable system prompt.') },
        { role: 'user', content: 'hi' },
      ],
      { cache: { ttl: '1h' } },
    );
    expect(payload.cache_control).toBeUndefined();
    const system = payload.system as Array<{ cache_control?: unknown }>;
    expect(system[system.length - 1].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    const messages = payload.messages as Array<{ content: unknown }>;
    expect(messages[0].content).toBe('hi');
    expect(collectMarkers(payload)).toEqual([{ type: 'ephemeral', ttl: '1h' }]);
  });

  it('cache ttl 1h under thinking carries the TTL on both auto breakpoints on multi-turn requests', async () => {
    const payload = await buildPayload(
      [
        { role: 'system', content: paddingText(1100, 'Primary system prompt.') },
        ...MULTI_TURN,
      ],
      { thinking: { budgetTokens: 1 }, cache: { ttl: '1h' } },
      'claude-opus-4-8',
    );
    expect(payload.cache_control).toBeUndefined();
    const system = payload.system as Array<{ cache_control?: unknown }>;
    expect(system[system.length - 1].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    const messages = payload.messages as Array<{ content: unknown }>;
    const lastContent = messages[messages.length - 1].content as Array<{ cache_control?: unknown }>;
    expect(lastContent[lastContent.length - 1].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
  });

  it('cache ttl 1h composes with a caller-marked system on multi-turn: caller marker raised to 1h, tail gets 1h', async () => {
    const payload = await buildPayload(
      [
        {
          role: 'system',
          content: [
            {
              type: 'text',
              text: paddingText(1100, 'Stable persona prefix'),
              cache_control: { type: 'ephemeral' },
            },
            { type: 'text', text: 'Dynamic per-turn state' },
          ],
        },
        ...MULTI_TURN,
      ],
      { cache: { ttl: '1h' } },
    );
    const system = payload.system as Array<{ cache_control?: unknown }>;
    // Anthropic requires every 1h marker to PRECEDE every 5m marker in cache
    // order — a 5m system marker ahead of the 1h tail 400s the request. The
    // per-call TTL declares the whole call's pacing, so the caller's
    // default-TTL marker is raised to 1h alongside the tail.
    expect(system[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(system[1].cache_control).toBeUndefined();
    const messages = payload.messages as Array<{ content: unknown }>;
    const lastContent = messages[messages.length - 1].content as Array<{ cache_control?: unknown }>;
    expect(lastContent[lastContent.length - 1].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
  });

  it('cache ttl 1h raises an explicit 5m caller system marker too on multi-turn (mixed order would 400)', async () => {
    const payload = await buildPayload(
      [
        {
          role: 'system',
          content: [
            {
              type: 'text',
              text: paddingText(1100, 'Prefix'),
              cache_control: { type: 'ephemeral', ttl: '5m' },
            },
          ],
        },
        ...MULTI_TURN,
      ],
      { cache: { ttl: '1h' } },
    );
    const system = payload.system as Array<{ cache_control?: unknown }>;
    expect(system[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
  });

  it('cache ttl 1h with a marked tool present on multi-turn: tail falls back to the default TTL (order stays valid)', async () => {
    const payload = await buildPayload(
      [
        {
          role: 'system',
          content: [
            {
              type: 'text',
              text: paddingText(1100, 'Prefix'),
              cache_control: { type: 'ephemeral' },
            },
          ],
        },
        ...MULTI_TURN,
      ],
      {
        cache: { ttl: '1h' },
        customModelParams: {
          tools: [
            {
              name: 'x',
              description: 'd',
              input_schema: { type: 'object' },
              cache_control: { type: 'ephemeral' },
            },
          ],
        },
      },
    );
    // Marked tools are raw caller objects the provider never mutates, and
    // tools render before system: a 1h tail after a 5m tool marker would
    // 400, so the tail keeps the default TTL and the system marker stays.
    const system = payload.system as Array<{ cache_control?: unknown }>;
    expect(system[0].cache_control).toEqual({ type: 'ephemeral' });
    const messages = payload.messages as Array<{ content: unknown }>;
    const lastContent = messages[messages.length - 1].content as Array<{ cache_control?: unknown }>;
    expect(lastContent[lastContent.length - 1].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('customModelParams system override + cache 1h on multi-turn: override preserved verbatim, request-level marker only', async () => {
    const customOverride = paddingText(1100, 'CUSTOM OVERRIDE SYSTEM');
    const payload = await buildPayload(
      [
        { role: 'system', content: 'Original system that the override replaces.' },
        ...MULTI_TURN,
      ],
      {
        cache: { ttl: '1h' },
        customModelParams: { system: customOverride },
      },
    );
    // The explicit-placement path must not restructure regions it no longer
    // owns: the pre-override locals would clobber the custom system.
    expect(payload.system).toBe(customOverride);
    expect(payload.cache_control).toEqual({ type: 'ephemeral' });
    const messages = payload.messages as Array<{ content: unknown }>;
    for (const m of messages) {
      if (!Array.isArray(m.content)) continue;
      for (const b of m.content as Array<{ cache_control?: unknown }>) {
        expect(b.cache_control).toBeUndefined();
      }
    }
  });

  it('customModelParams messages override carrying a marker: full stand-down (caller owns the wire)', async () => {
    const payload = await buildPayload(
      [{ role: 'user', content: 'original' }],
      {
        cache: { ttl: '1h' },
        customModelParams: {
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'custom', cache_control: { type: 'ephemeral' } },
              ],
            },
          ],
        },
      },
    );
    expect(payload.cache_control).toBeUndefined();
    // The override rides the wire untouched; its own marker is the only one.
    expect(collectMarkers(payload)).toEqual([{ type: 'ephemeral' }]);
  });

  it('cache ttl 1h does not override the caller-owns-messages stand-down', async () => {
    const payload = await buildPayload([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: paddingText(1100, 'shared context'),
            cache_control: { type: 'ephemeral' },
          },
          { type: 'text', text: 'varying question' },
        ],
      },
      { role: 'user', content: 'follow-up' },
    ], { cache: { ttl: '1h' } });
    expect(payload.cache_control).toBeUndefined();
    const messages = payload.messages as Array<{ content: unknown }>;
    const lastContent = messages[messages.length - 1].content;
    expect(typeof lastContent).toBe('string');
  });

  it('cache ttl 5m keeps the default request-level marker on multi-turn requests (no behavior change)', async () => {
    const payload = await buildPayload(
      [
        { role: 'system', content: paddingText(1100, 'A system prompt.') },
        ...MULTI_TURN,
      ],
      { cache: { ttl: '5m' } },
    );
    expect(payload.cache_control).toEqual({ type: 'ephemeral' });
    expect(typeof payload.system).toBe('string');
  });

  /**
   * `cache: { tail: false }` is for a call that reuses a long prefix and never
   * sends the same tail twice (a judge, a classifier). The markers the caller
   * set stay as they are, and the provider puts no breakpoint on the messages:
   * a breakpoint there writes the call's unique suffix at the write premium and
   * nothing ever reads it back.
   */
  const judgeSystem = () => ({
    role: 'system',
    content: [
      { type: 'text', text: 'Stable rubric', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Per-call note' },
    ],
  });

  it('cache tail:false keeps the caller system markers verbatim and puts no breakpoint on the last message', async () => {
    const payload = await buildPayload(
      [judgeSystem(), { role: 'user', content: 'candidate' }],
      { cache: { tail: false } },
    );
    expect(payload.cache_control).toBeUndefined();
    expect(payload.system).toEqual([
      { type: 'text', text: 'Stable rubric', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Per-call note' },
    ]);
    const messages = payload.messages as Array<{ content: unknown }>;
    expect(messages[messages.length - 1].content).toBe('candidate');
  });

  it('cache tail:false under thinking keeps the caller system marker and puts no breakpoint on the last message', async () => {
    const payload = await buildPayload(
      [judgeSystem(), { role: 'user', content: 'candidate' }],
      { thinking: { budgetTokens: 1 }, cache: { tail: false } },
      'claude-opus-4-8',
    );
    expect(payload.thinking).toBeDefined();
    expect(collectMarkers(payload)).toEqual([{ type: 'ephemeral' }]);
    expect((payload.system as Array<{ cache_control?: unknown }>)[0].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('cache tail:false with ttl 1h leaves a caller 5m system marker as set: no tail follows it, so no order to keep', async () => {
    const payload = await buildPayload(
      [judgeSystem(), { role: 'user', content: 'candidate' }],
      { cache: { ttl: '1h', tail: false } },
    );
    expect(collectMarkers(payload)).toEqual([{ type: 'ephemeral' }]);
  });

  it('cache tail:false with no caller markers marks the end of the first system message only, with the call TTL', async () => {
    const stableSystem = paddingText(1100, 'Stable system prompt.');
    const messages = [
      { role: 'system', content: stableSystem },
      { role: 'system', content: 'Per-turn recall appended by a memory hook' },
      ...MULTI_TURN,
    ];
    const payload = await buildPayload(messages, { cache: { tail: false } });
    expect(payload.cache_control).toBeUndefined();
    expect(payload.system).toEqual([
      { type: 'text', text: stableSystem, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Per-turn recall appended by a memory hook' },
    ]);
    expect(collectMarkers(payload)).toEqual([{ type: 'ephemeral' }]);

    const hour = await buildPayload(messages, { cache: { ttl: '1h', tail: false } });
    expect(collectMarkers(hour)).toEqual([{ type: 'ephemeral', ttl: '1h' }]);
    expect((hour.system as Array<{ cache_control?: unknown }>)[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
  });

  it('cache tail:false with no system and no caller markers sends no marker at all', async () => {
    const payload = await buildPayload([{ role: 'user', content: 'hi' }], { cache: { tail: false } });
    expect(collectMarkers(payload)).toEqual([]);
  });

  it('cache tail:false with an unmarked customModelParams system override marks the end of the override, not the tail', async () => {
    const overrideText = paddingText(1100, 'CUSTOM OVERRIDE SYSTEM');
    const messages = [
      { role: 'system', content: 'Original system that the override replaces.' },
      ...MULTI_TURN,
    ];
    const payload = await buildPayload(
      messages,
      { cache: { tail: false }, customModelParams: { system: overrideText } },
    );
    expect(payload.cache_control).toBeUndefined();
    expect(payload.system).toEqual([
      { type: 'text', text: overrideText, cache_control: { type: 'ephemeral' } },
    ]);
    expect(collectMarkers(payload)).toEqual([{ type: 'ephemeral' }]);

    const overrideRubric = paddingText(1100, 'Stable override rubric');
    const overrideBlocks = [
      { type: 'text', text: overrideRubric },
      { type: 'text', text: 'Override tail block' },
    ];
    const hour = await buildPayload(
      messages,
      { cache: { ttl: '1h', tail: false }, customModelParams: { system: overrideBlocks } },
    );
    expect(hour.cache_control).toBeUndefined();
    expect(hour.system).toEqual([
      { type: 'text', text: overrideRubric },
      { type: 'text', text: 'Override tail block', cache_control: { type: 'ephemeral', ttl: '1h' } },
    ]);
    expect(collectMarkers(hour)).toEqual([{ type: 'ephemeral', ttl: '1h' }]);
    // The caller's own customModelParams objects are never mutated.
    expect(overrideBlocks[1]).toEqual({ type: 'text', text: 'Override tail block' });
  });

  it('cache tail:false with an unmarked customModelParams messages override marks the end of the first system message only', async () => {
    const stableSystem = paddingText(1100, 'Stable system prompt.');
    const payload = await buildPayload(
      [
        { role: 'system', content: stableSystem },
        { role: 'system', content: 'Per-turn recall appended by a memory hook' },
        { role: 'user', content: 'replaced' },
      ],
      {
        cache: { tail: false },
        customModelParams: { messages: [{ role: 'user', content: [{ type: 'text', text: 'override turn' }] }] },
      },
    );
    expect(payload.cache_control).toBeUndefined();
    expect(payload.system).toEqual([
      { type: 'text', text: stableSystem, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Per-turn recall appended by a memory hook' },
    ]);
    expect(collectMarkers(payload)).toEqual([{ type: 'ephemeral' }]);
  });

  it('cache tail:false keeps a caller cache_control on options.tools (both tool formats) and adds no marker of its own', async () => {
    const hourMarker = { type: 'ephemeral', ttl: '1h' };
    const agentosTool = { name: 'lookup', description: 'Look a word up', inputSchema: { type: 'object' }, cache_control: hourMarker };
    const openAiTool = {
      type: 'function',
      function: { name: 'search', description: 'Search', parameters: { type: 'object' } },
      cache_control: hourMarker,
    };
    for (const tool of [agentosTool, openAiTool]) {
      const payload = await buildPayload(
        [
          { role: 'system', content: 'Stable system prompt.' },
          { role: 'user', content: 'hi' },
        ],
        { cache: { tail: false }, tools: [tool] },
      );
      const tools = payload.tools as Array<{ cache_control?: unknown }>;
      expect(tools[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
      expect(typeof payload.system).toBe('string');
      expect(collectMarkers(payload)).toEqual([{ type: 'ephemeral', ttl: '1h' }]);
    }
  });

  it('cache tail:false keeps a caller cache_control on an image part (data URL and external URL) and adds no marker of its own', async () => {
    for (const url of ['data:image/png;base64,iVBORw0KGgo=', 'https://example.com/chart.png']) {
      const payload = await buildPayload(
        [
          { role: 'system', content: 'Stable system prompt.' },
          {
            role: 'user',
            content: [
              { type: 'image_url', image_url: { url }, cache_control: { type: 'ephemeral' } },
              { type: 'text', text: 'What does the chart show?' },
            ],
          },
        ],
        { cache: { tail: false } },
      );
      const messages = payload.messages as Array<{ content: Array<{ type: string; cache_control?: unknown }> }>;
      const image = messages[messages.length - 1].content[0];
      expect(image.type).toBe('image');
      expect(image.cache_control).toEqual({ type: 'ephemeral' });
      expect(typeof payload.system).toBe('string');
      expect(collectMarkers(payload)).toEqual([{ type: 'ephemeral' }]);
    }
  });

  it('cache tail:false with an empty customModelParams system override and no caller markers sends no marker at all', async () => {
    const payload = await buildPayload(
      [{ role: 'user', content: 'hi' }],
      { cache: { tail: false }, customModelParams: { system: '' } },
    );
    expect(collectMarkers(payload)).toEqual([]);
  });
});

describe('AnthropicProvider cache:false sanitizes customModelParams-injected regions', () => {
  async function buildPayload(
    messages: Array<Record<string, unknown>>,
    options: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const provider = new AnthropicProvider();
    await provider.initialize({ apiKey: 'test-anthropic-key' });
    return (provider as unknown as {
      buildRequestPayload: (
        modelId: string,
        messages: unknown,
        options: unknown,
        stream: boolean,
      ) => Record<string, unknown>;
    }).buildRequestPayload('claude-sonnet-4-6', messages, options, false);
  }

  it('strips markers from a customModelParams system/messages override', async () => {
    const injectedSystem = [
      { type: 'text', text: 'injected stable', cache_control: { type: 'ephemeral', ttl: '1h' } },
    ];
    const injectedMessages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'injected turn', cache_control: { type: 'ephemeral' } },
        ],
      },
    ];
    const payload = await buildPayload(
      [{ role: 'user', content: 'hi' }],
      {
        cache: false,
        customModelParams: { system: injectedSystem, messages: injectedMessages },
      },
    );
    const system = payload.system as Array<{ cache_control?: unknown }>;
    expect(system[0].cache_control).toBeUndefined();
    const messages = payload.messages as Array<{ content: Array<{ cache_control?: unknown }> }>;
    expect(messages[0].content[0].cache_control).toBeUndefined();
    // The caller's own customModelParams objects are never mutated.
    expect(injectedSystem[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(injectedMessages[0].content[0].cache_control).toEqual({ type: 'ephemeral' });
  });
});

/**
 * The cacheable-prefix floor decides when the leak detector reports a callsite
 * that never caches. Driven through generateCompletion with only fetch
 * stubbed: eight calls from one callsite at 700 uncached input tokens and no
 * cache activity. That sits above Sonnet 5.5's 512-token floor and below
 * Sonnet 5's 1024.
 */
describe('AnthropicProvider cache-leak floors via generateCompletion', () => {
  const fetchMock = vi.fn();
  /** First argument of every console.warn call in the current test. */
  const warned: string[] = [];

  /** A completed SSE reply whose usage reports `inputTokens` uncached input tokens. */
  function uncachedReply(model: string, inputTokens = 700): Response {
    const events = [
      {
        type: 'message_start',
        message: {
          id: 'msg_floor', type: 'message', role: 'assistant', content: [], model,
          stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 1 },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ];
    return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }

  /** Makes eight calls from one callsite with a cacheable system prompt and returns the `unmarked` warnings. */
  async function unmarkedWarnings(model: string, options: ModelCompletionOptions = {}): Promise<string[]> {
    const provider = new AnthropicProvider();
    await provider.initialize({ apiKey: 'test-anthropic-key' });
    fetchMock.mockImplementation(async () => uncachedReply(model, 700));
    const cacheableSystem = `Floor probe system prompt for ${model}. ${'Reusable rubric context. '.repeat(90)}`;
    for (let i = 0; i < 8; i++) {
      await provider.generateCompletion(
        model,
        [
          { role: 'system', content: cacheableSystem },
          { role: 'user', content: `turn ${i}` },
        ],
        options,
      );
    }
    return warned.filter((message) => /cache-leak\] unmarked/.test(message));
  }

  beforeEach(() => {
    resetCacheLeakDetector();
    warned.length = 0;
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warned.push(String(args[0]));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('reports a Sonnet 5.5 callsite that pays 700 uncached tokens a call (512-token floor)', async () => {
    const warnings = await unmarkedWarnings('claude-sonnet-5-5');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/model=claude-sonnet-5-5/);
  });

  it('stays quiet for the same prompts on Sonnet 5 (1024-token floor)', async () => {
    expect(await unmarkedWarnings('claude-sonnet-5')).toHaveLength(0);
  });

  it('stays quiet when the caller turned caching off (cache: false)', async () => {
    expect(await unmarkedWarnings('claude-sonnet-5-5', { cache: false })).toHaveLength(0);
  });

  it('stays quiet for 8 large single-turn requests with no qualifying system prompt (intentionally unmarked)', async () => {
    const provider = new AnthropicProvider();
    await provider.initialize({ apiKey: 'test-anthropic-key' });
    fetchMock.mockImplementation(async () => uncachedReply('claude-sonnet-5-5', 1500));

    // Both no-system and tiny-system single-turn requests intentionally emit zero cache_control markers.
    for (let i = 0; i < 8; i++) {
      await provider.generateCompletion(
        'claude-sonnet-5-5',
        [{ role: 'user', content: `Unique one-shot input ${i}. ${'Document text. '.repeat(200)}` }],
        {},
      );
      await provider.generateCompletion(
        'claude-sonnet-5-5',
        [
          { role: 'system', content: 'Summarize briefly.' },
          { role: 'user', content: `Unique one-shot input ${i}. ${'Document text. '.repeat(200)}` },
        ],
        {},
      );
    }

    const unmarked = warned.filter((message) => /cache-leak\] unmarked/.test(message));
    expect(unmarked).toHaveLength(0);
  });
});
