import { describe, expect, it } from 'vitest';
import { AzureSpeechTTSProvider } from '../providers/AzureSpeechTTSProvider.js';
import { DeepgramTextToSpeechProvider } from '../providers/DeepgramTextToSpeechProvider.js';
import { ElevenLabsTextToSpeechProvider } from '../providers/ElevenLabsTextToSpeechProvider.js';
import { MiniMaxTextToSpeechProvider } from '../providers/MiniMaxTextToSpeechProvider.js';
import { OpenAIRealtimeTextToSpeechProvider } from '../providers/OpenAIRealtimeTextToSpeechProvider.js';
import { OpenAITextToSpeechProvider } from '../providers/OpenAITextToSpeechProvider.js';
import { SpeechRuntime } from '../SpeechRuntime.js';
import type { TextToSpeechProvider } from '../types.js';

/**
 * SpeechRuntime registers a voice before it builds it, with the flag the resolver matches `{ streaming }` against. It
 * must be the one the provider itself declares, or a host that asks for streaming gets a voice that does not.
 */
describe('the streaming flag of a voice SpeechRuntime registers before it builds it', () => {
  const apiKey = 'fixture';
  const registry = new SpeechRuntime({
    env: {
      OPENAI_API_KEY: apiKey,
      ELEVENLABS_API_KEY: apiKey,
      DEEPGRAM_API_KEY: apiKey,
      AZURE_SPEECH_KEY: apiKey,
      AZURE_SPEECH_REGION: 'eastus',
      MINIMAX_API_KEY: apiKey,
    },
  }).getProviderRegistry();
  const providers: TextToSpeechProvider[] = [
    new OpenAIRealtimeTextToSpeechProvider({ apiKey }),
    new OpenAITextToSpeechProvider({ apiKey }),
    new ElevenLabsTextToSpeechProvider({ apiKey }),
    new DeepgramTextToSpeechProvider({ apiKey }),
    new AzureSpeechTTSProvider({ key: apiKey, region: 'eastus' }),
    new MiniMaxTextToSpeechProvider({ apiKey }),
  ];

  it('covers every built-in voice', () => {
    expect(providers.map((provider) => provider.id).sort()).toEqual(
      registry.list('tts').map((provider) => provider.id).sort()
    );
  });

  it.each(providers.map((provider) => [provider.id, provider.supportsStreaming] as const))(
    'of %s is the %s its provider declares',
    (id, supportsStreaming) => {
      expect(registry.getTtsProvider(id)?.supportsStreaming).toBe(supportsStreaming);
    }
  );
});
