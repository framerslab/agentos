import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SPEECH_RETIREMENTS, assertSpeechAvailable, speechEndpointShutdown } from '../retirements.js';
describe('versioned speech retirement policy', () => {
  it('records source-backed deadlines and forbids retiring providers in hosted selection', () => {
    expect(SPEECH_RETIREMENTS).toHaveLength(6);
    expect(SPEECH_RETIREMENTS[0]!.shutdownAt).toBe('2026-11-13T05:01:00Z');
    for (const row of SPEECH_RETIREMENTS) {
      expect(row.source.startsWith('https://')).toBe(true);
      expect(() => assertSpeechAvailable(row.providerId, row.modelId, Date.parse('2026-10-12T00:00:00Z'), 'hosted')).toThrow('retirement');
      expect(() => assertSpeechAvailable(row.providerId, row.modelId, Date.parse(row.shutdownAt), 'local')).toThrow('retirement');
      expect(() => assertSpeechAvailable(row.providerId, row.modelId, Date.parse(row.shutdownAt) - 1, 'local')).not.toThrow();
      expect(() => assertSpeechAvailable(row.providerId, row.modelId, Date.parse('2026-10-12T00:00:00Z'), 'local', 'default')).toThrow('retirement');
    }
    expect(() => assertSpeechAvailable('fixture-local', 'weights-a', Date.now(), 'local')).not.toThrow();
  });
  it('fails thirty days ahead of shutdown if retained constructors still make a retiring automatic choice', () => {
    const now = Date.now();
    const sources = [
      readFileSync(new URL('../SpeechRuntime.ts', import.meta.url), 'utf8'),
      readFileSync(new URL('../providers/OpenAITextToSpeechProvider.ts', import.meta.url), 'utf8'),
      readFileSync(new URL('../providerCatalog.ts', import.meta.url), 'utf8'),
      readFileSync(new URL('../../voice-pipeline/env-constructor.ts', import.meta.url), 'utf8'),
      readFileSync(new URL('../../voice-pipeline/providers/OpenAIBatchTTS.ts', import.meta.url), 'utf8'),
      readFileSync(new URL('../providers/OpenAIRealtimeTextToSpeechProvider.ts', import.meta.url), 'utf8'),
      readFileSync(new URL('../../voice-pipeline/providers/OpenAIRealtimeBatchTTS.ts', import.meta.url), 'utf8'),
    ];
    for (const row of SPEECH_RETIREMENTS) {
      if (now < Date.parse(row.shutdownAt) - 30 * 86400000) continue;
      if (row.providerId === 'hume') expect(sources[3]).not.toMatch(/if\s*\(humeKey\)\s*\{/);
      else for (const source of sources) expect(source).not.toMatch(new RegExp(`(?:\\?\\?|defaultModel:)\\s*['"]${row.modelId}['"]`));
    }
  });
  it('lists the alias gpt-4o-mini-tts beside its dated snapshots, for the same day', () => {
    const shutdown = Date.parse('2027-01-06T00:00:00Z');
    const openai = SPEECH_RETIREMENTS.filter((row) => row.providerId === 'openai');
    expect(openai.map((row) => row.modelId)).toEqual([
      'tts-1',
      'tts-1-hd',
      'gpt-4o-mini-tts',
      'gpt-4o-mini-tts-2025-03-20',
      'gpt-4o-mini-tts-2025-12-15',
    ]);
    const alias = openai.find((row) => row.modelId === 'gpt-4o-mini-tts');
    expect(alias).toEqual({
      providerId: 'openai',
      modelId: 'gpt-4o-mini-tts',
      shutdownAt: '2027-01-06T00:00:00Z',
      source: 'https://developers.openai.com/api/docs/deprecations.md',
      replacement: 'gpt-realtime-2.1-mini',
      replacementProtocol: 'realtime',
    });
    // A model a host names itself is served until the day, and refused from it.
    expect(() => assertSpeechAvailable('openai', 'gpt-4o-mini-tts', shutdown - 1, 'provider')).not.toThrow();
    expect(() => assertSpeechAvailable('openai', 'gpt-4o-mini-tts', shutdown, 'provider')).toThrow('retirement');
    expect(() => assertSpeechAvailable('openai', 'gpt-4o-mini-tts', shutdown + 86400000, 'provider')).toThrow('retirement');
    // As a default it is refused at once.
    expect(() => assertSpeechAvailable('openai', 'gpt-4o-mini-tts', shutdown - 1, 'provider', 'default')).toThrow('retirement');
    // The replacement is no row.
    expect(() => assertSpeechAvailable('openai', 'gpt-realtime-2.1-mini', shutdown + 86400000, 'provider', 'default')).not.toThrow();
  });
  it("dates the shutdown of each model of OpenAI's speech endpoint, and of no other model", () => {
    const endpoint = SPEECH_RETIREMENTS.filter((row) => row.providerId === 'openai').map((row) => row.modelId);
    expect(endpoint).toHaveLength(5);
    for (const model of endpoint) expect(speechEndpointShutdown(model)).toBe(Date.parse('2027-01-06T00:00:00Z'));
    for (const other of [undefined, '', '*', 'gpt-realtime-2.1-mini', 'eleven_v4', 'gpt-4o-mini-transcribe']) {
      expect(speechEndpointShutdown(other)).toBeUndefined();
    }
  });
});
