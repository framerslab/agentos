import { describe, it, expect, beforeEach } from 'vitest';

import { AnthropicProvider } from '../implementations/AnthropicProvider';
import type { ChatMessage } from '../IProvider';

/**
 * Task budgets (beta `task-budgets-2026-03-13`): a token total the model sees
 * counted down while it writes, so a long answer paces its thinking and its
 * text inside the total instead of being cut at `max_tokens`. It rides
 * `output_config.task_budget`, passed through `customModelParams`, and the API
 * takes it only beside the beta header, which the provider adds exactly when
 * the body carries the field.
 */

const MESSAGES: ChatMessage[] = [
  { role: 'system', content: 'You are a test.' },
  { role: 'user', content: 'Write the whole file.' },
];

describe('AnthropicProvider task-budget plumbing', () => {
  let provider: AnthropicProvider;

  beforeEach(async () => {
    provider = new AnthropicProvider();
    await provider.initialize({ apiKey: 'test-key' });
  });

  it('keeps a passthrough output_config with its task budget and its effort on the payload', () => {
    const payload = (provider as any).buildRequestPayload(
      'claude-opus-5-5',
      MESSAGES,
      {
        maxTokens: 128000,
        customModelParams: {
          output_config: { effort: 'high', task_budget: { type: 'tokens', total: 120000 } },
        },
      },
      true,
    );
    expect(payload.output_config).toMatchObject({
      effort: 'high',
      task_budget: { type: 'tokens', total: 120000 },
    });
  });

  it('adds the task-budget beta header exactly when the payload carries a task budget', () => {
    const withBudget = (provider as any).betaHeaders({
      output_config: { effort: 'high', task_budget: { type: 'tokens', total: 120000 } },
    });
    expect(withBudget['anthropic-beta']).toBe('task-budgets-2026-03-13');

    expect((provider as any).betaHeaders({ output_config: { effort: 'high' } })['anthropic-beta']).toBeUndefined();
    expect((provider as any).betaHeaders({})['anthropic-beta']).toBeUndefined();
    expect((provider as any).betaHeaders({ output_config: null })['anthropic-beta']).toBeUndefined();
  });

  it('comma-joins the task-budget beta with the interleaved-thinking beta', () => {
    const headers = (provider as any).betaHeaders({
      thinking: { type: 'adaptive' },
      output_config: { task_budget: { type: 'tokens', total: 64000 } },
    });
    expect(headers['anthropic-beta']).toBe('interleaved-thinking-2025-05-14,task-budgets-2026-03-13');
  });
});
