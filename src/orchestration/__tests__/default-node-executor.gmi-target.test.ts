/**
 * @file default-node-executor.gmi-target.test.ts
 * Which provider, model and credentials a default `gmi` node hands
 * `generateText()`. A node's own `llm` assignment wins; the executor's `apiKey`,
 * `baseUrl` and `model` belong to the executor's provider, so a node assigned
 * another provider never carries them to it. `generateText()` is replaced with
 * a recorder: the call's options are the observable result.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GraphNode, GraphState, NodeLlmConfig } from '../ir/types';
import { createDefaultNodeExecutor, type DefaultNodeExecutorOptions } from '../runtime/DefaultNodeExecutor';
import { clearProviderPriority, setProviderPriority } from '../../api/runtime/provider-priority';
import { clearDefaultProvider, setDefaultProvider } from '../../api/runtime/global-default';

const mockGenerateText = vi.fn();

vi.mock('../../api/generateText.js', () => ({
  generateText: (...args: unknown[]) => mockGenerateText(...args),
}));

const state: Partial<GraphState> = { input: { topic: 'billing' }, scratch: {}, artifacts: {} };

const gmiNodeWith = (llm?: Partial<NodeLlmConfig>): GraphNode => ({
  id: 'think',
  type: 'gmi',
  executorConfig: { type: 'gmi', instructions: 'Think.' },
  executionMode: 'react_bounded',
  effectClass: 'read',
  checkpoint: 'none',
  ...(llm ? { llm: llm as NodeLlmConfig } : {}),
});

/** Runs one gmi node and returns the options it passed to generateText(). */
async function callOptions(options: DefaultNodeExecutorOptions, llm?: Partial<NodeLlmConfig>): Promise<Record<string, unknown>> {
  const result = await createDefaultNodeExecutor(options).execute(gmiNodeWith(llm), state);
  expect(result.success).toBe(true);
  expect(mockGenerateText).toHaveBeenCalledTimes(1);
  return mockGenerateText.mock.calls[0][0] as Record<string, unknown>;
}

const openaiRuntime: DefaultNodeExecutorOptions = {
  provider: 'openai',
  model: 'gpt-4o',
  apiKey: 'sk-openai-runtime',
  baseUrl: 'https://openai-proxy.example',
};

beforeEach(() => {
  mockGenerateText.mockReset();
  mockGenerateText.mockResolvedValue({ text: 'Done.', toolCalls: [], finishReason: 'stop' });
});

afterEach(() => {
  vi.unstubAllEnvs();
  clearProviderPriority();
  clearDefaultProvider();
});

/** An environment whose provider detection reaches OpenAI, as generateText() resolves a bare model id. */
function openaiInEnvironment(): void {
  vi.stubEnv('OPENAI_API_KEY', 'sk-openai-environment');
  setProviderPriority(['openai']);
}

