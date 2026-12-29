import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveSeatCredentials, availabilityOf, agencyProviderOf, agencyModelOf, seatHealthId } from '../resolve.js';
import { setDefaultProvider, clearDefaultProvider } from '../../global-default.js';
import { globalLLMProviderHealth } from '../../../../core/safety/LLMProviderHealthRegistry.js';
import type { AgencyOptions } from '../../../types.js';

const agency = (o: Partial<AgencyOptions>): AgencyOptions => ({ agents: {}, ...o });
beforeEach(() => globalLLMProviderHealth.reset());
afterEach(() => { vi.unstubAllEnvs(); clearDefaultProvider(); });

describe('resolveSeatCredentials', () => {
  it('provider: own, else a known prefix of model, else the agency level read the same way', () => {
    expect(resolveSeatCredentials({ provider: 'xai', model: 'grok-4', inherits: true }, agency({ provider: 'openai' }))).toMatchObject({ ok: true, value: { provider: 'xai', model: 'grok-4' } });
    expect(resolveSeatCredentials({ model: 'anthropic:claude-opus-5-5', inherits: true }, agency({ provider: 'openai' }))).toMatchObject({ ok: true, value: { provider: 'anthropic', model: 'claude-opus-5-5' } });
    expect(resolveSeatCredentials({ inherits: true }, agency({ model: 'openai:gpt-4.1' }))).toMatchObject({ ok: true, value: { provider: 'openai', model: 'gpt-4.1' } });
    expect(resolveSeatCredentials({ inherits: true }, agency({}))).toMatchObject({ ok: false, reason: 'no provider' });
    expect(agencyProviderOf(agency({ model: 'gemini:gemini-2.5-flash' }))).toBe('gemini');
    expect(agencyProviderOf(agency({ model: 'bf16/auto:fast' }))).toBe('bf16');
    expect(resolveSeatCredentials({ model: 'bf16/auto', inherits: true }, agency({}))).toMatchObject({
      ok: true,
      value: { provider: 'bf16', model: 'bf16/auto' },
    });
    expect(resolveSeatCredentials({ model: 'bf16/auto:fast', inherits: true }, agency({ provider: 'openai' }))).toMatchObject({
      ok: true,
      value: { provider: 'bf16', model: 'bf16/auto:fast' },
    });
    expect(resolveSeatCredentials({ inherits: true }, agency({ model: 'bf16/auto:coding' }))).toMatchObject({
      ok: true,
      value: { provider: 'bf16', model: 'bf16/auto:coding' },
    });
    expect(resolveSeatCredentials({ provider: 'bf16', model: 'bf16/auto:fast', inherits: false }, agency({}))).toMatchObject({
      ok: true,
      value: { provider: 'bf16', model: 'bf16/auto:fast' },
    });
    // Wrapped BF16 vendor slugs (`bf16/<vendor>/<model>`) select bf16 and strip the wrapper
    // at both seat-level and agency-level without inheriting OpenAI credentials, while native
    // aliases like `bf16/auto` stay verbatim.
    vi.stubEnv('BF16_API_KEY', 'env-bf16');
    const openaiAgency = agency({
      provider: 'openai',
      model: 'gpt-4.1',
      apiKey: 'agency-openai-key',
      baseUrl: 'https://agency-openai.local/v1',
    });
    expect(
      resolveSeatCredentials(
        { model: 'bf16/deepseek/deepseek-v4.1-flash-uncensored', inherits: true },
        openaiAgency,
      ),
    ).toMatchObject({
      ok: true,
      value: {
        provider: 'bf16',
        model: 'deepseek/deepseek-v4.1-flash-uncensored',
        apiKey: 'env-bf16',
        baseUrl: undefined,
      },
    });
    expect(
      resolveSeatCredentials(
        { provider: 'bf16', model: 'bf16/deepseek/deepseek-v4.1-flash-uncensored', inherits: true },
        openaiAgency,
      ),
    ).toMatchObject({
      ok: true,
      value: {
        provider: 'bf16',
        model: 'deepseek/deepseek-v4.1-flash-uncensored',
        apiKey: 'env-bf16',
        baseUrl: undefined,
      },
    });
    const wrappedBf16Agency = agency({
      model: 'bf16/deepseek/deepseek-v4.1-flash-uncensored',
      apiKey: 'agency-bf16-key',
    });
    expect(agencyProviderOf(wrappedBf16Agency)).toBe('bf16');
    expect(agencyModelOf(wrappedBf16Agency)).toBe('deepseek/deepseek-v4.1-flash-uncensored');
    expect(resolveSeatCredentials({ inherits: true }, wrappedBf16Agency)).toMatchObject({
      ok: true,
      value: {
        provider: 'bf16',
        model: 'deepseek/deepseek-v4.1-flash-uncensored',
        apiKey: 'agency-bf16-key',
      },
    });
    expect(agencyModelOf(agency({ provider: 'bf16', model: 'bf16/deepseek/deepseek-v4.1-flash-uncensored' }))).toBe(
      'deepseek/deepseek-v4.1-flash-uncensored',
    );
    expect(agencyModelOf(agency({ provider: 'bf16', model: 'bf16/auto' }))).toBe('bf16/auto');
    expect(
      resolveSeatCredentials(
        { provider: 'ollama', model: 'bf16/auto', baseUrl: 'http://127.0.0.1:11434', inherits: true },
        agency({}),
      ),
    ).toMatchObject({
      ok: true,
      value: { provider: 'ollama', model: 'bf16/auto' },
    });
  });
  it('model: own, else the agency model on the agency provider, else the provider default text model', () => {
    vi.stubEnv('XAI_API_KEY', 'x'); vi.stubEnv('ANTHROPIC_API_KEY', 'a');
    expect(resolveSeatCredentials({ provider: 'xai', inherits: true }, agency({ provider: 'anthropic', model: 'claude-opus-5-5' }))).toMatchObject({ ok: true, value: { provider: 'xai', model: 'grok-4.20-0309-non-reasoning' } });
    expect(resolveSeatCredentials({ provider: 'anthropic', inherits: true }, agency({ provider: 'anthropic', model: 'claude-opus-5-5' }))).toMatchObject({ ok: true, value: { model: 'claude-opus-5-5' } });
    expect(resolveSeatCredentials({ provider: 'stability', inherits: true }, agency({}))).toMatchObject({ ok: false, reason: 'no model' });
  });
  it('key and URL: own, the agency level only on the agency provider, a same-provider default, the environment; empty counts as missing', () => {
    vi.stubEnv('OPENAI_API_KEY', 'env-openai'); vi.stubEnv('ANTHROPIC_API_KEY', 'env-anthropic'); vi.stubEnv('OPENAI_BASE_URL', 'https://env.local/v1');
    const a = agency({ provider: 'openai', model: 'gpt-4.1', apiKey: 'agency-key', baseUrl: 'https://agency.local/v1' });
    expect(resolveSeatCredentials({ provider: 'openai', inherits: true }, a)).toMatchObject({ ok: true, value: { apiKey: 'agency-key', baseUrl: 'https://agency.local/v1' } });
    expect(resolveSeatCredentials({ provider: 'openai', apiKey: 'own', inherits: true }, a)).toMatchObject({ ok: true, value: { apiKey: 'own' } });
    expect(resolveSeatCredentials({ provider: 'openai', apiKey: '', inherits: true }, a)).toMatchObject({ ok: true, value: { apiKey: 'agency-key' } });
    expect(resolveSeatCredentials({ provider: 'anthropic', model: 'claude-opus-5-5', inherits: true }, a)).toMatchObject({ ok: true, value: { apiKey: 'env-anthropic', baseUrl: undefined } });
    expect(resolveSeatCredentials({ provider: 'openai', inherits: false }, a)).toMatchObject({ ok: true, value: { apiKey: 'env-openai', baseUrl: 'https://env.local/v1' } });
    setDefaultProvider({ provider: 'anthropic', apiKey: 'default-anthropic' });
    expect(resolveSeatCredentials({ provider: 'anthropic', model: 'x', inherits: false }, a)).toMatchObject({ ok: true, value: { apiKey: 'default-anthropic' } });
    setDefaultProvider({ apiKey: 'nameless' });
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    expect(resolveSeatCredentials({ provider: 'anthropic', model: 'x', inherits: false }, a)).toMatchObject({ ok: true, value: { apiKey: undefined } });
  });
  it('URL: a whitespace-only value counts as missing, as an empty one does, at every source', () => {
    vi.stubEnv('OPENAI_API_KEY', 'env-openai'); vi.stubEnv('OPENAI_BASE_URL', ' \t');
    const a = agency({ provider: 'openai', model: 'gpt-4.1', apiKey: 'agency-key', baseUrl: 'https://agency.local/v1' });
    expect(resolveSeatCredentials({ provider: 'openai', baseUrl: '  ', inherits: true }, a)).toMatchObject({ ok: true, value: { baseUrl: 'https://agency.local/v1' } });
    expect(resolveSeatCredentials({ provider: 'openai', inherits: true }, agency({ provider: 'openai', model: 'gpt-4.1', apiKey: 'agency-key', baseUrl: ' ' }))).toMatchObject({ ok: true, value: { baseUrl: undefined } });
    setDefaultProvider({ provider: 'openai', baseUrl: '\n' });
    expect(resolveSeatCredentials({ provider: 'openai', inherits: false }, a)).toMatchObject({ ok: true, value: { apiKey: 'env-openai', baseUrl: undefined } });
  });
  it('rejects a model prefix that disagrees with an explicit provider, except under ollama', () => {
    expect(resolveSeatCredentials({ provider: 'xai', model: 'anthropic:claude', inherits: true }, agency({}))).toMatchObject({ ok: false, reason: expect.stringMatching(/names provider "anthropic"/) });
    expect(resolveSeatCredentials({ provider: 'ollama', model: 'mistral:7b', baseUrl: 'http://127.0.0.1:11434', inherits: true }, agency({}))).toMatchObject({ ok: true, value: { provider: 'ollama', model: 'mistral:7b' } });
    // An agency-level Ollama tag is never split either: a seat that names nothing runs on it whole.
    expect(resolveSeatCredentials({ inherits: true }, agency({ provider: 'ollama', model: 'mistral:7b', baseUrl: 'http://127.0.0.1:11434' }))).toMatchObject({ ok: true, value: { provider: 'ollama', model: 'mistral:7b', baseUrl: 'http://127.0.0.1:11434' } });
  });
  it('an agency-level provider that disagrees with a known prefix of the agency model yields to the prefix, and the agency key follows the prefix', () => {
    vi.stubEnv('OPENAI_API_KEY', 'env-openai');
    // resolveModelOption sends the agency's own calls to the prefix's provider, whatever `provider` says.
    const a = agency({ provider: 'openai', model: 'anthropic:claude-opus-5-5', apiKey: 'agency-key' });
    expect(agencyProviderOf(a)).toBe('anthropic');
    expect(resolveSeatCredentials({ inherits: true }, a)).toMatchObject({ ok: true, value: { provider: 'anthropic', model: 'claude-opus-5-5', apiKey: 'agency-key' } });
    expect(resolveSeatCredentials({ provider: 'openai', model: 'gpt-4.1', inherits: true }, a)).toMatchObject({ ok: true, value: { provider: 'openai', apiKey: 'env-openai' } });
  });
});

