import { once } from 'node:events';
import type WebSocket from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { CountingAttemptBudget } from '../../../safety/runtime/ModelAttemptBudget.js';
import { VoiceAdapterRuntime } from '../../speech/VoiceAdapter.js';
import { captureVoiceScope } from '../VoiceScopeContext.js';
import { deepgramAuraStreamingTtsAdapter } from '../adapters/index.js';
import { scopeFixture } from './VoiceScopeContext.test.js';

describe('scoped streaming synthesis over checked egress', () => {
  it.each(['completed', 'cancelled', 'lost'] as const)('requires a confirmed supplier close before settling %s work', async (outcome) => {
    const { WebSocketServer } = await import('ws') as unknown as { WebSocketServer: typeof WebSocket.Server };
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    const origin = `http://127.0.0.1:${port}`;
    const connection = once(server, 'connection');
    const base = scopeFixture();
    const resolve = vi.fn(async () => 'fixture-credential');
    const scope = captureVoiceScope({ ...base, credentials: { resolve }, policy: { ...base.policy, mode: 'provider',
      providers: [{ providerId: 'deepgram-aura', purposes: ['tts'], locality: 'remote', priceVersion: 'fixture' }],
    } });
    const voice = { id: 'aura-2-arcas-en', revision: 'fixture' };
    const adapter = deepgramAuraStreamingTtsAdapter({ origin, credentialRef: 'credential-a',
      modelId: 'aura-2', modelRevision: 'fixture', languages: ['en'], voices: [voice] });
    const budget = new CountingAttemptBudget({ maxAttempts: 1, perAttempt: { synthesis_accepted_character: 128 } });
    const record = vi.spyOn(budget, 'record');
    const runtime = new VoiceAdapterRuntime(scope, adapter.manifest.providerId, 'tts', budget, { origin, credentialRef: 'credential-a' });
    const opened = await adapter.create(scope, { modelId: 'aura-2', modelRevision: 'fixture', language: 'en', sampleRate: 16000,
      codec: 'pcm_s16le', voice, options: {} }, runtime);
    try {
      const session = await opened.value.startSession({ call: { ...scope.policy.identity, requestId: 'fixture-reply' } });
      const [socket, request] = await connection as [WebSocket, { headers: { authorization?: string }; url: string }];
      expect(request.headers.authorization).toBe('Token fixture-credential');
      expect(request.url).toContain('/v1/speak?');
      expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ credentialRef: 'credential-a', scopeId: scope.scopeId, callId: scope.callId }));
      const sink = vi.fn(async () => {});
      const complete = vi.fn();
      const requested = vi.fn();
      session.setAudioSink!(sink);
      session.on('usage', complete);
      socket.on('message', (data: Buffer) => {
        if (JSON.parse(data.toString()).type !== 'Flush') return;
        requested();
        if (outcome === 'lost') { socket.terminate(); return; }
        if (outcome === 'cancelled') return;
        socket.send(Buffer.alloc(640));
        socket.send(JSON.stringify({ type: 'Flushed', sequence_id: 0 }));
      });
      await session.writeTokens!('hello');
      if (outcome === 'completed') {
        await session.flush();
        await runtime.whenIdle();
        expect(sink).toHaveBeenCalledOnce();
        expect(complete).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'completed', acceptedCharacters: 5, generatedSamples: 320 }));
        expect(record).toHaveBeenCalledExactlyOnceWith('local_1', { synthesis_accepted_character: 5 }, true);
        await opened.dispose();
      } else if (outcome === 'cancelled') {
        const flushed = Promise.allSettled([session.flush()]);
        await vi.waitFor(() => expect(requested).toHaveBeenCalledOnce());
        await expect(opened.fence(scope.policy.identity.generation)).resolves.toMatchObject({ stopped: true });
        await flushed;
        expect(complete).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'cancelled', acceptedCharacters: 5 }));
        expect(sink).not.toHaveBeenCalled();
        expect(record).toHaveBeenCalledExactlyOnceWith('local_1', { synthesis_accepted_character: 5 }, true);
      } else {
        await expect(session.flush()).rejects.toThrow('synthesis');
        await expect(runtime.whenIdle()).rejects.toThrow('fence incomplete');
        expect(record).not.toHaveBeenCalled();
      }
    } finally {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
