/**
 * @file openai-reasoning-room.test.ts
 * The output cap and effort an internal call sends: an OpenAI reasoning model counts its reasoning against the cap, so
 * a cap sized for the answer gets room on top and the call asks for low effort. Any other model gets the cap as it is.
 */
import { describe, expect, it } from 'vitest';
import { openAIReasoningRoom } from '../openaiModelFamilies';

describe('openAIReasoningRoom', () => {
  it.each([
    'gpt-6-luna',
    'GPT-6.2-SOL',
    'openai:gpt-6-luna',
    'openai/gpt-6-luna',
    'openrouter:openai/gpt-6-luna',
    'openai/gpt-6-luna:nitro',
    'gpt-5.4-mini',
    'o3',
  ])('asks %s for low effort, with 1,024 tokens on top of a small cap', (modelId) => {
    expect(openAIReasoningRoom(modelId, 200)).toEqual({ maxTokens: 200 + 1024, effort: 'low' });
  });

  it('gives a larger cap as many tokens again', () => {
    expect(openAIReasoningRoom('gpt-6.2-sol', 4000)).toEqual({ maxTokens: 8000, effort: 'low' });
  });

  it.each([
    'gpt-4o-mini',
    'openai/gpt-4.1',
    'claude-haiku-5-5',
    'openrouter:anthropic/claude-sonnet-5.5',
    'gemini-3.5-flash-lite',
    'llama3.2',
  ])('leaves the cap of %s as it is and names no effort', (modelId) => {
    expect(openAIReasoningRoom(modelId, 200)).toEqual({ maxTokens: 200 });
  });
});
