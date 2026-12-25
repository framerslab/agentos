import { describe, it, expect } from 'vitest';
import {
  findSpeechProviderCatalogEntry,
  isSpeechProviderConfigured,
  SPEECH_PROVIDER_CATALOG,
} from '../providerCatalog.js';

/**
 * Tests for the static speech provider catalog — verifies that key provider
 * entries exist with the expected metadata (streaming, availability, kind).
 * These tests act as regression guards against accidental catalog changes.
 */
describe('providerCatalog', () => {
  it('should have a deepgram-aura TTS entry with streaming enabled', () => {
    const entry = findSpeechProviderCatalogEntry('deepgram-aura');
    expect(entry).toBeDefined();
    expect(entry!.kind).toBe('tts');
    expect(entry!.streaming).toBe(true);
    expect(entry!.envVars).toContain('DEEPGRAM_API_KEY');
  });

  it('should have a deepgram-batch entry with streaming disabled', () => {
    const entry = findSpeechProviderCatalogEntry('deepgram-batch');
    expect(entry).toBeDefined();
    // Batch endpoint is synchronous, not streaming
    expect(entry!.streaming).toBe(false);
    expect(entry!.kind).toBe('stt');
  });

  it('should expose MiniMax HTTP, async, and WebSocket TTS capabilities', () => {
    const entry = findSpeechProviderCatalogEntry('minimax-tts');
    expect(entry).toMatchObject({
      kind: 'tts',
      streaming: true,
      defaultModel: 'speech-2.8-hd',
      envVars: ['MINIMAX_API_KEY'],
    });
    expect(entry?.features).toEqual(expect.arrayContaining(['async', 'websocket']));
  });

  it('should mark nvidia-nemo as unavailable (planned but not implemented)', () => {
    const entry = findSpeechProviderCatalogEntry('nvidia-nemo');
    expect(entry).toBeDefined();
    expect((entry as any).available).toBe(false);
  });

  it('should mark coqui as unavailable (planned but not implemented)', () => {
    const entry = findSpeechProviderCatalogEntry('coqui');
    expect((entry as any).available).toBe(false);
  });

  it('should mark bark as unavailable (planned but not implemented)', () => {
    const entry = findSpeechProviderCatalogEntry('bark');
    expect((entry as any).available).toBe(false);
  });

  it('should mark styletts2 as unavailable (planned but not implemented)', () => {
    const entry = findSpeechProviderCatalogEntry('styletts2');
    expect((entry as any).available).toBe(false);
  });

  it('should have azure-speech-stt with streaming disabled for the REST endpoint', () => {
    const entry = findSpeechProviderCatalogEntry('azure-speech-stt');
    // Azure REST API is batch-only; streaming requires the Speech SDK
    expect(entry!.streaming).toBe(false);
  });

  it('should have the openai-whisper entry as an STT provider', () => {
    const entry = findSpeechProviderCatalogEntry('openai-whisper');
    expect(entry).toBeDefined();
    expect(entry!.kind).toBe('stt');
  });

  it('should default OpenAI transcription to gpt-transcribe', () => {
    // OpenAI removes whisper-1 on 2027-02-26 and names gpt-live-transcribe or
    // gpt-transcribe as the replacement; gpt-transcribe serves recorded files.
    expect(findSpeechProviderCatalogEntry('openai-whisper')!.defaultModel).toBe('gpt-transcribe');
  });

  it('should default Deepgram batch transcription to nova-3', () => {
    // Deepgram lists nova-3 as its general-purpose model; DeepgramBatchSTTProvider
    // sends it when no model is configured.
    expect(findSpeechProviderCatalogEntry('deepgram-batch')!.defaultModel).toBe('nova-3');
  });

  it('should name no OpenAI TTS default model', () => {
    // Every model /v1/audio/speech takes shuts down on 2027-01-06, and OpenAI's
    // named replacement, gpt-realtime-2.1-mini, runs only on the Realtime API,
    // so the host names the model the speech endpoint is sent.
    expect(findSpeechProviderCatalogEntry('openai-tts')!.defaultModel).toBeUndefined();
  });

  it('should default OpenAI Realtime speech to gpt-realtime-2.1-mini and the voice marin', () => {
    // The replacement OpenAI names for the /v1/audio/speech models, which runs only on
    // the Realtime API; marin is a Realtime voice.
    const entry = findSpeechProviderCatalogEntry('openai-realtime')!;
    expect(entry.kind).toBe('tts');
    expect(entry.envVars).toEqual(['OPENAI_API_KEY']);
    expect(entry.defaultModel).toBe('gpt-realtime-2.1-mini');
    expect(entry.defaultVoice).toBe('marin');
  });

  it('should list OpenAI Realtime transcription as a streaming STT provider keyed by OPENAI_API_KEY', () => {
    const entry = findSpeechProviderCatalogEntry('openai-realtime-transcription');
    expect(entry).toBeDefined();
    expect(entry!.kind).toBe('stt');
    expect(entry!.streaming).toBe(true);
    expect(entry!.envVars).toEqual(['OPENAI_API_KEY']);
    expect(entry!.defaultModel).toBe('gpt-4o-mini-transcribe');
  });

  it('should mark whisper-local as unavailable (nothing implements it)', () => {
    expect(findSpeechProviderCatalogEntry('whisper-local')!.available).toBe(false);
  });

  it('should report an unavailable entry as not configured, local or keyed', () => {
    const unavailable = SPEECH_PROVIDER_CATALOG.filter((entry) => entry.available === false);
    expect(unavailable.map((entry) => entry.id)).toEqual(
      expect.arrayContaining(['whisper-local', 'nvidia-nemo', 'coqui', 'bark', 'styletts2'])
    );
    for (const entry of unavailable) expect(isSpeechProviderConfigured(entry, {})).toBe(false);
  });

  it('should report an available local entry as configured with no key, and a keyed one only with its keys', () => {
    expect(isSpeechProviderConfigured(findSpeechProviderCatalogEntry('agentos-adaptive-vad')!, {})).toBe(true);
    expect(isSpeechProviderConfigured(findSpeechProviderCatalogEntry('deepgram')!, {})).toBe(false);
    expect(isSpeechProviderConfigured(findSpeechProviderCatalogEntry('deepgram')!, { DEEPGRAM_API_KEY: 'dg' })).toBe(
      true
    );
  });

  it('should list moonshine-browser as a local streaming STT provider that runs in the browser', () => {
    const entry = findSpeechProviderCatalogEntry('moonshine-browser');
    expect(entry).toBeDefined();
    expect(entry!.kind).toBe('stt');
    expect(entry!.local).toBe(true);
    expect(entry!.streaming).toBe(true);
    expect(entry!.envVars).toEqual([]);
    expect(entry!.features).toEqual(['local', 'offline', 'streaming', 'browser']);
    expect(isSpeechProviderConfigured(entry!, {})).toBe(true);
  });
});
