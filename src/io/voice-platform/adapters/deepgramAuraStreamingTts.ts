import { z } from 'zod';
import type { CheckedWebSocket } from '../../../safety/egress/CheckedEgress.js';
import { VoiceAdapterManifestSchema, type ScopedVoiceAdapter } from '../../speech/VoiceAdapter.js';
import { defaultCapabilities } from '../../voice-pipeline/HealthyProvider.js';
import { pullStreamingTTS, type PullStreamingTTSSession } from '../../voice-pipeline/pullStreamingTTS.js';
import { copyAudioIdentity, sameVoiceGeneration, type StreamingTTSUsageEvent, type VoiceGeneration } from '../../voice-pipeline/types.js';
import { requireVoiceScope } from '../VoiceScopeContext.js';
import { deferred, waitForSocketClose } from './deepgramSocket.js';

const providerId = 'deepgram-aura';
const acceptedUnit = 'synthesis_accepted_character';
const options = z.strictObject({});

/** Immutable voice and credential registration for checked streaming synthesis. */
export interface DeepgramAuraAdapterOptions {
  modelId: string;
  modelRevision: string;
  languages: readonly string[];
  voices: ReadonlyArray<{ id: string; revision: string }>;
  credentialRef: string;
  origin?: string;
}

/** Opens one authorized synthesis attempt through checked egress and settles only after a confirmed close. */
export function deepgramAuraStreamingTtsAdapter(registration: DeepgramAuraAdapterOptions): ScopedVoiceAdapter<'streaming-tts'> {
  return {
    voiceAdapterVersion: 1, kind: 'streaming-tts',
    manifest: VoiceAdapterManifestSchema.parse({ providerId, locality: 'remote', modelId: registration.modelId,
      modelRevision: registration.modelRevision, languages: registration.languages, sampleRates: [16000, 24000],
      codecs: ['pcm_s16le'], voices: registration.voices, streaming: true, scoped: true, boundedRequests: true,
      cancellation: 'native_abort', usage: true, awaitedOutput: true, conformanceRef: 'deepgram-aura-scoped-v1',
      origin: registration.origin ?? 'https://api.deepgram.com', credentialRef: registration.credentialRef }),
    options,
    async create(scope, selection, runtime) {
      const { DeepgramAuraStreamingTTS } = await import('../../voice-pipeline/providers/DeepgramAuraStreamingTTS.js');
      const attempts = new Set<{ generation: VoiceGeneration; work: Promise<void>; close(): void }>();
      let disposed = false;
      return {
        value: {
          providerId, priority: 5, capabilities: defaultCapabilities({ streaming: true }),
          healthCheck: async () => ({ ok: true }),
          async startSession(config) {
            const voice = selection.voice?.id;
            const requestId = config?.call?.requestId;
            if (disposed || !config?.call || !requestId || !voice) throw new Error('scoped synthesis unavailable');
            const identity = copyAudioIdentity(config.call);
            requireVoiceScope(scope, identity.scopeId, identity.callId);
            const ready = deferred<PullStreamingTTSSession>();
            const final = deferred<StreamingTTSUsageEvent>();
            const closed = deferred<number>();
            let session: PullStreamingTTSSession | undefined;
            let socket: CheckedWebSocket | undefined;
            let accepted = 0;
            let stopped = false;
            const work = runtime.run(identity, 'initial', async (request) => {
              const maxCharacters = request.grant.maxQuantities[acceptedUnit];
              if (maxCharacters === undefined || !Number.isSafeInteger(maxCharacters) || maxCharacters < 1) throw new Error('synthesis character allowance required');
              const provider = new DeepgramAuraStreamingTTS({ apiKey: 'scoped-upgrade',
                socketFactory: async (url) => {
                  const target = new URL(url);
                  if (target.pathname !== '/v1/speak') throw new Error('synthesis path refused');
                  const opened = await request.socket(target.pathname + target.search, undefined, 'token');
                  socket = opened;
                  opened.once('close', (code: number) => closed.resolve(code));
                  return opened;
                },
              });
              const abort = () => session?.cancel();
              request.signal.addEventListener('abort', abort, { once: true });
              try {
                session = await pullStreamingTTS(provider).startSession({ call: { ...identity, requestId },
                  sampleRate: selection.sampleRate, voice, format: 'pcm' });
                const write = session.writeTokens.bind(session);
                session.writeTokens = async (text) => {
                  if (request.signal.aborted || accepted + text.length > maxCharacters) throw new Error('synthesis character allowance exhausted');
                  accepted += text.length;
                  await write(text);
                };
                session.on('usage', (usage: StreamingTTSUsageEvent) => { if (usage.final) final.resolve(usage); });
                request.signal.throwIfAborted();
                ready.resolve(session);
                const usage = await final.promise;
                // This supplier ends generation on a WebSocket close. An abnormal close is not a stop receipt.
                if (socket && socket.readyState === socket.OPEN) socket.close(1000);
                stopped = !!socket && await waitForSocketClose(socket, closed.promise) === 1000;
                if (!stopped && accepted) throw new Error('synthesis stop unconfirmed');
                return { value: undefined, usage: { [acceptedUnit]: usage.acceptedCharacters }, final: true };
              } finally {
                request.signal.removeEventListener('abort', abort);
                session?.close();
              }
            }, async () => {
              if (!stopped && accepted) throw new Error('synthesis stop unconfirmed');
              return { stopped: true, evidenceRef: 'deepgram-aura-closed' };
            });
            const attempt = { generation: { ...identity.generation }, work, close: () => session?.close() };
            attempts.add(attempt);
            const remove = () => { attempts.delete(attempt); };
            void work.then(remove, (error: unknown) => { remove(); ready.reject(error); });
            return ready.promise;
          },
        },
        async fence(generation) {
          runtime.fenceGeneration(generation);
          const matches = [...attempts].filter((attempt) => sameVoiceGeneration(attempt.generation, generation));
          for (const attempt of matches) attempt.close();
          await Promise.allSettled(matches.map((attempt) => attempt.work));
          await runtime.whenIdle();
          return { stopped: true, evidenceRef: 'deepgram-aura-fenced' };
        },
        async dispose() {
          disposed = true;
          const pending = [...attempts];
          for (const attempt of pending) { runtime.fenceGeneration(attempt.generation); attempt.close(); }
          await Promise.allSettled(pending.map((attempt) => attempt.work));
          await runtime.whenIdle();
        },
      };
    },
  };
}
