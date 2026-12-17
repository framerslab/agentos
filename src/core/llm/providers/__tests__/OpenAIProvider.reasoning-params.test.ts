import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mock fetch so initialize()/any request never hits the network.
vi.stubGlobal('fetch', vi.fn());

import {
  OpenAIProvider,
  isOpenAIReasoningModel,
  openAiRejectsReasoningEffortWithTools,
} from '../implementations/OpenAIProvider';
import type { ChatMessage } from '../IProvider';

const messages: ChatMessage[] = [{ role: 'user', content: 'hi' }];

describe('isOpenAIReasoningModel', () => {
  it('matches o-series and gpt-5 family, not legacy chat models', () => {
    expect(isOpenAIReasoningModel('o3')).toBe(true);
    expect(isOpenAIReasoningModel('o1-mini')).toBe(true);
    expect(isOpenAIReasoningModel('o4-mini')).toBe(true);
    expect(isOpenAIReasoningModel('gpt-5.5')).toBe(true);
    expect(isOpenAIReasoningModel('gpt-5.5-pro')).toBe(true);
    expect(isOpenAIReasoningModel('gpt-5.4')).toBe(true);
    expect(isOpenAIReasoningModel('gpt-5-mini')).toBe(true);
    expect(isOpenAIReasoningModel('gpt-4o')).toBe(false);
    expect(isOpenAIReasoningModel('gpt-4-turbo')).toBe(false);
    expect(isOpenAIReasoningModel('gpt-3.5-turbo')).toBe(false);
  });

  it('matches the gpt-6 family (live-probed 2026-09-10: rejects temperature + max_tokens)', () => {
    expect(isOpenAIReasoningModel('gpt-6-astra')).toBe(true);
    expect(isOpenAIReasoningModel('gpt-6-astra-2026-09-03')).toBe(true);
    expect(isOpenAIReasoningModel('GPT-6-ASTRA')).toBe(true);
    expect(isOpenAIReasoningModel('gpt-6.2-sol')).toBe(true);
    expect(isOpenAIReasoningModel('gpt-6.2-astra')).toBe(true);
    expect(isOpenAIReasoningModel('gpt-6.3-astra')).toBe(true);
    expect(isOpenAIReasoningModel('gpt-6.3-astra-healthcare')).toBe(true);
    // Not generalized to gpt-\d: an unshipped family stays on the
    // conservative legacy max_tokens path until it is probed.
    expect(isOpenAIReasoningModel('gpt-7-whatever')).toBe(false);
  });
});

describe('OpenAIProvider — reasoning-model sampling-param guard', () => {
  let provider: OpenAIProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    // buildChatCompletionPayload is a pure payload builder (modelId + messages +
    // options → request body); it needs no initialization / network, so we skip
    // initialize() which would call refreshAvailableModels over the network.
    provider = new OpenAIProvider();
  });

  it('omits temperature/top_p for reasoning models (o-series/gpt-5 reject them with HTTP 400)', () => {
    const payload = (provider as unknown as {
      buildChatCompletionPayload: (m: string, msgs: ChatMessage[], o: unknown, s: boolean) => Record<string, unknown>;
    }).buildChatCompletionPayload('o3', messages, { temperature: 0.7, topP: 0.9 }, false);
    expect(payload.temperature).toBeUndefined();
    expect(payload.top_p).toBeUndefined();
  });

  it('omits temperature/top_p for gpt-6 and uses max_completion_tokens', () => {
    const payload = (provider as unknown as {
      buildChatCompletionPayload: (m: string, msgs: ChatMessage[], o: unknown, s: boolean) => Record<string, unknown>;
    }).buildChatCompletionPayload(
      'gpt-6-astra', messages, { temperature: 0.7, topP: 0.9, maxTokens: 4096 }, false,
    );
    expect(payload.temperature).toBeUndefined();
    expect(payload.top_p).toBeUndefined();
    expect(payload.max_completion_tokens).toBe(4096);
    expect(payload.max_tokens).toBeUndefined();
  });

  it('omits presence_penalty/frequency_penalty for o-series and gpt-5 models, which reject them with HTTP 400', () => {
    const build = (modelId: string) => (provider as unknown as {
      buildChatCompletionPayload: (m: string, msgs: ChatMessage[], o: unknown, s: boolean) => Record<string, unknown>;
    }).buildChatCompletionPayload(modelId, messages, { presencePenalty: 0.1, frequencyPenalty: 0.1 }, false);
    for (const modelId of ['o3', 'o4-mini', 'gpt-5.5', 'gpt-5-mini']) {
      expect([modelId, build(modelId).presence_penalty, build(modelId).frequency_penalty]).toEqual([modelId, undefined, undefined]);
    }
    expect([build('gpt-4o').presence_penalty, build('gpt-4o').frequency_penalty]).toEqual([0.1, 0.1]);
  });

  it('sends the GPT-6 family no sampling penalty, stop sequence, temperature or max_tokens', () => {
    // gpt-6.2-sol, gpt-6.2-astra and gpt-6-luna answered each of these with HTTP 400 ("Unsupported parameter:
    // 'presence_penalty' is not supported with this model.", "... 'stop' ...", "... 'max_tokens' ... Use
    // 'max_completion_tokens' instead.", and temperature 0.7 "Only the default (1) value is supported.").
    const build = (modelId: string) => (provider as unknown as {
      buildChatCompletionPayload: (m: string, msgs: ChatMessage[], o: unknown, s: boolean) => Record<string, unknown>;
    }).buildChatCompletionPayload(
      modelId,
      messages,
      { presencePenalty: 0.5, frequencyPenalty: 0.5, stopSequences: ['END'], temperature: 0.7, topP: 0.9, maxTokens: 512 },
      false,
    );
    for (const modelId of ['gpt-6.3-astra', 'gpt-6.3-astra-healthcare', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-luna', 'gpt-6-sol']) {
      const payload = build(modelId);
      expect([modelId, 'presence_penalty' in payload, 'frequency_penalty' in payload, 'stop' in payload]).toEqual([modelId, false, false, false]);
      expect([modelId, 'temperature' in payload, 'top_p' in payload, 'max_tokens' in payload]).toEqual([modelId, false, false, false]);
      expect(payload.max_completion_tokens).toBe(512);
    }
    // A model that takes them still gets them.
    const legacy = build('gpt-4o');
    expect([legacy.presence_penalty, legacy.frequency_penalty, legacy.stop, legacy.max_tokens]).toEqual([0.5, 0.5, ['END'], 512]);
  });

  it('keeps temperature/top_p for legacy chat models', () => {
    const payload = (provider as unknown as {
      buildChatCompletionPayload: (m: string, msgs: ChatMessage[], o: unknown, s: boolean) => Record<string, unknown>;
    }).buildChatCompletionPayload('gpt-4o', messages, { temperature: 0.7, topP: 0.9 }, false);
    expect(payload.temperature).toBe(0.7);
    expect(payload.top_p).toBe(0.9);
  });
});