describe('default gmi executor: the provider a node calls', () => {
  it('a node assigned another provider calls it without the runtime key, base URL or model', async () => {
    const options = await callOptions(openaiRuntime, { providerId: 'anthropic', model: 'claude-node-model' });
    expect(options).toMatchObject({ provider: 'anthropic', model: 'claude-node-model' });
    expect(options).not.toHaveProperty('apiKey');
    expect(options).not.toHaveProperty('baseUrl');
  });

  it("a node assigned only another provider gets that provider's default model, not the runtime's", async () => {
    const options = await callOptions(openaiRuntime, { providerId: 'anthropic' });
    expect(options.provider).toBe('anthropic');
    expect(options).not.toHaveProperty('model');
    expect(options).not.toHaveProperty('apiKey');
  });

  it("a node assigned the runtime's own provider keeps the runtime key and base URL", async () => {
    const options = await callOptions(openaiRuntime, { providerId: 'openai', model: 'gpt-4o-mini' });
    expect(options).toMatchObject({
      provider: 'openai',
      model: 'gpt-4o-mini',
      apiKey: 'sk-openai-runtime',
      baseUrl: 'https://openai-proxy.example',
    });
  });

  it("the runtime's provider is read from its model's prefix when `provider` is not set", async () => {
    const options = await callOptions({ model: 'openai:gpt-4o', apiKey: 'sk-openai-runtime' }, { providerId: 'openai', model: 'gpt-4o-mini' });
    expect(options).toMatchObject({ provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-openai-runtime' });
  });

  it('a node with no assignment calls the runtime provider with its key, base URL and model', async () => {
    const options = await callOptions(openaiRuntime);
    expect(options).toMatchObject(openaiRuntime);
  });
});

describe('default gmi executor: the provider a bare model resolves to owns the runtime credentials', () => {
  const bareRuntime: DefaultNodeExecutorOptions = {
    model: 'gpt-4o',
    apiKey: 'sk-openai-runtime',
    baseUrl: 'https://openai-proxy.example',
  };

  it('a node assigned the provider the bare model resolves to keeps the runtime key and base URL', async () => {
    openaiInEnvironment();
    const options = await callOptions(bareRuntime, { providerId: 'openai', model: 'gpt-4o-mini' });
    expect(options).toMatchObject({
      provider: 'openai',
      model: 'gpt-4o-mini',
      apiKey: 'sk-openai-runtime',
      baseUrl: 'https://openai-proxy.example',
    });
  });

  it('a node assigned another provider leaves the bare model and its credentials behind', async () => {
    openaiInEnvironment();
    const options = await callOptions(bareRuntime, { providerId: 'anthropic' });
    expect(options.provider).toBe('anthropic');
    expect(options).not.toHaveProperty('model');
    expect(options).not.toHaveProperty('apiKey');
    expect(options).not.toHaveProperty('baseUrl');
  });

  it("credentials with neither provider nor model belong to the setDefaultProvider() default's provider", async () => {
    setProviderPriority([]);
    setDefaultProvider({ provider: 'openai' });
    const options = await callOptions({ apiKey: 'sk-openai-runtime' }, { providerId: 'openai' });
    expect(options).toMatchObject({ provider: 'openai', apiKey: 'sk-openai-runtime' });
  });

  it('a model-only assignment whose prefix names another provider calls it without the runtime key or base URL', async () => {
    const options = await callOptions(
      { model: 'openai:gpt-4o', apiKey: 'sk-openai-runtime', baseUrl: 'https://openai-proxy.example' },
      { model: 'anthropic:claude-node-model' },
    );
    expect(options.model).toBe('anthropic:claude-node-model');
    expect(options).not.toHaveProperty('apiKey');
    expect(options).not.toHaveProperty('baseUrl');
  });

  it("a model-only assignment that stays on the runtime's provider keeps the runtime key and base URL", async () => {
    const options = await callOptions(openaiRuntime, { model: 'gpt-4o-mini' });
    expect(options).toMatchObject({
      provider: 'openai',
      model: 'gpt-4o-mini',
      apiKey: 'sk-openai-runtime',
      baseUrl: 'https://openai-proxy.example',
    });
  });

  it('a runtime whose provider resolves to nothing never hands its credentials to an assigned provider', async () => {
    setProviderPriority([]);
    const options = await callOptions(bareRuntime, { providerId: 'openai' });
    expect(options.provider).toBe('openai');
    expect(options).not.toHaveProperty('apiKey');
    expect(options).not.toHaveProperty('baseUrl');
  });
});

describe('default gmi executor: no provider configured', () => {
  it('a setDefaultProvider() default naming only a model keeps the placeholder: generateText() reads no model without a provider', async () => {
    setProviderPriority([]);
    setDefaultProvider({ model: 'gpt-4o-mini' });
    const result = await createDefaultNodeExecutor().execute(gmiNodeWith(), state);
    expect(result).toMatchObject({ success: true, output: 'gmi-placeholder' });
    expect(mockGenerateText).not.toHaveBeenCalled();
  });
});

describe('default gmi executor: a model that wrote no text', () => {
  it('lists the tool results and errors when the tool rounds ran out', async () => {
    mockGenerateText.mockResolvedValue({
      text: '',
      finishReason: 'tool-calls',
      toolCalls: [
        { name: 'get_status', args: {}, result: { healthy: true } },
        { name: 'get_owner', args: {}, error: 'owner service down' },
      ],
    });
    const result = await createDefaultNodeExecutor({ provider: 'openai' }).execute(gmiNodeWith(), state);
    expect(result.success).toBe(true);
    expect(result.output).toBe(
      [
        '[max_iterations_reached before final summary; surfacing raw tool activity]',
        '',
        'Tool: get_status',
        'Result:',
        '{"healthy":true}',
        '',
        'Tool: get_owner',
        'Error: owner service down',
      ].join('\n'),
    );
    expect(result.metadata).toMatchObject({ toolCalls: 1, toolErrors: 1, iterationsExhausted: true });
  });

  it('keeps the model text when there is some', async () => {
    mockGenerateText.mockResolvedValue({
      text: 'Billing is healthy.',
      finishReason: 'stop',
      toolCalls: [{ name: 'get_status', args: {}, result: { healthy: true } }],
    });
    const result = await createDefaultNodeExecutor({ provider: 'openai' }).execute(gmiNodeWith(), state);
    expect(result.output).toBe('Billing is healthy.');
  });
});
