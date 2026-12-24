/**
 * @file openai-reasoning-room.test.ts
 * The output cap and effort an internal call sends: a GPT-6 model counts its reasoning against the cap, so a cap sized
 * for the answer gets room on top and the call asks for low effort. Any other model gets the cap as it is.
 */
import { describe, expect, it } from 'vitest';
import { openAILowEffort, openAIReasoningRoom } from '../openaiModelFamilies';

describe('openAIReasoningRoom', () => {
  it.each([
    'gpt-6-luna',
    'GPT-6.2-SOL',
    'openai:gpt-6-luna',
    'openai/gpt-6-luna',
    'openrouter:openai/gpt-6-luna',
    'openai/gpt-6-luna:nitro',
    'gpt-6.3-astra-2026-12-17',
  ])('asks %s for low effort, with 1,024 tokens on top of a small cap', (modelId) => {
    expect(openAIReasoningRoom(modelId, 200)).toEqual({ maxTokens: 200 + 1024, effort: 'low' });
    expect(openAILowEffort(modelId)).toEqual({ effort: 'low' });
  });

  it('gives a larger cap as many tokens again, up to the most the family takes', () => {
    expect(openAIReasoningRoom('gpt-6.2-sol', 4000)).toEqual({ maxTokens: 8000, effort: 'low' });
    expect(openAIReasoningRoom('gpt-6.2-sol', 100_000)).toEqual({ maxTokens: 128_000, effort: 'low' });
    expect(openAIReasoningRoom('o4-mini', 60_000)).toEqual({ maxTokens: 100_000 });
  });

  it.each([
    // These do not reason until a call names an effort, so `low` would make them.
    'gpt-5.1', 'gpt-5.2', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano',
    // These refuse `low`.
    'gpt-5.2-pro', 'gpt-5.4-pro', 'gpt-5.5-pro',
    'gpt-5.5',
    'openai/o3',
  ])('gives %s the room and names no effort', (modelId) => {
    expect(openAIReasoningRoom(modelId, 200)).toEqual({ maxTokens: 200 + 1024 });
    expect(openAILowEffort(modelId)).toEqual({});
  });

  it.each([
    'gpt-4o-mini',
    'openai/gpt-4.1',
    'claude-haiku-5-5',
    'openrouter:anthropic/claude-sonnet-5.5',
    'gemini-3.5-flash-lite',
    'llama3.2',
    undefined,
  ])('leaves the cap of %s as it is and names no effort', (modelId) => {
    expect(openAIReasoningRoom(modelId, 200)).toEqual({ maxTokens: 200 });
    expect(openAILowEffort(modelId)).toEqual({});
  });
});
