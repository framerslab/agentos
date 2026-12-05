import { once } from 'node:events';
import type WebSocket from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { CountingAttemptBudget } from '../../../safety/runtime/ModelAttemptBudget.js';
import { VoiceAdapterRuntime } from '../../speech/VoiceAdapter.js';
import type { ScopedStreamingSTTSession } from '../../voice-pipeline/types.js';
import { captureVoiceScope } from '../VoiceScopeContext.js';
import { deepgramStreamingSttAdapter } from '../adapters/index.js';
import { scopeFixture } from './VoiceScopeContext.test.js';

describe('scoped streaming recognition over checked egress', () => {
  it.each(['flush', 'fence', 'malformed receipt'] as const)('meters wire audio and waits for the supplier drain (%s)', async (stop) => {
    const { WebSocketServer } = await import('ws') as unknown as { WebSocketServer: typeof WebSocket.Server };
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const connection = once(server, 'connection');
    const base = scopeFixture();
    const scope = captureVoiceScope({ ...base, credentials: { resolve: async () => 'fixture-credential' }, policy: {
      ...base.policy, mode: 'provider', providers: [{ providerId: 'deepgram-streaming', locality: 'remote', purposes: ['stt'], priceVersion: 'fixture' }],
    } });
    const adapter = deepgramStreamingSttAdapter({ origin, credentialRef: 'credential-stt', modelId: 'nova-2', modelRevision: 'fixture', languages: ['en'] });
    const budget = new CountingAttemptBudget({ maxAttempts: 1, perAttempt: { recognition_audio_ms: 20 } });
    const record = vi.spyOn(budget, 'record');
    const runtime = new VoiceAdapterRuntime(scope, adapter.manifest.providerId, 'stt', budget, { origin, credentialRef: 'credential-stt' });
    const opened = await adapter.create(scope, { modelId: 'nova-2', modelRevision: 'fixture', language: 'en', sampleRate: 16000,
      codec: 'pcm_f32le', options: {} }, runtime);
    try {
      const call = scope.policy.identity;
      const session = await opened.value.startSession({ call }) as ScopedStreamingSTTSession;
      const [socket, request] = await connection as [WebSocket, { headers: { authorization?: string }; url: string }];
      expect(request.headers.authorization).toBe('Token fixture-credential');
      expect(request.url).toContain('/v1/listen?');
      const frames: number[] = [];
      const transcript = vi.fn();
      const end = vi.fn();
      session.on('transcript', transcript);
      session.on('close', end);
      socket.on('message', (data: Buffer, binary: boolean) => {
        if (binary) {
          frames.push(data.byteLength);
          socket.send(JSON.stringify({ type: 'Results', channel_index: [0], duration: 0.02, start: 0,
            is_final: true, channel: { alternatives: [{ transcript: 'fixture speech', confidence: 1, words: [] }] } }));
        } else if (JSON.parse(data.toString()).type === 'CloseStream') {
          socket.send(JSON.stringify({ type: 'Metadata', duration: stop === 'malformed receipt' ? null : 0.02 }));
          socket.close(1000);
        }
      });
      await session.pushAudioScoped({ ...call, sampleRate: 16000, channels: 1, timestamp: 0, sequence: 1, samples: new Float32Array(320) });
      await vi.waitFor(() => expect(transcript).toHaveBeenCalledWith(expect.objectContaining({ scopeId: scope.scopeId, callId: scope.callId, isFinal: true })));
      expect(frames).toEqual([640]);
      expect(record).not.toHaveBeenCalled();
      if (stop === 'malformed receipt') {
        await session.flush();
        await expect(runtime.whenIdle()).rejects.toThrow('fence incomplete');
        expect(record).not.toHaveBeenCalled();
        return;
      }
      if (stop === 'fence') await expect(opened.fence(call.generation)).resolves.toMatchObject({ stopped: true });
      else await session.flush();
      await runtime.whenIdle();
      expect(record).toHaveBeenCalledExactlyOnceWith('local_1', { recognition_audio_ms: 20 }, true);
      expect(end).toHaveBeenCalledTimes(stop === 'fence' ? 0 : 1);
      session.close();
      await opened.dispose();
    } finally {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