describe('OpenAIProvider — reasoning_effort mapping', () => {
  let provider: OpenAIProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new OpenAIProvider();
  });

  const build = (model: string, options: unknown): Record<string, unknown> =>
    (provider as unknown as {
      buildChatCompletionPayload: (m: string, msgs: ChatMessage[], o: unknown, s: boolean) => Record<string, unknown>;
    }).buildChatCompletionPayload(model, messages, options, false);

  it('sets reasoning_effort for a gpt-5 reasoning model, mapping max -> xhigh', () => {
    expect(build('gpt-5.5', { effort: 'max' }).reasoning_effort).toBe('xhigh');
    expect(build('o3', { effort: 'high' }).reasoning_effort).toBe('high');
  });

  it('omits reasoning_effort for legacy chat models even when effort is given', () => {
    expect(build('gpt-4o', { effort: 'max' }).reasoning_effort).toBeUndefined();
  });

  it('omits reasoning_effort for a reasoning model when no effort is given', () => {
    expect(build('gpt-5.5', {}).reasoning_effort).toBeUndefined();
  });
});


describe('openAiRejectsReasoningEffortWithTools', () => {
  it('is true for the gpt-5 family, false for o-series and legacy chat models', () => {
    expect(openAiRejectsReasoningEffortWithTools('gpt-5.5')).toBe(true);
    expect(openAiRejectsReasoningEffortWithTools('gpt-5.5-pro')).toBe(true);
    expect(openAiRejectsReasoningEffortWithTools('gpt-5-mini')).toBe(true);
    expect(openAiRejectsReasoningEffortWithTools('o3')).toBe(false);
    expect(openAiRejectsReasoningEffortWithTools('gpt-4o')).toBe(false);
  });

  it('is true for the gpt-6 family (live-probed 2026-09-10)', () => {
    // "Function tools with reasoning_effort are not supported for gpt-6-astra
    // in /v1/chat/completions." The documented 'none' escape hatch is itself
    // rejected on this family, so dropping/rerouting is the only option.
    expect(openAiRejectsReasoningEffortWithTools('gpt-6-astra')).toBe(true);
    expect(openAiRejectsReasoningEffortWithTools('gpt-7-whatever')).toBe(false);
  });
});

describe('OpenAIProvider — reasoning_effort + function tools (gpt-5 chat/completions 400 guard)', () => {
  let provider: OpenAIProvider;
  beforeEach(() => {
    vi.clearAllMocks();
    provider = new OpenAIProvider();
  });
  const build = (model: string, options: unknown): Record<string, unknown> =>
    (provider as unknown as {
      buildChatCompletionPayload: (m: string, msgs: ChatMessage[], o: unknown, s: boolean) => Record<string, unknown>;
    }).buildChatCompletionPayload(model, messages, options, false);

  const TOOLS = [{ type: 'function', function: { name: 'emit', parameters: { type: 'object', properties: {} } } }];

  it('DROPS reasoning_effort when a gpt-5 request carries function tools (would 400 otherwise)', () => {
    const payload = build('gpt-5.5', { effort: 'max', tools: TOOLS });
    expect(payload.reasoning_effort).toBeUndefined();
    expect(payload.tools).toEqual(TOOLS); // tools still sent
  });

  it('KEEPS reasoning_effort for a gpt-5 request with NO tools', () => {
    expect(build('gpt-5.5', { effort: 'max' }).reasoning_effort).toBe('xhigh');
  });

  it('KEEPS reasoning_effort for an o-series request WITH tools (o-series accepts the combo)', () => {
    const payload = build('o3', { effort: 'high', tools: TOOLS });
    expect(payload.reasoning_effort).toBe('high');
    expect(payload.tools).toEqual(TOOLS);
  });

  it('ignores an empty tools array (no incompatibility to guard against)', () => {
    expect(build('gpt-5.5', { effort: 'max', tools: [] }).reasoning_effort).toBe('xhigh');
  });

  it('DROPS reasoning_effort when a gpt-6 request carries function tools', () => {
    const payload = build('gpt-6-astra', { effort: 'max', tools: TOOLS });
    expect(payload.reasoning_effort).toBeUndefined();
    expect(payload.tools).toEqual(TOOLS);
  });

  it('KEEPS reasoning_effort (max -> xhigh chat ceiling) for gpt-6 with NO tools', () => {
    expect(build('gpt-6-astra', { effort: 'max' }).reasoning_effort).toBe('xhigh');
    expect(build('gpt-6-astra', { effort: 'high' }).reasoning_effort).toBe('high');
  });
});
