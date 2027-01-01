import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentOSConfig } from '../AgentOSConfig.js';

describe('createAgentOSConfig and MAX_TOOL_CALL_ITERATIONS', () => {
  beforeEach(() => {
    vi.stubEnv('DATABASE_URL', 'file:./steps-config-test.sqlite');
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');
    vi.stubEnv('REQUESTY_API_KEY', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    { value: '', read: undefined },
    { value: '12', read: 12 },
    // not cut down to a whole number that the host did not write
    { value: '12.5', read: 12.5 },
    { value: '12 steps', read: Number.NaN },
  ])('reads "$value" as $read', async ({ value, read }) => {
    vi.stubEnv('MAX_TOOL_CALL_ITERATIONS', value);
    expect((await createAgentOSConfig()).orchestratorConfig.maxToolCallIterations).toBe(read);
  });
});
