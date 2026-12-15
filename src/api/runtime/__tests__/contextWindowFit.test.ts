import { describe, expect, it } from 'vitest';
import { checkContextFit } from '../contextWindowFit.js';
import { ContextWindowExceededError } from '../../../core/llm/providers/errors/ContextWindowExceededError.js';
import { CONTEXT_WINDOW_EXCEEDED_CODE } from '../../../core/llm/providers/errors/errorCodes.js';
import { isRetryableError } from '../../generateText.js';

const DOLPHIN = 'cognitivecomputations/dolphin-mistral-24b-venice-edition';
const MISTRAL = 'mistralai/mistral-large-2512';

/**
 * One user message of `chars` characters. The estimate is chars / 4 plus
 * 10%, rounded up: 545_452 chars -> 150_000 tokens; 459_996 -> 126_499;
 * 454_544 -> 125_000. A message's `role` is not counted.
 */
function messagesOf(chars: number) {
  return [{ role: 'user', content: 'x'.repeat(chars) }];
}

describe('checkContextFit', () => {
  it('rejects 150k estimated tokens on dolphin (128k) and accepts them on mistral-large-2512 (262k)', () => {
    const dolphin = checkContextFit({ provider: 'openrouter', model: DOLPHIN, messages: messagesOf(545_452), maxTokens: 800 });
    expect(dolphin).toEqual({ fits: false, contextWindow: 128_000, estimatedInputTokens: 150_000, outputTokens: 800 });
    const mistral = checkContextFit({ provider: 'openrouter', model: MISTRAL, messages: messagesOf(545_452), maxTokens: 800 });
    expect(mistral.fits).toBe(true);
  });

  it('counts the hop output budget: headroom can tip a request over', () => {
    const plain = checkContextFit({ provider: 'openrouter', model: DOLPHIN, messages: messagesOf(459_996), maxTokens: 800 });
    expect(plain).toMatchObject({ fits: true, estimatedInputTokens: 126_499 });
    const withHeadroom = checkContextFit({
      provider: 'openrouter',
      model: DOLPHIN,
      messages: messagesOf(459_996),
      maxTokens: 1_824,
    });
    expect(withHeadroom.fits).toBe(false);
  });

  it('counts the provider default when the call sets no maxTokens', () => {
    const fit = checkContextFit({ provider: 'openrouter', model: DOLPHIN, messages: messagesOf(454_544) });
    expect(fit).toMatchObject({ fits: false, estimatedInputTokens: 125_000, outputTokens: 4_096 });
  });

  it('lets customModelParams.max_tokens win, as in the payload', () => {
    const raised = checkContextFit({
      provider: 'openrouter',
      model: DOLPHIN,
      messages: messagesOf(454_544),
      maxTokens: 800,
      customModelParams: { max_tokens: 8_000 },
    });
    expect(raised).toMatchObject({ fits: false, outputTokens: 8_000 });
    const lowered = checkContextFit({
      provider: 'openrouter',
      model: DOLPHIN,
      messages: messagesOf(454_544),
      customModelParams: { max_tokens: 1_000 },
    });
    expect(lowered).toMatchObject({ fits: true, outputTokens: 1_000 });
  });

  it('counts system blocks and tool schemas, not image parts', () => {
    const base = checkContextFit({ provider: 'openrouter', model: MISTRAL, messages: [{ role: 'user', content: 'hi' }] });
    const withSystem = checkContextFit({
      provider: 'openrouter',
      model: MISTRAL,
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'y'.repeat(4_000), cache_control: { type: 'ephemeral' } }] },
        { role: 'user', content: 'hi' },
      ],
    });
    expect(withSystem.estimatedInputTokens).toBeGreaterThan(base.estimatedInputTokens + 1_000);
    const withTools = checkContextFit({
      provider: 'openrouter',
      model: MISTRAL,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'lookup', description: 'd'.repeat(4_000), parameters: {} } }],
    });
    expect(withTools.estimatedInputTokens).toBeGreaterThan(base.estimatedInputTokens + 1_000);
    const withImage = checkContextFit({
      provider: 'openrouter',
      model: MISTRAL,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'hi' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(400_000)}` } },
          ],
        },
      ],
    });
    expect(withImage.estimatedInputTokens).toBe(base.estimatedInputTokens);
  });

  it('does not count Gemini thought signatures, which OpenRouter never receives', () => {
    const turn = (thoughtSignature?: string) => [
      { role: 'user', content: 'x'.repeat(363_636) },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'lookup', arguments: '{}' },
            ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
          },
        ],
      },
    ];
    const without = checkContextFit({ provider: 'openrouter', model: DOLPHIN, messages: turn() });
    const withSignature = checkContextFit({ provider: 'openrouter', model: DOLPHIN, messages: turn('s'.repeat(160_000)) });
    expect(withSignature.estimatedInputTokens).toBe(without.estimatedInputTokens);
    expect(withSignature.fits).toBe(true);
  });

  it("takes a request as fitting when the call enables OpenRouter's context compression", () => {
    const compressed = checkContextFit({
      provider: 'openrouter',
      model: DOLPHIN,
      messages: messagesOf(545_452),
      customModelParams: { plugins: [{ id: 'context-compression' }] },
    });
    expect(compressed).toMatchObject({ fits: true, contextWindow: 128_000, estimatedInputTokens: 150_000 });
    const disabled = checkContextFit({
      provider: 'openrouter',
      model: DOLPHIN,
      messages: messagesOf(545_452),
      customModelParams: { plugins: [{ id: 'context-compression', enabled: false }] },
    });
    expect(disabled.fits).toBe(false);
    const otherPlugin = checkContextFit({
      provider: 'openrouter',
      model: DOLPHIN,
      messages: messagesOf(545_452),
      customModelParams: { plugins: [{ id: 'web' }] },
    });
    expect(otherPlugin.fits).toBe(false);
  });

  it('counts an OpenRouter customModelParams messages or tools override, as the payload sends it', () => {
    const overridden = checkContextFit({
      provider: 'openrouter',
      model: DOLPHIN,
      messages: messagesOf(545_452),
      maxTokens: 800,
      customModelParams: { messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(overridden).toMatchObject({ fits: true, estimatedInputTokens: 1 });
    const base = checkContextFit({ provider: 'openrouter', model: MISTRAL, messages: [{ role: 'user', content: 'hi' }] });
    const toolsOverridden = checkContextFit({
      provider: 'openrouter',
      model: MISTRAL,
      messages: [{ role: 'user', content: 'hi' }],
      customModelParams: {
        tools: [{ type: 'function', function: { name: 'lookup', description: 'd'.repeat(4_000), parameters: {} } }],
      },
    });
    expect(toolsOverridden.estimatedInputTokens).toBeGreaterThan(base.estimatedInputTokens + 1_000);
  });

  it('reads the window of an OpenRouter customModelParams model override, the model the payload names', () => {
    const narrowed = checkContextFit({
      provider: 'openrouter',
      model: MISTRAL,
      customModelParams: { model: DOLPHIN },
      messages: messagesOf(545_452),
      maxTokens: 800,
    });
    expect(narrowed).toEqual({ fits: false, contextWindow: 128_000, estimatedInputTokens: 150_000, outputTokens: 800 });
    const widened = checkContextFit({
      provider: 'openrouter',
      model: DOLPHIN,
      customModelParams: { model: MISTRAL },
      messages: messagesOf(545_452),
      maxTokens: 800,
    });
    expect(widened.fits).toBe(true);
    // The provider clamps max_tokens by the call's own model before the override
    // applies: gpt-4o's 16,384 ceiling here, not the 32,000 asked for.
    const clamped = checkContextFit({
      provider: 'openrouter',
      model: 'openai/gpt-4o',
      customModelParams: { model: DOLPHIN },
      messages: messagesOf(18_180),
      maxTokens: 32_000,
    });
    expect(clamped).toEqual({ fits: true, contextWindow: 128_000, estimatedInputTokens: 5_000, outputTokens: 16_384 });
  });

  it('takes a model without a known window as fitting', () => {
    const fit = checkContextFit({ provider: 'openai', model: 'gpt-5.6-sol', messages: messagesOf(1_000_000) });
    expect(fit.fits).toBe(true);
    expect(fit).not.toHaveProperty('contextWindow');
    // A catalog model id on another provider is not the catalog entry.
    expect(checkContextFit({ provider: 'openai', model: DOLPHIN, messages: messagesOf(545_452) }).fits).toBe(true);
  });
});

describe('ContextWindowExceededError', () => {
  it('carries the retryable code and no HTTP status', () => {
    const err = new ContextWindowExceededError({
      provider: 'openrouter',
      model: DOLPHIN,
      contextWindow: 128_000,
      estimatedInputTokens: 150_000,
      outputTokens: 800,
    });
    expect(err.code).toBe(CONTEXT_WINDOW_EXCEEDED_CODE);
    expect((err as { httpStatus?: unknown }).httpStatus).toBeUndefined();
    expect(err.name).toBe('ContextWindowExceededError');
    expect(err).toBeInstanceOf(Error);
    expect(isRetryableError(err)).toBe(true);
  });
});
