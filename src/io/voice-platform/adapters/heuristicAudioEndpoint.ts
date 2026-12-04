import { z } from 'zod';
import { VoiceAdapterManifestSchema, type ScopedVoiceAdapter } from '../../speech/VoiceAdapter.js';
import { defaultAudioEndpoint } from '../../voice-pipeline/defaultAudioEndpoint.js';

const options = z.strictObject({ silenceTimeoutMs: z.number().nonnegative().optional() });

/** Describes the built-in heuristic endpoint for a host's configured call languages. */
export function heuristicAudioEndpointAdapter(languages: readonly string[] = ['en']): ScopedVoiceAdapter<'audio-endpoint'> {
  return {
    voiceAdapterVersion: 1,
    kind: 'audio-endpoint',
    manifest: VoiceAdapterManifestSchema.parse({ providerId: 'agentos-heuristic-endpoint', locality: 'local', modelId: 'heuristic-endpoint',
      modelRevision: 'v1', languages, sampleRates: [16000], codecs: ['pcm_f32le'], voices: [], streaming: false,
      scoped: true, boundedRequests: true, cancellation: 'native_abort', usage: true, awaitedOutput: true, conformanceRef: 'heuristic-endpoint-v1' }),
    options,
    async create(scope, selection) {
      const value = defaultAudioEndpoint(scope.policy.identity, options.parse(selection.options));
      return {
        value,
        async fence(generation) { await value.fence(generation); return { stopped: true, evidenceRef: 'heuristic-endpoint-stopped' }; },
        dispose: () => value.dispose(),
      };
    },
  };
}