describe('availabilityOf', () => {
  it('names what is missing, and an open breaker', () => {
    expect(availabilityOf({ provider: 'anthropic', model: 'x' })).toBe('no key (ANTHROPIC_API_KEY)');
    expect(availabilityOf({ provider: 'ollama', model: 'x' })).toBe('no base URL (OLLAMA_BASE_URL)');
    expect(availabilityOf({ provider: 'claude-code-cli', model: 'x' }, { binaryOnPath: () => false })).toBe('binary not found (claude)');
    expect(availabilityOf({ provider: 'gemini-cli', model: 'x' }, { binaryOnPath: () => true })).toBeUndefined();
    expect(availabilityOf({ provider: 'openai', model: 'x', apiKey: 'k' })).toBeUndefined();
  });
  it("reads the breaker of the key the entry's calls send: a failure on one key stops the entries on that key only", () => {
    vi.stubEnv('OPENAI_API_KEY', 'env-key');
    const onEnv = { provider: 'openai', model: 'x', apiKey: 'env-key' };
    const onOwn = { provider: 'openai', model: 'x', apiKey: 'k' };
    const auth = () => Object.assign(new Error('401'), { httpStatus: 401 });
    // The environment's key fails: the provider's own record opens, which an entry on that key shares.
    globalLLMProviderHealth.recordFailure('openai', auth());
    expect(availabilityOf(onEnv)).toBe('circuit open');
    expect(availabilityOf(onOwn)).toBeUndefined();
    // The entry's own key fails: its record opens, and the provider's other callers keep theirs.
    globalLLMProviderHealth.reset();
    globalLLMProviderHealth.recordFailure(seatHealthId(onOwn), auth());
    expect(availabilityOf(onOwn)).toBe('circuit open');
    expect(availabilityOf(onEnv)).toBeUndefined();
  });
});

describe('seatHealthId', () => {
  it("is the provider's own id for the key it has without the seat, and an id of the seat's own key and URL otherwise", () => {
    vi.stubEnv('OPENAI_API_KEY', 'env-key');
    expect(seatHealthId({ provider: 'openai', model: 'x', apiKey: 'env-key' })).toBe('openai');
    const own = seatHealthId({ provider: 'openai', model: 'x', apiKey: 'k' });
    expect(own).toMatch(/^openai@[0-9a-f]{12}$/);
    expect(seatHealthId({ provider: 'openai', model: 'x', apiKey: 'k', baseUrl: 'https://proxy.example/v1' })).not.toBe(own);
    expect(seatHealthId({ provider: 'openai', model: 'x', apiKey: 'k2' })).not.toBe(own);
  });
});
