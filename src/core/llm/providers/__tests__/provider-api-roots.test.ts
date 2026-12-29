import { describe, expect, it } from 'vitest';
import { isCustomBaseUrl } from '../provider-api-roots.js';

describe('isCustomBaseUrl', () => {
  it.each([
    'https://api.openai.com/v1',
    ' https://API.OPENAI.com:443/v1// ',
    'https://us.api.openai.com/v1',
    'https://ae.api.openai.com/v1',
  ])("reads %j as OpenAI's own endpoint", (url) => {
    expect(isCustomBaseUrl('openai', url)).toBe(false);
  });

  it.each([
    'http://localhost:8880/v1',
    'https://gateway.example/v1',
    'http://api.openai.com/v1',
    'https://api.openai.com',
    'https://api.openai.com.example/v1',
    'not a url',
  ])("reads %j as an endpoint of the host's own", (url) => {
    expect(isCustomBaseUrl('openai', url)).toBe(true);
  });

  it('reads an unset URL as the own endpoint, and any URL of a provider with no documented root as custom', () => {
    expect(isCustomBaseUrl('openai', undefined)).toBe(false);
    expect(isCustomBaseUrl('ollama', undefined)).toBe(false);
    expect(isCustomBaseUrl('ollama', 'http://localhost:11434')).toBe(true);
  });
});
