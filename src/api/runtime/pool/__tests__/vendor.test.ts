import { afterEach, describe, expect, it, vi } from 'vitest';
import { vendorOf, makerOfHostedModel, sameModelId, normalizeVendor } from '../vendor.js';

afterEach(() => vi.unstubAllEnvs());

describe('vendorOf', () => {
  it.each([
    ['anthropic', 'claude-opus-5-5', 'anthropic'], ['claude-code-cli', 'claude-sonnet-4-6', 'anthropic'], ['openai', 'gpt-6-astra', 'openai'],
    ['gemini', 'gemini-3.1-pro-preview', 'google'], ['gemini', 'models/gemini-2.5-flash', 'google'], ['gemini-cli', 'gemini-3.5-flash', 'google'],
    ['xai', 'grok-4', 'xai'], ['mistral', 'mistral-large-latest', 'mistral'],
    ['openrouter', 'anthropic/claude-opus-5-5', 'anthropic'], ['openrouter', 'meta-llama/llama-3.3-70b-instruct:free', 'meta'], ['openrouter', 'x-ai/grok-4', 'xai'],
    ['together', 'meta-llama/Llama-3.3-70B-Instruct-Turbo', 'meta'], ['together', 'mistralai/Mixtral-8x7B', 'mistral'], ['groq', 'openai/gpt-oss-120b', 'openai'],
    ['venice', 'venice-uncensored-1-2', 'venice'], ['venice', 'venice-uncensored-role-play', 'venice'],
    ['venice', 'z-ai-glm-5-3-flash', 'zai'], ['venice', 'z-ai-glm-5-3', 'zai'], ['venice', 'zai-glm-5', 'zai'], ['venice', 'olafangensan-glm-4.7-flash-heretic', 'zai'],
    ['venice', 'qwen-2.5-vl', 'qwen'], ['venice', 'qwen3-235b', 'qwen'], ['venice', 'deepseek-r1-671b', 'deepseek'],
    ['venice', 'llama-3.3-70b', 'meta'], ['venice', 'meta-llama-3.3-70b', 'meta'],
    ['venice', 'mistral-31-24b', 'mistral'], ['venice', 'dolphin-mistral-24b', 'mistral'],
    ['bf16', 'deepseek/deepseek-v4.1-flash-uncensored', 'deepseek'], ['bf16', 'qwen/qwen4-35b-a3b-uncensored', 'qwen'],
    ['bf16', 'zai-org/glm-5.3-flash-uncensored', 'zai'], ['bf16', 'moonshotai/kimi-k3.1-pro-uncensored', 'moonshot'],
    ['bf16', 'bf16/deepseek/deepseek-v4.1-flash-uncensored', 'deepseek'],
    ['bf16', 'bf16/zai-org/glm-5.3-flash-uncensored', 'zai'],
    ['bf16', 'bf16/moonshotai/kimi-k3.1-pro-uncensored', 'moonshot'],
    ['voight', 'z-ai/glm-5.4', 'zai'], ['voight', 'qwen/qwen4-35b-a3b', 'qwen'], ['voight', 'mistralai/mistral-5-nano', 'mistral'],
  ])('%s %s is %s', (provider, model, vendor) => {
    expect(vendorOf(provider, model)).toBe(vendor);
  });
  it.each([['openrouter', 'openrouter/auto'], ['openrouter', 'gpt-4o'], ['bf16', 'bf16/auto'], ['bf16', 'bf16/auto:fast'], ['bf16', 'bf16/auto:coding'], ['bf16', 'bf16/bf16/auto'], ['groq', 'llama-3.3-70b-versatile'], ['ollama', 'llama3.2'], ['ollama', 'mistral:7b'], ['venice', 'custom-unprefixed-model']])('%s %s is unknown', (provider, model) => {
    expect(vendorOf(provider, model)).toBeUndefined();
  });
  it('a declared vendor wins, in any letter case and through the alias table', () => {
    expect(vendorOf('ollama', 'llama3.2', { vendor: 'Meta' })).toBe('meta');
    expect(vendorOf('together', 'meta-llama/x', { vendor: 'meta-llama' })).toBe('meta');
    expect(vendorOf('groq', 'x', { vendor: 'Alibaba' })).toBe('alibaba');
    expect(vendorOf('venice', 'custom-unprefixed-model', { vendor: 'Z-AI' })).toBe('zai');
  });
  it('a custom base URL, from the config or from the provider URL variable, makes a native provider unknown', () => {
    expect(vendorOf('openai', 'gpt-4.1', { baseUrl: 'https://proxy.local/v1' })).toBeUndefined();
    expect(vendorOf('openai', 'gpt-4.1', { baseUrl: 'https://api.openai.com/v1' })).toBe('openai');
    vi.stubEnv('OPENAI_BASE_URL', 'https://proxy.local/v1');
    expect(vendorOf('openai', 'gpt-4.1')).toBeUndefined();
    expect(vendorOf('anthropic', 'claude-opus-5-5')).toBe('anthropic');
  });
  it('an empty or whitespace-only base URL is unset, as every call reads it, so the next source decides the vendor', () => {
    vi.stubEnv('OPENAI_BASE_URL', '  ');
    expect(vendorOf('openai', 'gpt-4.1')).toBe('openai');
    expect(vendorOf('openai', 'gpt-4.1', { baseUrl: '' })).toBe('openai');
    vi.stubEnv('OPENAI_BASE_URL', 'https://proxy.local/v1');
    expect(vendorOf('openai', 'gpt-4.1', { baseUrl: '' })).toBeUndefined();
    expect(vendorOf('openai', 'gpt-4.1', { baseUrl: '  ' })).toBeUndefined();
  });
});

describe('helpers', () => {
  it('reads the maker prefix of a hosted model', () => {
    expect(makerOfHostedModel('mistralai/mistral-large')).toBe('mistral');
    expect(makerOfHostedModel('openrouter/auto')).toBeUndefined();
    expect(makerOfHostedModel('plain')).toBeUndefined();
  });
  it('equates model ids by the text after the last slash, ignoring case', () => {
    expect(sameModelId('gpt-6-astra', 'openai/gpt-6-astra')).toBe(true);
    expect(sameModelId('GPT-6-Astra', 'gpt-6-astra')).toBe(true);
    expect(sameModelId('gpt-6-astra', 'gpt-6-luna')).toBe(false);
  });
  it('normalizes vendor names', () => {
    expect(normalizeVendor('X-AI')).toBe('xai');
    expect(normalizeVendor('Google')).toBe('google');
  });
});
