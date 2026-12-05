import { z } from 'zod';
import { VoiceAdapterManifestSchema, type ScopedVoiceAdapter } from '../../speech/VoiceAdapter.js';
import { AdaptiveVadSession } from '../../voice-pipeline/AdaptiveVadSession.js';

const options = z.strictObject({
  minSpeechDurationMs: z.number().positive().optional(),
  maxSilenceDurationMsInSpeech: z.number().positive().optional(),
  vadSensitivityFactor: z.number().positive().optional(),
  energySmoothingFrames: z.number().int().positive().max(256).optional(),
  thresholdRatio: z.number().min(1).optional(),
});

/** Describes the built-in PCM VAD for the configured call languages. No credential is required. */
export function adaptiveVadSessionAdapter(languages: readonly string[] = ['en']): ScopedVoiceAdapter<'vad-session'> {
  return {
    voiceAdapterVersion: 1,
    kind: 'vad-session',
    manifest: VoiceAdapterManifestSchema.parse({ providerId: 'agentos-adaptive-vad', locality: 'local', modelId: 'adaptive-vad',
      modelRevision: 'v1', languages, sampleRates: [16000], codecs: ['pcm_f32le'], voices: [], streaming: false,
      scoped: true, boundedRequests: true, cancellation: 'native_abort', usage: true, awaitedOutput: true, conformanceRef: 'adaptive-vad-v1' }),
    options,
    async create(_scope, selection) {
      const config = options.parse(selection.options);
      const value = new AdaptiveVadSession({ ...config,
        vadSensitivityFactor: config.vadSensitivityFactor ?? Math.max(0.01, (selection.threshold ?? 0.5) * 2),
      });
      return {
        value,
        async fence(generation) { value.fence(generation); return { stopped: true, evidenceRef: 'adaptive-vad-stopped' }; },
        dispose: () => value.dispose(),
      };
    },
  };
}
