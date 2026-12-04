import { z } from 'zod';
import type { CheckedWebSocket } from '../../../safety/egress/CheckedEgress.js';
import { VoiceAdapterManifestSchema, type ScopedVoiceAdapter } from '../../speech/VoiceAdapter.js';
import { defaultCapabilities } from '../../voice-pipeline/HealthyProvider.js';
import { scopeStreamingSTT } from '../../voice-pipeline/scopeStreamingSTT.js';
import { copyAudioIdentity, sameVoiceGeneration, type StreamingSTTConfig, type StreamingSTTSession, type VoiceGeneration } from '../../voice-pipeline/types.js';
import { requireVoiceScope } from '../VoiceScopeContext.js';
import { deferred, waitForSocketClose } from './deepgramSocket.js';

const providerId = 'deepgram-streaming';
const audioUnit = 'recognition_audio_ms';
const options = z.strictObject({});

/** Immutable recognition model and credential registration for the streaming adapter. */
export interface DeepgramSttAdapterOptions {
  modelId: string;
  modelRevision: string;
  languages: readonly string[];
  credentialRef: string;
  origin?: string;
}

/** Opens authorized recognition streams and settles measured audio after the supplier completes its drain. */
export function deepgramStreamingSttAdapter(registration: DeepgramSttAdapterOptions): ScopedVoiceAdapter<'streaming-stt'> {
  return {
    voiceAdapterVersion: 1, kind: 'streaming-stt',
    manifest: VoiceAdapterManifestSchema.parse({ providerId, locality: 'remote', modelId: registration.modelId,
      modelRevision: registration.modelRevision, languages: registration.languages, sampleRates: [16000],
      codecs: ['pcm_f32le'], voices: [], streaming: true, scoped: true, boundedRequests: true,
      cancellation: 'native_abort', usage: true, awaitedOutput: false, conformanceRef: 'deepgram-stt-scoped-v1',
      origin: registration.origin ?? 'https://api.deepgram.com', credentialRef: registration.credentialRef }),
    options,
    async create(scope, selection, runtime) {
      const { DeepgramStreamingSTT } = await import('../../voice-pipeline/providers/DeepgramStreamingSTT.js');
      const retired = new WeakSet<StreamingSTTSession>();
      const attempts = new Set<{ generation: VoiceGeneration; work: Promise<void>; retire(): void }>();
      let disposed = false;
      const provider = scopeStreamingSTT({
        providerId, isStreaming: true,
        async startSession(config?: StreamingSTTConfig) {
          if (disposed || !config?.call) throw new Error('scoped recognition unavailable');
          const identity = copyAudioIdentity(config.call);
          requireVoiceScope(scope, identity.scopeId, identity.callId);
          const ready = deferred<StreamingSTTSession>();
          const closed = deferred<number>();
          let socket: CheckedWebSocket | undefined;
          let closing = false;
          let metadataReceived = false;
          let admittedMs = 0;
          let finalMs: number | undefined;
          let stopped = false;
          let session: StreamingSTTSession | undefined;
          let drain: () => Promise<void> = async () => {};
          const work = runtime.run(identity, 'initial', async (request) => {
            const maxAudioMs = request.grant.maxQuantities[audioUnit];
            if (maxAudioMs === undefined || !Number.isSafeInteger(maxAudioMs) || maxAudioMs < 1) throw new Error('recognition audio allowance required');
            const native = new DeepgramStreamingSTT({ apiKey: 'scoped-upgrade', model: selection.modelId,
              socketFactory: async (url) => {
                const target = new URL(url);
                if (target.pathname !== '/v1/listen') throw new Error('recognition path refused');
                const opened = await request.socket(target.pathname + target.search, undefined, 'token', () => drain());
                socket = opened;
                opened.once('close', (code: number) => closed.resolve(code));
                opened.on('message', (data: Buffer) => {
                  if (!closing) return;
                  try {
                    const message = JSON.parse(data.toString());
                    if (message?.type === 'Metadata' && Number.isFinite(message.duration) && message.duration >= 0) metadataReceived = true;
                  }
                  catch { /* Only terminal metadata supplies a receipt. */ }
                });
                return opened;
              },
            });
            const connected = session = await native.startSession({ language: selection.language, call: identity,
              connectionHooks: {
                authorize: async () => { request.signal.throwIfAborted(); },
                beforeAudio: (_connection, seconds) => {
                  const ms = Math.ceil(seconds * 1000);
                  if (request.signal.aborted || ms > maxAudioMs) return false;
                  admittedMs = ms;
                  return true;
                },
                usage: (event) => { if (event.final) finalMs = Math.ceil(event.audioSeconds * 1000); },
              },
            });
            const flush = connected.flush.bind(connected);
            const close = connected.close.bind(connected);
            let draining: Promise<void> | undefined;
            drain = () => draining ??= (async () => {
              closing = true;
              try {
                await flush();
                if (socket) await waitForSocketClose(socket, closed.promise);
              } finally { close(); }
            })();
            connected.flush = drain;
            connected.close = () => { void drain().catch(() => {}); };
            try {
              request.signal.throwIfAborted();
              ready.resolve(connected);
              const code = await closed.promise;
              stopped = metadataReceived && code === 1000;
              if ((!stopped || finalMs === undefined) && admittedMs) throw new Error('recognition drain unconfirmed');
              return { value: undefined, usage: { [audioUnit]: finalMs ?? 0 }, final: true };
            } finally {
              close();
            }
          }, async () => {
            if (!stopped && admittedMs) throw new Error('recognition drain unconfirmed');
            return { stopped: true, evidenceRef: 'deepgram-recognition-finished' };
          });
          const attempt = { generation: { ...identity.generation }, work, retire: () => {
            if (session) retired.add(session);
            void drain().catch(() => {});
          } };
          attempts.add(attempt);
          const remove = () => { attempts.delete(attempt); };
          void work.then(remove, (error: unknown) => { remove(); ready.reject(error); });
          return ready.promise;
        },
      }, { isRetired: (session) => retired.has(session) });
      return {
        value: { ...provider, priority: 5, capabilities: defaultCapabilities({ streaming: true }), healthCheck: async () => ({ ok: true }) },
        async fence(generation) {
          const pending = [...attempts].filter((attempt) => sameVoiceGeneration(attempt.generation, generation));
          for (const attempt of pending) attempt.retire();
          runtime.fenceGeneration(generation);
          await Promise.allSettled(pending.map((attempt) => attempt.work));
          await runtime.whenIdle();
          return { stopped: true, evidenceRef: 'deepgram-recognition-fenced' };
        },
        async dispose() {
          disposed = true;
          const pending = [...attempts];
          for (const attempt of pending) { attempt.retire(); runtime.fenceGeneration(attempt.generation); }
          await Promise.allSettled(pending.map((attempt) => attempt.work));
          await runtime.whenIdle();
        },
      };
    },
  };
}
